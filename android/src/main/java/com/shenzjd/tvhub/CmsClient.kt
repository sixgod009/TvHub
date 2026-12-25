package com.shenzjd.tvhub

import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import org.w3c.dom.Document
import org.w3c.dom.Element
import org.xml.sax.InputSource
import org.xml.sax.helpers.DefaultHandler
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.StringReader
import java.net.SocketTimeoutException
import java.util.Locale
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.xml.parsers.DocumentBuilderFactory

/** 一个片源：内置源来自 res/raw 配置，自定义源来自用户导入的 TVBox 配置。 */
data class Source(val id: String, val name: String, val url: String) {
    // 缓存键：内置源用 id；自定义源同叫 custom，必须用地址区分，否则会串缓存
    val key: String get() = if (id.isEmpty() || id == "custom") url else id
}

/**
 * 苹果 CMS 采集接口客户端。
 * 与 Worker 一样只做「代取 + 归一化」，不加平台专属逻辑，换源不用改代码。
 */
class CmsClient {

    val http: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

    // 首页一次要并 8 个源、每个源同时问 2 个类目：线程池太小会让后面的源排在队列里干等
    private val pool = Executors.newFixedThreadPool(12) { runnable ->
        Thread(runnable, "tvhub-cms").apply { isDaemon = true }
    }

    class Payload(
        val status: Int,
        val contentType: String,
        val finalUrl: String,
        val bytes: ByteArray
    )

    class ProbeResult(val status: Int, val finalUrl: String, val error: String)

    fun fetch(
        url: String,
        timeoutMs: Long,
        headers: Map<String, String> = emptyMap(),
        maxBytes: Int = MAX_UPSTREAM_BYTES,
        tooLargeMessage: String = "片源返回内容过大"
    ): Payload {
        val builder = Request.Builder()
            .url(url)
            .header("User-Agent", UA)
            .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.6")
        headers.forEach { (key, value) -> if (value.isNotEmpty()) builder.header(key, value) }

        val call = http.newCall(builder.get().build())
        call.timeout().timeout(timeoutMs, TimeUnit.MILLISECONDS)
        try {
            call.execute().use { response ->
                val body = response.body ?: throw ApiException(502, "upstream", "上游没有返回内容")
                if (body.contentLength() > maxBytes) throw ApiException(413, "too_large", tooLargeMessage)
                val bytes = readLimited(body.byteStream(), maxBytes, tooLargeMessage)
                return Payload(
                    response.code,
                    response.header("Content-Type").orEmpty(),
                    response.request.url.toString(),
                    bytes
                )
            }
        } catch (error: SocketTimeoutException) {
            throw ApiException(504, "timeout", "请求超时")
        } catch (error: IOException) {
            throw ApiException(502, "network", "网络请求失败")
        }
    }

    /** 探活只发一个 Range 请求，拿到状态码就关连接，不读视频内容。 */
    fun probe(target: String, timeoutMs: Long, referer: String): ProbeResult {
        val builder = Request.Builder()
            .url(target)
            .header("User-Agent", UA)
            .header("Accept", "*/*")
            .header("Range", "bytes=0-1023")
        if (referer.isNotEmpty()) builder.header("Referer", referer)

        val call = http.newCall(builder.get().build())
        call.timeout().timeout(timeoutMs, TimeUnit.MILLISECONDS)
        return try {
            call.execute().use { response ->
                ProbeResult(response.code, response.request.url.toString(), "")
            }
        } catch (error: SocketTimeoutException) {
            ProbeResult(0, target, "超时")
        } catch (error: IOException) {
            ProbeResult(0, target, "连接失败")
        }
    }

