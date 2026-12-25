package com.shenzjd.tvhub

import android.os.SystemClock
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * 片库取数，对应网页端 src/lib/browse.js。
 * 采集站的顶层类目（电影片/连续剧）常常没有直属内容，真正有片的是叶子类目，
 * 所以先按类目表挑叶子类目，挑不到再退回最新列表过滤。
 */
class CmsBrowse(private val cms: CmsClient) {

    private class ClassItem(val id: String, val name: String)

    private val classCache = TtlCache<List<ClassItem>>(64)

    /** 单个接口自己的类目表（首页「单接口分类」用），过滤掉成人/解说等不展示的类目。 */
    fun classes(source: Source): JSONArray {
        val result = JSONArray()
        for (item in classesOf(source)) {
            result.put(JSONObject().put("id", item.id).put("name", item.name))
        }
        return result
    }

    fun page(source: Source, category: String, page: Int, typeId: String = ""): JSONObject {
        // 单接口模式：latest 直接取该源最新，native 按源站类目 id 取；不再用 type_name 猜分类
        if (category == "latest" || category == "native") {
            return directPage(source, category, page, typeId)
        }

        val classes = runCatching { classesOf(source, TIMEOUT_BROWSE_MS) }.getOrDefault(emptyList())
        val picked = pickClasses(classes, category, 6)

        var raw = JSONArray()
        var pagecount = 0
        var via = "class"

        var index = 0
        while (index < picked.size && raw.length() == 0) {
            val batch = picked.drop(index).take(2)
            val results = cms.fetchJsonBatch(
                source,
                batch.map { mapOf("ac" to "videolist", "t" to it.id, "pg" to page.toString()) },
                TIMEOUT_BROWSE_MS
            )
            results.forEach { result ->
                result.optJSONArray("list")?.let { list ->
                    for (position in 0 until list.length()) {
                        list.optJSONObject(position)?.let { raw.put(it) }
                    }
                }
                pagecount = maxOf(pagecount, result.optInt("pagecount", 0))
            }
            raw = filterByCategory(raw, category)
            index += 2
        }

        // 类目不全或该类目在源站没有直属内容时，退回最新列表再过滤一遍
        if (raw.length() == 0) {
            via = "latest"
            val data = cms.fetchJson(
                source,
                mapOf("ac" to "videolist", "pg" to page.toString()),
                TIMEOUT_BROWSE_MS
            )
            data.optJSONArray("list")?.let { list ->
                for (position in 0 until list.length()) {
                    list.optJSONObject(position)?.let { raw.put(it) }
                }
            }
            pagecount = maxOf(pagecount, data.optInt("pagecount", 0))
            raw = filterByCategory(raw, category)
        }

        val items = dedupeItems(raw)
        return JSONObject().apply {
            put("source", JSONObject().put("id", source.id).put("name", source.name))
            put("category", category)
            put("page", page)
            put("via", via)
            put("items", items)
            put("hasMore", if (pagecount > 0) page < pagecount else items.length() >= 15)
            put("updatedAt", isoNow())
        }
    }

    private fun directPage(source: Source, category: String, page: Int, typeId: String): JSONObject {
        val params = linkedMapOf("ac" to "videolist", "pg" to page.toString())
        if (category == "native") {
            val classes = runCatching { classesOf(source, TIMEOUT_BROWSE_MS) }.getOrDefault(emptyList())
            if (typeId.isEmpty() || classes.none { it.id == typeId }) {
                throw ApiException(400, "bad_category", "接口分类不存在")
            }
            params["t"] = typeId
        }
        val data = cms.fetchJson(source, params, TIMEOUT_BROWSE_MS)
        val raw = JSONArray()
        data.optJSONArray("list")?.let { list ->
            for (position in 0 until list.length()) {
                val row = list.optJSONObject(position) ?: continue
                if (EXCLUDE_TYPE.containsMatchIn(Maccms.rawValue(row, "type_name"))) continue
                raw.put(row)
            }
        }
        val items = dedupeItems(raw)
        val pagecount = data.optInt("pagecount", 0)
        return JSONObject().apply {
            put("source", JSONObject().put("id", source.id).put("name", source.name))
            put("category", category)
            put("page", page)
            put("via", category)
            put("items", items)
            put("hasMore", if (pagecount > 0) page < pagecount else raw.length() >= 15)
            put("updatedAt", isoNow())
        }
    }