    fun fetchJson(source: Source, params: Map<String, String>, timeoutMs: Long): JSONObject {
        val target = buildCmsUrl(source.url, params)
            ?: throw ApiException(400, "bad_source", "片源地址无效")
        val payload = fetch(
            target,
            timeoutMs,
            mapOf(
                "Accept" to "application/json, text/plain, */*",
                "Referer" to sourceOrigin(source.url)
            )
        )
        // 采集站可能 302 到内网地址，最终地址也要重新过闸
        UrlGuard.assertPublic(payload.finalUrl)
        if (payload.status !in 200..299) {
            throw ApiException(502, "upstream", "片源返回 ${payload.status}")
        }
        val text = String(payload.bytes, Charsets.UTF_8).removePrefix("\uFEFF").trim()
        // 不少采集源只开了 /at/xml/（苹果 CMS 的 XML 接口），返回 <rss><list><video>…</video><class><ty>…
        // 这里转成和 JSON 接口同构的 JSONObject，上层浏览/分类/搜索/详情走同一套归一化逻辑
        val parsed = if (text.startsWith("<")) MacCmsXml.parse(text) else parseJsonObject(text)
        return parsed ?: throw ApiException(502, "bad_payload", "片源数据格式异常")
    }

    // 有的采集站在 JSON 外面套了 JSONP 回调、注释或多余的 HTML，先按原文解析，失败再截取最外层 {…}
    private fun parseJsonObject(text: String): JSONObject? {
        if (text.isEmpty()) return null
        try {
            return JSONObject(text)
        } catch (ignored: Exception) {
        }
        val start = text.indexOf('{')
        val end = text.lastIndexOf('}')
        if (start >= 0 && end > start) {
            try {
                return JSONObject(text.substring(start, end + 1))
            } catch (ignored: Exception) {
            }
        }
        return null
    }

    /** 并发请求同一个片的多个类目；单个失败不影响其它结果。 */
    fun fetchJsonBatch(
        source: Source,
        paramsList: List<Map<String, String>>,
        timeoutMs: Long
    ): List<JSONObject> {
        if (paramsList.isEmpty()) return emptyList()
        val tasks = paramsList.map { params ->
            Callable {
                try {
                    fetchJson(source, params, timeoutMs)
                } catch (error: Exception) {
                    null
                }
            }
        }
        return try {
            pool.invokeAll(tasks, timeoutMs + 2000, TimeUnit.MILLISECONDS)
                .mapNotNull { future ->
                    if (future.isCancelled) null else runCatching { future.get() }.getOrNull()
                }
        } catch (error: InterruptedException) {
            Thread.currentThread().interrupt()
            emptyList()
        }
    }

    private fun readLimited(stream: InputStream, maxBytes: Int, tooLargeMessage: String): ByteArray {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val read = stream.read(buffer)
            if (read < 0) break
            total += read
            if (total > maxBytes) throw ApiException(413, "too_large", tooLargeMessage)
            out.write(buffer, 0, read)
        }
        return out.toByteArray()
    }

    companion object {
        private const val UA =
            "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"
        private const val MAX_UPSTREAM_BYTES = 3 * 1024 * 1024
    }
}

/**
 * 苹果 CMS XML 采集接口（/api.php/provide/vod/at/xml/）→ JSONObject。
 * 与 JSON 接口同构：{ page, pagecount, limit, total, list: [{ vod_id, type_id, vod_name, type_name, vod_pic,
 * vod_area, vod_year, vod_remarks, vod_actor, vod_director, vod_content, vod_play_from, vod_play_url }], class: [{ type_id, type_name }] }
 */
internal object MacCmsXml {
    fun parse(text: String): JSONObject? {
        val start = text.indexOf('<')
        if (start < 0) return null
        val xml = text.substring(start)
        val document = runCatching { parseDocument(xml) }.getOrNull()
            ?: runCatching { parseDocument(escapeBareAmpersands(xml)) }.getOrNull()
            ?: return null

        val videos = document.getElementsByTagName("video")
        val listNode = document.getElementsByTagName("list").item(0) as? Element
        val typeNodes = document.getElementsByTagName("ty")
        val classNodes = document.getElementsByTagName("class")
        // 普通 HTML 报错页也会被当成 XML 解析成功，一个采集字段都没有就别冒充片源数据
        if (videos.length == 0 && listNode == null && typeNodes.length == 0 && classNodes.length == 0) return null

        val result = JSONObject()
        if (listNode != null) {
            result.put("page", intAttr(listNode, "page", 1))
            result.put("pagecount", intAttr(listNode, "pagecount", 0))
            intAttr(listNode, "pagesize", 0).let { if (it > 0) result.put("limit", it) }
            intAttr(listNode, "recordcount", 0).let { if (it > 0) result.put("total", it) }
        }
        val list = JSONArray()
        for (index in 0 until videos.length) {
            (videos.item(index) as? Element)?.let { list.put(videoToJson(it)) }
        }
        result.put("list", list)

        val classes = JSONArray()
        for (index in 0 until typeNodes.length) {
            val node = typeNodes.item(index) as? Element ?: continue
            val id = node.getAttribute("id").trim()
            val name = node.textContent.orEmpty().trim()
            if (id.isNotEmpty() && name.isNotEmpty()) {
                classes.put(JSONObject().put("type_id", id).put("type_name", name))
            }
        }
        if (classes.length() > 0) result.put("class", classes)
        return result
    }