    /**
     * 读一个接口的分类表：单接口分类 tab、按类目取片都走这里。
     *
     * 采集站对 ac=list 的支持参差不齐：有的偶尔超时，有的干脆没开 ac=list，有的不返回 class 字段。
     * 所以按「ac=list（可重试一次）→ ac=videolist 兜底（先认 class，没有就拿当页影片的
     * type_id/type_name 归并）」的顺序取，并在 [budgetMs] 内收口，避免首页选完接口后一直转圈。
     */
    private fun classesOf(source: Source, budgetMs: Long = CLASS_BUDGET_MS): List<ClassItem> {
        val key = "classes|" + source.key
        classCache.get(key)?.let { return it }

        val started = SystemClock.elapsedRealtime()
        fun remaining(): Long = budgetMs - (SystemClock.elapsedRealtime() - started)
        var lastError: ApiException? = null
        var answered = false

        // 1) 标准入口 ac=list：绝大多数苹果 CMS 在这里返回 class 表，响应也最小（几 KB）
        for (attempt in 0 until CLASS_ATTEMPTS) {
            val timeout = minOf(TIMEOUT_CLASS_MS, remaining())
            if (timeout < MIN_CLASS_TIMEOUT_MS) break
            val attemptAt = SystemClock.elapsedRealtime()
            try {
                val data = cms.fetchJson(source, mapOf("ac" to "list", "pg" to "1"), timeout)
                answered = true
                val parsed = parseClasses(data)
                // 空表不缓存：源站偶发返回空 class 时下次还能重新拿
                if (parsed.isNotEmpty()) {
                    classCache.put(key, parsed, CACHE_CLASSES_TTL)
                    return parsed
                }
                break
            } catch (error: ApiException) {
                lastError = error
                Log.w(TAG, "读取分类失败 ${source.name} ac=list 第${attempt + 1}次: ${error.message}")
                if (error.code == "bad_source" || error.code == "bad_payload") break
                // 上一次整段耗在超时上（多半是连不上或源站卡死），别再原地重试，把时间留给兜底请求
                if (SystemClock.elapsedRealtime() - attemptAt >= SLOW_ATTEMPT_MS) break
                if (attempt + 1 < CLASS_ATTEMPTS) {
                    val wait = minOf(CLASS_RETRY_DELAY_MS, remaining() - MIN_CLASS_TIMEOUT_MS)
                    if (wait > 0) SystemClock.sleep(wait)
                }
            }
        }

        // 2) 兜底 ac=videolist：ac=list 被关掉或超时的源，videolist 往往还是通的
        val fallbackTimeout = minOf(TIMEOUT_CLASS_FALLBACK_MS, remaining())
        if (fallbackTimeout >= MIN_CLASS_TIMEOUT_MS) {
            try {
                val data = cms.fetchJson(source, mapOf("ac" to "videolist", "pg" to "1"), fallbackTimeout)
                answered = true
                val parsed = parseClasses(data)
                val derived = if (parsed.isNotEmpty()) parsed else deriveClassesFromItems(data)
                if (derived.isNotEmpty()) {
                    classCache.put(key, derived, CACHE_CLASSES_TTL)
                    return derived
                }
            } catch (error: ApiException) {
                Log.w(TAG, "读取分类兜底失败 ${source.name}: ${error.message}")
                if (lastError == null) lastError = error
            }
        }

        // 源站确实回了数据但没有分类：按空表返回（只留「推荐 / 最新」），不算失败
        if (answered) return emptyList()
        throw lastError ?: ApiException(504, "timeout", "读取接口分类超时")
    }

    private fun parseClasses(data: JSONObject): List<ClassItem> {
        val list = data.optJSONArray("class") ?: data.optJSONArray("classes") ?: return emptyList()
        val items = ArrayList<ClassItem>()
        for (position in 0 until list.length()) {
            val row = list.optJSONObject(position) ?: continue
            val id = firstNonEmpty(
                Maccms.rawValue(row, "type_id"),
                Maccms.rawValue(row, "tid"),
                Maccms.rawValue(row, "id")
            )
            val name = Texts.stripTags(firstNonEmpty(
                Maccms.rawValue(row, "type_name"),
                Maccms.rawValue(row, "name")
            ))
            if (id.isNotEmpty() && name.isNotEmpty() && !EXCLUDE_TYPE.containsMatchIn(name)) {
                items.add(ClassItem(id, name))
            }
        }
        return items
    }

    // 有的采集站关掉了 ac=list，但 ac=videolist 能正常出片：用它当页影片的 type_id/type_name 拼一张分类表
    private fun deriveClassesFromItems(data: JSONObject): List<ClassItem> {
        val list = data.optJSONArray("list") ?: return emptyList()
        val seen = LinkedHashMap<String, ClassItem>()
        for (position in 0 until list.length()) {
            val row = list.optJSONObject(position) ?: continue
            val id = firstNonEmpty(Maccms.rawValue(row, "type_id"), Maccms.rawValue(row, "tid"))
            val name = Texts.stripTags(Maccms.rawValue(row, "type_name"))
            if (id.isNotEmpty() && name.isNotEmpty() && !EXCLUDE_TYPE.containsMatchIn(name) && !seen.containsKey(id)) {
                seen[id] = ClassItem(id, name)
            }
        }
        return seen.values.toList()
    }

    private fun pickClasses(classes: List<ClassItem>, catId: String, limit: Int): List<ClassItem> {
        val keywords = CLASS_PRIORITY[catId].orEmpty()
        fun rankOf(name: String): Int {
            val hit = keywords.indexOfFirst { name.contains(it) }
            return if (hit < 0) keywords.size + 1 else hit
        }
        return classes
            .filter { it.id.isNotEmpty() && !PARENT_CLASSES.contains(it.name) && matchesCategory(it.name, catId) }
            .sortedBy { rankOf(it.name) }
            .take(limit)
    }

    private fun filterByCategory(list: JSONArray, catId: String): JSONArray {
        val filtered = JSONArray()
        for (position in 0 until list.length()) {
            val row = list.optJSONObject(position) ?: continue
            if (matchesCategory(Maccms.rawValue(row, "type_name"), catId)) filtered.put(row)
        }
        return filtered
    }

    private fun dedupeItems(list: JSONArray): JSONArray {
        val seen = HashSet<String>()
        val items = JSONArray()
        for (position in 0 until list.length()) {
            val item = Maccms.normalizeItem(list.optJSONObject(position)) ?: continue
            if (!seen.add(item.optString("id"))) continue
            items.put(item)
            if (items.length() >= MAX_ITEMS) break
        }
        return items
    }

    private fun firstNonEmpty(vararg values: String): String {
        for (value in values) {
            val text = value.trim()
            if (text.isNotEmpty() && text != "null") return text
        }
        return ""
    }