    private fun parseDocument(xml: String): Document {
        val factory = DocumentBuilderFactory.newInstance()
        factory.isNamespaceAware = false
        factory.isValidating = false
        runCatching { factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true) }
        runCatching { factory.setFeature("http://xml.org/sax/features/external-general-entities", false) }
        runCatching { factory.setFeature("http://xml.org/sax/features/external-parameter-entities", false) }
        val builder = factory.newDocumentBuilder()
        builder.setErrorHandler(object : DefaultHandler() {})
        return builder.parse(InputSource(StringReader(xml)))
    }

    private fun videoToJson(node: Element): JSONObject {
        val row = JSONObject()
        val fromNames = ArrayList<String>()
        val urlGroups = ArrayList<String>()
        val children = node.childNodes
        for (index in 0 until children.length) {
            val child = children.item(index) as? Element ?: continue
            val tag = child.tagName.lowercase(Locale.ROOT)
            if (tag == "dl") {
                // <dl><dd flag="m3u8">第1集$url#第2集$url</dd><dd flag="mgtv">…</dd></dl>
                val items = child.childNodes
                for (itemIndex in 0 until items.length) {
                    val dd = items.item(itemIndex) as? Element ?: continue
                    if (!dd.tagName.equals("dd", true)) continue
                    val flag = dd.getAttribute("flag").trim()
                    fromNames.add(flag.ifEmpty { "线路${fromNames.size + 1}" })
                    urlGroups.add(dd.textContent.orEmpty().trim())
                }
                continue
            }
            val key = FIELD_ALIASES[tag] ?: continue
            val value = child.textContent.orEmpty().trim()
            if (value.isNotEmpty() && !row.has(key)) row.put(key, value)
        }
        if (urlGroups.isNotEmpty()) {
            row.put("vod_play_from", fromNames.joinToString("$$$"))
            row.put("vod_play_url", urlGroups.joinToString("$$$"))
        }
        return row
    }

    private fun intAttr(node: Element, name: String, fallback: Int): Int =
        node.getAttribute(name).trim().toIntOrNull() ?: fallback

    // 个别采集站会在非 CDATA 字段里直接写裸 &（比如「A&B」），先转义成 &amp; 再给它一次解析机会
    private val BARE_AMP = Regex("&(?!(?:[a-zA-Z][a-zA-Z0-9]*|#\\d+|#x[0-9a-fA-F]+);)")
    private fun escapeBareAmpersands(xml: String): String = BARE_AMP.replace(xml, "&amp;")

    private val FIELD_ALIASES = mapOf(
        "id" to "vod_id",
        "tid" to "type_id",
        "name" to "vod_name",
        "type" to "type_name",
        "pic" to "vod_pic",
        "lang" to "vod_lang",
        "area" to "vod_area",
        "year" to "vod_year",
        "state" to "vod_state",
        "note" to "vod_remarks",
        "actor" to "vod_actor",
        "director" to "vod_director",
        "des" to "vod_content",
        "score" to "vod_score",
        "last" to "vod_time"
    )
}

/** 苹果 CMS 字段归一化，对应网页端 src/lib/maccms.js。 */
internal object Maccms {
    private val YEAR = Regex("^\\d{4}$")