    companion object {
        private const val TAG = "CmsBrowse"
        // 单来源取一页（videolist/detail）：部分采集源（如 jjzy 系列）首包要 9~10 秒，8 秒会把能用的源误判成超时
        private const val TIMEOUT_BROWSE_MS = 12_000L
        private const val CACHE_CLASSES_TTL = 6 * 60 * 60 * 1000L
        private const val MAX_ITEMS = 40
        // 单接口分类读取的总预算：含 ac=list 的两次尝试与 ac=videolist 兜底，别让前端一直等「读取接口分类…」
        private const val CLASS_BUDGET_MS = 20_000L
        private const val TIMEOUT_CLASS_MS = 12_000L
        private const val TIMEOUT_CLASS_FALLBACK_MS = 8_000L
        private const val CLASS_ATTEMPTS = 2
        private const val CLASS_RETRY_DELAY_MS = 300L
        // 一次尝试耗时超过这个数说明是超时（而不是被秒拒），重试同一入口没意义
        private const val SLOW_ATTEMPT_MS = 4000L
        private const val MIN_CLASS_TIMEOUT_MS = 1500L

        private val PARENT_CLASSES = setOf(
            "电影", "电影片", "连续剧", "电视剧", "综艺", "综艺片",
            "动漫", "动漫片", "动画"
        )

        // 这些类目不是「片库」想展示的内容：成人向、纪录片、解说、专题
        private val EXCLUDE_TYPE = Regex("伦理|理论|情色|色情|限制级|三级|写真|福利|里番|成人|人妻|擦边|解说|纪录|专题")
        // 4K 专区只认明确的 4K / 2160P / UHD，不把「蓝光」算进来（蓝光也可能是 1080P）
        private val UHD_TYPE = Regex("4K|2160P?|UHD", RegexOption.IGNORE_CASE)
        private val ANIME = Regex("动漫|动画")
        private val SHORT = Regex("短剧|爽剧|爽文|漫剧")
        private val MOVIE = Regex("电影|片$")

        private val CLASS_PRIORITY = mapOf(
            "movie" to listOf("动作", "喜剧", "科幻", "悬疑", "犯罪", "爱情", "恐怖", "剧情", "战争", "冒险", "奇幻", "灾难", "武侠"),
            "uhd" to listOf("4K", "2160", "UHD"),
            "series" to listOf("国产", "欧美", "日本", "韩国", "香港", "台湾", "泰国", "海外"),
            "anime" to listOf("国产", "日本", "日韩", "欧美"),
            "variety" to listOf("大陆", "港台", "日韩", "欧美"),
            "short" to listOf("短剧")
        )

        private val CATEGORY_IDS = setOf("movie", "uhd", "series", "anime", "variety", "short", "latest", "native")

        fun isBrowseCategory(id: String): Boolean = CATEGORY_IDS.contains(id)

        // 片名类型 → 片库分类；动漫要先于「剧」判断，纪录片/解说直接排除。
        // 4K 判断必须放在最前面：「4K电影」同时含「电影」，否则会被并进 movie。
        fun categoryOfType(typeName: String): String {
            val name = typeName.trim()
            if (name.isEmpty() || EXCLUDE_TYPE.containsMatchIn(name)) return ""
            if (UHD_TYPE.containsMatchIn(name)) return "uhd"
            return contentTypeOf(name)
        }

        // 4K 是专区而不是互斥分类：抽出来之后仍然保留在它原本的内容分类里。
        fun matchesCategory(typeName: String, catId: String): Boolean {
            val name = typeName.trim()
            if (name.isEmpty()) return false
            val actual = categoryOfType(name)
            if (actual == catId) return true
            if (actual != "uhd") return false
            return contentTypeOf(name.replace(UHD_TYPE, "")) == catId
        }

        private fun contentTypeOf(name: String): String {
            if (ANIME.containsMatchIn(name)) return "anime"
            if (SHORT.containsMatchIn(name)) return "short"
            if (name.contains("综艺")) return "variety"
            if (name.contains("剧")) return "series"
            if (MOVIE.containsMatchIn(name)) return "movie"
            return ""
        }

        private fun isoNow(): String {
            val format = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
            format.timeZone = TimeZone.getTimeZone("UTC")
            return format.format(Date())
        }
    }
}