    fun collectSearch(raw: JSONObject): JSONArray {
        val list = raw.optJSONArray("list") ?: return JSONArray()
        val seen = HashSet<String>()
        val items = JSONArray()
        for (index in 0 until minOf(list.length(), MAX_ITEMS)) {
            val item = normalizeItem(list.optJSONObject(index)) ?: continue
            if (!seen.add(item.optString("id"))) continue
            items.put(item)
        }
        return items
    }

    fun normalizeItem(raw: JSONObject?): JSONObject? {
        if (raw == null) return null

        val id = jsonField(raw, 40, "vod_id", "id")
        val name = Texts.cleanTitle(firstValue(raw, "vod_name", "name"))
        if (id.isEmpty() || name.isEmpty()) return null

        val fromNames = rawValue(raw, "vod_play_from").split("$$$").filter { it.isNotEmpty() }
        val urlGroups = rawValue(raw, "vod_play_url").split("$$$").filter { it.isNotEmpty() }
        var episodeCount = 0
        urlGroups.forEach { group -> episodeCount += group.split('#').count { it.isNotEmpty() } }

        var year = jsonField(raw, 8, "vod_year")
        if (!YEAR.matches(year)) year = ""

        return JSONObject().apply {
            put("id", id)
            put("name", name)
            put("pic", UrlGuard.safeRemoteUrl(jsonField(raw, 800, "vod_pic"), 800))
            put("year", year)
            put("area", Texts.stripTags(jsonField(raw, 24, "vod_area")))
            put("type", Texts.stripTags(jsonField(raw, 40, "type_name", "vod_class")))
            put("remarks", Texts.stripTags(jsonField(raw, 60, "vod_remarks")))
            put("score", scoreOf(raw))
            put("lines", if (fromNames.isNotEmpty()) fromNames.size else urlGroups.size)
            put("episodes", episodeCount)
        }
    }

    // 播放地址格式：线路$$$线路，线路内 集名$地址#集名$地址
    fun parseGroups(raw: JSONObject?): JSONArray {
        if (raw == null) return JSONArray()
        val fromNames = rawValue(raw, "vod_play_from").split("$$$")
        val urlGroups = rawValue(raw, "vod_play_url").split("$$$")
        val groups = JSONArray()

        urlGroups.forEachIndexed { index, chunk ->
            if (chunk.isEmpty()) return@forEachIndexed
            val episodes = JSONArray()
            chunk.split('#').forEachIndexed { episodeIndex, segment ->
                val separator = segment.indexOf('$')
                var name = if (separator >= 0) segment.substring(0, separator) else ""
                var link = if (separator >= 0) segment.substring(separator + 1) else ""
                name = Texts.stripTags(Texts.cleanText(name, 60)).ifEmpty { "第${episodeIndex + 1}集" }
                link = normalizePlayUrl(link)
                if (link.isNotEmpty()) {
                    episodes.put(JSONObject().put("name", name).put("url", link))
                }
            }
            if (episodes.length() > 0) {
                val name = Texts.cleanText(fromNames.getOrNull(index), 40).ifEmpty { "线路${index + 1}" }
                groups.put(JSONObject().put("name", name).put("episodes", episodes))
            }
        }
        return groups
    }

    fun normalizePlayUrl(raw: String): String {
        var value = raw.trim()
        if (value.isEmpty()) return ""
        if (value.startsWith("//")) value = "https:$value"
        if (!Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(value)) return ""
        return value.take(1000)
    }

    /** 取原始字段值（不做空白折叠），播放地址里出现空格时不会被改写。 */
    fun rawValue(raw: JSONObject, key: String): String {
        val value = raw.opt(key) ?: return ""
        if (value == JSONObject.NULL) return ""
        return value.toString()
    }

    private fun firstValue(raw: JSONObject, vararg keys: String): Any? {
        for (key in keys) {
            if (!raw.has(key)) continue
            val value = raw.opt(key) ?: continue
            if (value == JSONObject.NULL) continue
            if (value is String && value.isBlank()) continue
            return value
        }
        return null
    }

    private fun scoreOf(raw: JSONObject): Double {
        val text = jsonText(raw, "vod_score")
        val score = text.toDoubleOrNull() ?: return 0.0
        return if (score.isNaN() || score.isInfinite()) 0.0 else score
    }

    private const val MAX_ITEMS = 40
}
