package com.shenzjd.tvhub

import android.content.Context
import android.net.Uri
import android.util.Base64
import android.util.Log
import android.util.LruCache
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URL
import java.net.URLEncoder
import java.security.MessageDigest
import java.text.Normalizer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * 本地前端与数据接口入口。
 *
 * 页面从 https://appassets.androidplatform.net/ 加载，静态资源走 AssetManager；
 * 搜索、详情、片库、图片、清单、探活都由壳内直接访问上游，不依赖 Worker。
 * 尚未本地化的接口（榜单、发现、TVBox、更新检查）暂时透传到远端 Worker，便于分批迁移。
 */
class LocalWeb(private val context: Context, private val remoteOrigin: String) {

    private val television = DeviceMode.isTelevision(context)

    private val assetLoader = WebViewAssetLoader.Builder()
        .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(context))
        .build()

    private val cms = CmsClient()
    private val browse = CmsBrowse(cms)

    private val searchCache = TtlCache<JSONObject>(160)
    private val detailCache = TtlCache<JSONObject>(160)
    private val browseCache = TtlCache<JSONObject>(80)
    private val probeCache = TtlCache<JSONObject>(80)

    private val imageCache = object : LruCache<String, CachedImage>(IMAGE_CACHE_BYTES) {
        override fun sizeOf(key: String, value: CachedImage): Int = value.data.size
    }

    // WebView 的 shouldInterceptRequest 在一条后台线程上串行回调：只要在回调里等网络（片库、搜索、海报都要
// 几百毫秒到几秒），后面所有本地接口、海报和动态加载的脚本全得排队，首页会卡上十秒、点导航也没反应。
    // 所以拦截回调里绝不等网络：缓存命中直接回完整字节；没命中就立刻回「pending / 占位图」，
    // 真正的上游请求丢给下面两个线程池，网页按 retryAfterMs 轮询、图片等壳通知再重新指过来。
    // 数据接口和图片分开两个池，几十张慢海报占不满接口用的线程。
    private val apiWorkers = Executors.newFixedThreadPool(16) { runnable ->
        Thread(runnable, "tvhub-api").apply { isDaemon = true }
    }
    private val imageWorkers = Executors.newFixedThreadPool(12) { runnable ->
        Thread(runnable, "tvhub-img").apply { isDaemon = true }
    }
    // 已经派给线程池的上游任务（同一 key 只跑一个）
    private val inflightJobs = ConcurrentHashMap<String, Boolean>()
    // 后台任务失败的结果：下一次轮询取走并原样转成错误响应
    private val jobFailures = ConcurrentHashMap<String, JobFailure>()
    private val classesCache = TtlCache<JSONArray>(40)
    private val pingCache = TtlCache<JSONObject>(40)
    private val imageWrites = AtomicInteger(0)
    private val imageFailedAt = ConcurrentHashMap<String, Long>()
    private val imageDiskDir by lazy { File(context.cacheDir, "tvhub-images").apply { mkdirs() } }

    // 海报在后台下载完成后回调（MainActivity 负责把通知送进 WebView）：
    // 网页把用到这张原图的 <img> / 背景图重新指一次，那一次请求直接命中内存/磁盘缓存。
    var onImageReady: ((String) -> Unit)? = null

    // 片源真实地址只放 res/raw：网页侧读不到，也就不会把上游地址暴露给页面脚本
    private val config: JSONObject? by lazy {
        try {
            val text = context.resources.openRawResource(R.raw.tvhub_config)
                .bufferedReader()
                .use { it.readText() }
            JSONObject(text)
        } catch (error: Exception) {
            Log.e(TAG, "读取内置片源配置失败", error)
            null
        }
    }

    private val builtinSources: Map<String, Source> by lazy {
        val array = config?.optJSONArray("sources") ?: return@lazy emptyMap()
        val map = HashMap<String, Source>()
        for (index in 0 until array.length()) {
            val row = array.optJSONObject(index) ?: continue
            val id = row.optString("id").trim()
            val url = row.optString("url").trim()
            if (id.isEmpty() || url.isEmpty()) continue
            map[id] = Source(id, row.optString("name").trim().ifEmpty { id }, url)
        }
        map
    }

    fun intercept(request: WebResourceRequest): WebResourceResponse? {
        val uri = request.url
        if (uri.scheme != "https" || uri.host != "appassets.androidplatform.net" || uri.port != -1) return null
        if (uri.path?.startsWith("/api/") == true) return handleApi(uri)
        val response = assetLoader.shouldInterceptRequest(uri) ?: return null
        // 电视壳视频由 ExoPlayer 播放，网页不碰外部媒体；手机/平板壳详情页的网页播放器（hls.js）要直连采集源的
        // 清单和分片（不少是 http），这里放开跨域连接与媒体源，否则 fetch/XHR 和 <video> 会被 CSP 拦掉
        val mediaPolicy = if (television) {
            "connect-src 'self'; media-src 'self'; "
        } else {
            "connect-src 'self' https: http:; media-src 'self' blob: https: http:; "
        }
        response.responseHeaders = response.responseHeaders.orEmpty() + mapOf(
            "X-Content-Type-Options" to "nosniff",
            "Referrer-Policy" to "no-referrer",
            "Content-Security-Policy" to "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
                "img-src 'self' data: https:; " + mediaPolicy +
                "worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'self'"
        )
        return response
    }

    private fun handleApi(uri: Uri): WebResourceResponse = when (uri.path) {
        // 读内置配置的小接口原地返回，几毫秒就完
        "/api/sources" -> local { sourcesResponse() }
        "/api/config" -> local { configResponse() }
        // 其余接口都在函数里先查缓存，未命中就派后台任务并立刻返回 pending（见 scheduleJob）
        "/api/search" -> local { searchResponse(uri) }
        "/api/detail" -> local { detailResponse(uri) }
        "/api/browse" -> local { browseResponse(uri) }
        "/api/img" -> local { imageResponse(uri) }
        "/api/m3u8" -> local { manifestResponse(uri) }
        "/api/probe" -> local { probeResponse(uri) }
        "/api/ping" -> local { pingResponse(uri) }
        else -> local { proxy(uri) }
    }

    private inline fun local(produce: () -> WebResourceResponse): WebResourceResponse = try {
        produce()
    } catch (error: ApiException) {
        Responses.error(error.status, error.message, error.code)
    } catch (error: Exception) {
        Log.e(TAG, "接口处理失败", error)
        Responses.error(500, "服务暂时不可用", "server_error")
    }

    // 后台任务跑完前，网页每隔 retryAfterMs 再问一次；命中缓存/失败结果后自然停下
    private fun pendingResponse(): WebResourceResponse = Responses.pending()

    // 上一次后台任务失败留下的原因：取走一次并原样转成错误响应，网页的 fetchJSON 照常抛错
    private fun failureResponse(key: String): WebResourceResponse? {
        val failure = jobFailures.remove(key) ?: return null
        return Responses.error(failure.status, failure.message, failure.code)
    }

    private fun scheduleJob(key: String, task: () -> Unit) {
        if (inflightJobs.putIfAbsent(key, true) != null) return
        apiWorkers.execute {
            try {
                jobFailures.remove(key)
                task()
            } catch (error: ApiException) {
                jobFailures[key] = JobFailure(error.status, error.message, error.code)
            } catch (error: Exception) {
                Log.e(TAG, "接口任务失败 $key", error)
                jobFailures[key] = JobFailure(500, "服务暂时不可用", "server_error")
            } finally {
                inflightJobs.remove(key)
            }
        }
    }

    private class JobFailure(val status: Int, val message: String, val code: String)

    private fun sourcesResponse(): WebResourceResponse {
        val data = config ?: return Responses.error(500, "内置片源读取失败")
        val body = JSONObject().apply {
            put("ok", true)
            put("version", data.optInt("version", 1))
            put("sources", data.optJSONArray("publicSources") ?: data.optJSONArray("sources"))
        }
        return Responses.json(body, cacheControl = "public, max-age=300")
    }

    private fun configResponse(): WebResourceResponse {
        val value = config?.optJSONObject("config") ?: return Responses.error(500, "内置配置读取失败")
        return Responses.json(value, cacheControl = "public, max-age=300")
    }

    private fun searchResponse(uri: Uri): WebResourceResponse {
        val source = resolveSource(uri)
        val keyword = Texts.cleanText(uri.getQueryParameter("wd"), 60)
        if (keyword.isEmpty()) throw ApiException(400, "", "请输入搜索关键词")
        val page = clampInt(uri.getQueryParameter("page"), 1, 1, 20)

        val key = "search|${source.key}|$keyword|$page"
        val value = searchCache.get(key) ?: run {
            failureResponse(key)?.let { return it }
            scheduleJob(key) {
                val result = buildSearch(source, keyword, page)
                val count = result.optJSONArray("items")?.length() ?: 0
                // 空结果也要短存一份，冷门关键词别每次都把上游打一遍
                searchCache.put(key, result, if (count > 0) CACHE_SEARCH_TTL else CACHE_SEARCH_EMPTY_TTL)
            }
            return pendingResponse()
        }

        val body = JSONObject().apply {
            put("ok", true)
            put("source", value.getJSONObject("source"))
            put("keyword", value.getString("keyword"))
            put("page", value.getInt("page"))
            put("total", value.optInt("total", 0))
            put("items", value.optJSONArray("items") ?: JSONArray())
            val fallback = value.optString("fallbackQuery")
            if (fallback.isNotEmpty()) put("fallbackQuery", fallback)
            put("cached", true)
        }
        return Responses.json(body, cacheControl = "public, max-age=60")
    }

    private fun buildSearch(source: Source, keyword: String, page: Int): JSONObject {
        val primary = cms.fetchJson(
            source,
            mapOf("ac" to "detail", "wd" to keyword, "pg" to page.toString()),
            TIMEOUT_SEARCH_MS
        )
        var items = Maccms.collectSearch(primary)
        var total = primary.optInt("total", 0).let { if (it > 0) it else items.length() }
        var fallbackQuery = ""

        // 片名里带年份/季数时采集站经常一条都匹配不到，只在首页结果为空时退回主标题再搜一次
        if (items.length() == 0 && page == 1) {
            val guess = fallbackQueryOf(keyword)
            if (guess.isNotEmpty()) {
                try {
                    val secondary = cms.fetchJson(
                        source,
                        mapOf("ac" to "detail", "wd" to guess, "pg" to "1"),
                        TIMEOUT_SEARCH_MS
                    )
                    val fallbackItems = Maccms.collectSearch(secondary)
                    if (fallbackItems.length() > 0) {
                        items = fallbackItems
                        total = secondary.optInt("total", 0).let { if (it > 0) it else fallbackItems.length() }
                        fallbackQuery = guess
                    }
                } catch (error: Exception) {
                    // 扩展搜索只是兜底，失败时保留原来的空结果
                }
            }
        }

        return JSONObject().apply {
            put("source", JSONObject().put("id", source.id).put("name", source.name))
            put("keyword", keyword)
            put("page", page)
            put("total", total)
            put("items", items)
            if (fallbackQuery.isNotEmpty()) put("fallbackQuery", fallbackQuery)
        }
    }

    private fun detailResponse(uri: Uri): WebResourceResponse {
        val source = resolveSource(uri)
        val id = Texts.cleanText(uri.getQueryParameter("id"), 40)
        if (id.isEmpty()) throw ApiException(400, "", "缺少影片 ID")

        val key = "detail|${source.key}|$id"
        val value = detailCache.get(key) ?: run {
            failureResponse(key)?.let { return it }
            scheduleJob(key) {
                val result = buildDetail(source, id)
                detailCache.put(key, result, CACHE_DETAIL_TTL)
            }
            return pendingResponse()
        }

        val body = JSONObject().apply {
            put("ok", true)
            put("source", value.getJSONObject("source"))
            put("item", value.getJSONObject("item"))
            put("lines", value.optJSONArray("lines") ?: JSONArray())
            put("cached", true)
        }
        return Responses.json(body, cacheControl = "public, max-age=300")
    }

    private fun buildDetail(source: Source, id: String): JSONObject {
        val raw = cms.fetchJson(
            source,
            mapOf("ac" to "detail", "ids" to id),
            TIMEOUT_DETAIL_MS
        )
        val list = raw.optJSONArray("list") ?: JSONArray()
        var first: JSONObject? = null
        for (position in 0 until list.length()) {
            val row = list.optJSONObject(position) ?: continue
            if (jsonText(row, "vod_id") == id) {
                first = row
                break
            }
        }
        if (first == null) first = list.optJSONObject(0)

        val item = Maccms.normalizeItem(first)
            ?: throw ApiException(404, "not_found", "没有找到这部影片")
        return JSONObject().apply {
            put("source", JSONObject().put("id", source.id).put("name", source.name))
            put("item", item)
            put("lines", Maccms.parseGroups(first))
        }
    }

    private fun browseResponse(uri: Uri): WebResourceResponse {
        val source = resolveSource(uri)
        val category = Texts.cleanText(uri.getQueryParameter("cat"), 20).ifEmpty { "movie" }
        if (category == "classes") {
            val key = "classes|${source.key}"
            val classes = classesCache.get(key) ?: run {
                failureResponse(key)?.let { return it }
                scheduleJob(key) {
                    val result = browse.classes(source)
                    classesCache.put(key, result, if (result.length() > 0) CACHE_BROWSE_TTL else CACHE_BROWSE_EMPTY_TTL)
                }
                return pendingResponse()
            }
            val body = JSONObject().apply {
                put("ok", true)
                put("source", JSONObject().put("id", source.id).put("name", source.name))
                put("classes", classes)
            }
            return Responses.json(body, cacheControl = "public, max-age=300")
        }
        if (!CmsBrowse.isBrowseCategory(category)) throw ApiException(400, "bad_category", "未知的片库分类")
        val typeId = Texts.cleanText(uri.getQueryParameter("type"), 80)
        val page = clampInt(uri.getQueryParameter("page"), 1, 1, 20)

        val key = "browse|${source.key}|$category|$page|$typeId"
        val value = browseCache.get(key) ?: run {
            failureResponse(key)?.let { return it }
            scheduleJob(key) {
                val result = browse.page(source, category, page, typeId)
                val count = result.optJSONArray("items")?.length() ?: 0
                browseCache.put(key, result, if (count > 0) CACHE_BROWSE_TTL else CACHE_BROWSE_EMPTY_TTL)
            }
            return pendingResponse()
        }

        val body = JSONObject().apply {
            put("ok", true)
            put("source", value.getJSONObject("source"))
            put("category", value.getString("category"))
            put("page", value.getInt("page"))
            put("via", value.optString("via"))
            put("items", value.optJSONArray("items") ?: JSONArray())
            put("hasMore", value.optBoolean("hasMore"))
            put("updatedAt", value.optString("updatedAt"))
            put("cached", true)
        }
        return Responses.json(body, cacheControl = "public, max-age=120")
    }

    // m3u8 清单代理：只取几 KB 的清单并把相对地址改写成绝对地址，
    // 分片依然直连源站，不把手机当视频 CDN。
    private fun manifestResponse(uri: Uri): WebResourceResponse {
        val target = UrlGuard.safeRemoteUrl(uri.getQueryParameter("u"))
        if (target.isEmpty()) throw ApiException(400, "", "播放清单地址无效")
        if (!UrlGuard.looksPlaylistUrl(target)) throw ApiException(400, "", "只支持 m3u8 播放清单")

        val sourceId = uri.getQueryParameter("r")
        val referer = refererOf(sourceId)
        val payload = try {
            cms.fetch(
                target,
                TIMEOUT_MANIFEST_MS,
                headers = mapOf("Accept" to "*/*", "Referer" to referer)
            )
        } catch (error: ApiException) {
            when (error.code) {
                "timeout" -> throw ApiException(504, "timeout", "播放清单响应超时")
                "network" -> throw ApiException(502, "network", "无法连接播放清单")
                else -> throw error
            }
        }
        if (payload.status !in 200..299) {
            throw ApiException(502, "upstream", "播放清单返回 ${payload.status}")
        }
        UrlGuard.assertPublic(payload.finalUrl)

        val text = String(payload.bytes, Charsets.UTF_8).removePrefix("\uFEFF")
        if (!text.trimStart().startsWith("#EXTM3U")) {
            throw ApiException(415, "not_playlist", "该地址不是 m3u8 播放清单")
        }
        return Responses.text(
            rewriteManifest(text, payload.finalUrl, sourceId),
            "application/vnd.apple.mpegurl",
            cacheControl = "no-store"
        )
    }

    private fun imageResponse(uri: Uri): WebResourceResponse {
        val target = UrlGuard.safeRemoteUrl(uri.getQueryParameter("u"), maxLength = 1200)
        if (target.isEmpty()) throw ApiException(400, "", "图片地址无效")

        val referer = refererOf(uri.getQueryParameter("r")).ifEmpty { defaultImageReferer(target) }
        val key = "$target|$referer"
        imageCache.get(key)?.let { cached ->
            return imageResponse(cached)
        }
        readDiskImage(key)?.let { cached ->
            imageCache.put(key, cached)
            return imageResponse(cached)
        }

        // 内存和磁盘都没有：立刻回一张透明占位图，真正的下载丢进图片线程池，绝不在这里等网络
        // （回调线程是单线程串行的，一张慢图就会把后面所有接口、海报和脚本请求全堵住）。
        // 下完后写进两级缓存，再通知网页把用到这张原图的 <img>/背景图重新指一次——那一次直接命中缓存。
        val failedAt = imageFailedAt[key]
        val now = System.currentTimeMillis()
        if (failedAt == null || now - failedAt > IMAGE_FAIL_COOLDOWN_MS) {
            scheduleImageFetch(key, target, referer)
        }
        return placeholderImage()
    }

    private fun scheduleImageFetch(key: String, target: String, referer: String) {
        val jobKey = "img|$key"
        if (inflightJobs.putIfAbsent(jobKey, true) != null) return
        imageWorkers.execute {
            try {
                // 排队期间可能已经被别的卡片请求下好了
                if (imageCache.get(key) == null && readDiskImage(key) == null) {
                    val fresh = fetchImage(target, referer)
                    imageCache.put(key, fresh)
                    writeDiskImage(key, fresh)
                    imageFailedAt.remove(key)
                    notifyImageReady(target)
                }
            } catch (error: Exception) {
                if (imageFailedAt.size > 300) imageFailedAt.clear()
                imageFailedAt[key] = System.currentTimeMillis()
                Log.w(TAG, "图片加载失败 $target: ${error.message}")
            } finally {
                inflightJobs.remove(jobKey)
            }
        }
    }

    private fun notifyImageReady(url: String) {
        val callback = onImageReady ?: return
        try {
            callback(url)
        } catch (error: Exception) {
            Log.w(TAG, "图片就绪通知失败: ${error.message}")
        }
    }

    // 1×1 全透明 GIF：先占住 img 的位置，底下 CSS 的首字占位照样透出来；不带缓存，真图到了好立刻换
    private fun placeholderImage(): WebResourceResponse = Responses.bytes(
        Base64.decode(PLACEHOLDER_PIXEL, Base64.NO_WRAP),
        "image/gif",
        cacheControl = "no-store",
        extra = mapOf("Content-Security-Policy" to "default-src 'none'; sandbox")
    )

    private fun imageResponse(image: CachedImage): WebResourceResponse = Responses.bytes(
        image.data,
        image.mime,
        cacheControl = "public, max-age=$CACHE_IMG_TTL, immutable",
        extra = mapOf("Content-Security-Policy" to "default-src 'none'; sandbox")
    )

    private fun fetchImage(target: String, referer: String): CachedImage {
        fun attempt(withReferer: Boolean): CmsClient.Payload = cms.fetch(
            target,
            TIMEOUT_IMG_MS,
            headers = buildMap {
                put("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8")
                if (withReferer && referer.isNotEmpty()) put("Referer", referer)
            },
            maxBytes = MAX_IMAGE_BYTES,
            tooLargeMessage = "图片过大"
        )

        val payload = try {
            val first = attempt(true)
            // 部分图床校验 Referer，带了反而 403，第二次不带再试
            if (first.status in 200..299) first else attempt(false)
        } catch (error: ApiException) {
            if (error.code == "timeout") throw ApiException(504, "", "图片加载超时")
            throw error
        }

        if (payload.status !in 200..299) throw ApiException(502, "", "图片源返回 ${payload.status}")
        UrlGuard.assertPublic(payload.finalUrl)
        val mime = imageTypeOf(payload.contentType, payload.finalUrl)
            ?: throw ApiException(415, "", "该地址不是支持的图片格式")
        return CachedImage(mime, payload.bytes)
    }

    // ---- 图片磁盘缓存：内存缓存最多 12MB、进程一退就没了，冷启动时整屏海报都得回源。
    // 按「地址 + Referer」的 SHA-1 存到 cacheDir/tvhub-images，下次打开直接读文件。 ----

    private fun diskFileOf(key: String): File {
        val digest = MessageDigest.getInstance("SHA-1").digest(key.toByteArray(Charsets.UTF_8))
        val name = digest.joinToString("") { String.format("%02x", it) }
        return File(imageDiskDir, name)
    }

    private fun readDiskImage(key: String): CachedImage? {
        val file = diskFileOf(key)
        if (!file.isFile) return null
        return try {
            val size = file.length()
            if (size <= 0 || size > MAX_IMAGE_BYTES.toLong()) {
                file.delete()
                return null
            }
            val bytes = file.readBytes()
            val mime = sniffImageMime(bytes)
            if (mime == null) {
                file.delete()
                return null
            }
            // 命中就刷新修改时间：清理时按「最久没用」淘汰
            file.setLastModified(System.currentTimeMillis())
            CachedImage(mime, bytes)
        } catch (error: Exception) {
            null
        }
    }

    private fun writeDiskImage(key: String, image: CachedImage) {
        try {
            val file = diskFileOf(key)
            val temp = File(imageDiskDir, file.name + ".tmp")
            temp.writeBytes(image.data)
            if (!temp.renameTo(file)) {
                file.delete()
                if (!temp.renameTo(file)) {
                    temp.delete()
                    return
                }
            }
            trimImageDiskIfNeeded()
        } catch (error: Exception) {
            Log.w(TAG, "写图片缓存失败: ${error.message}")
        }
    }

    // 每写 32 张看一次目录：超过上限就按最久没用的顺序删到保留线以下
    private fun trimImageDiskIfNeeded() {
        if (imageWrites.incrementAndGet() % 32 != 0) return
        try {
            val files = imageDiskDir.listFiles()?.filter { it.isFile } ?: return
            var total = files.sumOf { it.length() }
            if (total <= IMAGE_DISK_MAX_BYTES) return
            for (item in files.sortedBy { it.lastModified() }) {
                if (total <= IMAGE_DISK_KEEP_BYTES) break
                total -= item.length()
                item.delete()
            }
        } catch (error: Exception) {
            Log.w(TAG, "清理图片缓存失败: ${error.message}")
        }
    }

    // 从文件读回来的图没有 Content-Type，按文件头认格式
    private fun sniffImageMime(bytes: ByteArray): String? {
        fun at(index: Int): Int = if (index < bytes.size) bytes[index].toInt() and 0xFF else -1
        if (bytes.size >= 3 && at(0) == 0xFF && at(1) == 0xD8 && at(2) == 0xFF) return "image/jpeg"
        if (bytes.size >= 8 && at(0) == 0x89 && at(1) == 0x50 && at(2) == 0x4E && at(3) == 0x47 &&
            at(4) == 0x0D && at(5) == 0x0A && at(6) == 0x1A && at(7) == 0x0A
        ) return "image/png"
        if (bytes.size >= 6 && at(0) == 0x47 && at(1) == 0x49 && at(2) == 0x46 && at(3) == 0x38) return "image/gif"
        if (bytes.size >= 12 && at(0) == 0x52 && at(1) == 0x49 && at(2) == 0x46 && at(3) == 0x46 &&
            at(8) == 0x57 && at(9) == 0x45 && at(10) == 0x42 && at(11) == 0x50
        ) return "image/webp"
        if (bytes.size >= 2 && at(0) == 0x42 && at(1) == 0x4D) return "image/bmp"
        if (bytes.size >= 12 && at(4) == 0x66 && at(5) == 0x74 && at(6) == 0x79 && at(7) == 0x70 &&
            at(8) == 0x61 && at(9) == 0x76 && at(10) == 0x69 && at(11) == 0x66
        ) return "image/avif"
        return null
    }

    private fun probeResponse(uri: Uri): WebResourceResponse {
        val target = UrlGuard.safeRemoteUrl(uri.getQueryParameter("u"))
        if (target.isEmpty()) throw ApiException(400, "", "地址无效")
        val looksMedia = MEDIA_URL.containsMatchIn(target) || M3U8_QUERY.containsMatchIn(target)
        if (!looksMedia) throw ApiException(400, "", "只支持视频地址探测")

        val referer = refererOf(uri.getQueryParameter("r"))
        val key = "probe|$target|$referer"
        val value = probeCache.get(key) ?: run {
            failureResponse(key)?.let { return it }
            scheduleJob(key) {
                val started = System.currentTimeMillis()
                val result = cms.probe(target, TIMEOUT_PROBE_MS, referer)
                UrlGuard.assertPublic(result.finalUrl)
                val reachable = result.status in 200..299
                val value = JSONObject().apply {
                    put("reachable", reachable)
                    put("status", result.status)
                    put("ms", System.currentTimeMillis() - started)
                    put("error", if (reachable) "" else result.error.ifEmpty { "HTTP ${result.status}" })
                }
                // 不可达也短存一会儿：轮询模型下得有个结果能读回去，不然每次轮询都会重新探一遍
                probeCache.put(key, value, if (reachable) CACHE_PROBE_TTL else CACHE_PROBE_FAIL_TTL)
            }
            return pendingResponse()
        }

        val body = JSONObject().apply {
            put("ok", true)
            put("reachable", value.optBoolean("reachable"))
            put("status", value.optInt("status"))
            put("ms", value.optLong("ms"))
            put("error", value.optString("error"))
            put("cached", true)
        }
        return Responses.json(body)
    }

    private fun pingResponse(uri: Uri): WebResourceResponse {
        val source = try {
            resolveSource(uri)
        } catch (error: ApiException) {
            return Responses.json(
                JSONObject().put("ok", false).put("ms", 0).put("error", error.message),
                200
            )
        }
        val key = "ping|${source.key}"
        val value = pingCache.get(key) ?: run {
            failureResponse(key)?.let { return it }
            scheduleJob(key) {
                val started = System.currentTimeMillis()
                val result = try {
                    val raw = cms.fetchJson(
                        source,
                        mapOf("ac" to "detail", "wd" to "测试", "pg" to "1"),
                        TIMEOUT_PING_MS
                    )
                    JSONObject().apply {
                        put("ok", true)
                        put("ms", System.currentTimeMillis() - started)
                        put("count", raw.optJSONArray("list")?.length() ?: 0)
                    }
                } catch (error: Exception) {
                    JSONObject().apply {
                        put("ok", false)
                        put("ms", System.currentTimeMillis() - started)
                        put("error", error.message ?: "连接失败")
                    }
                }
                // 只短存一会儿：设置页里点「测试」就是想马上看到当前结果
                pingCache.put(key, result, CACHE_PING_TTL)
            }
            return pendingResponse()
        }
        return Responses.json(value)
    }

    // 过渡期：没有本地实现的接口仍走 Worker，等逐个替换完再删掉这层。
    private fun proxy(uri: Uri): WebResourceResponse {
        val target = buildString {
            append(remoteOrigin.trimEnd('/'))
            append(uri.encodedPath.orEmpty())
            uri.encodedQuery?.takeIf { it.isNotEmpty() }?.let { append('?').append(it) }
        }
        val request = Request.Builder()
            .url(target)
            .header("Accept", "*/*")
            .header("User-Agent", UA)
            .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.6")
            .build()

        return try {
            val response = cms.http.newCall(request).execute()
            val body = response.body
            if (body == null) {
                response.close()
                return Responses.error(502, "上游没有返回内容")
            }
            val contentType = response.header("Content-Type") ?: "application/octet-stream"
            val mime = contentType.substringBefore(';').trim().ifEmpty { "application/octet-stream" }
            val headers = LinkedHashMap<String, String>()
            headers["Cache-Control"] = response.header("Cache-Control") ?: "no-store"
            response.header("ETag")?.let { headers["ETag"] = it }
            headers["X-Content-Type-Options"] = "nosniff"
            WebResourceResponse(
                mime,
                charsetOf(contentType, mime),
                response.code,
                response.message.ifBlank { "OK" },
                headers,
                body.byteStream()
            )
        } catch (error: Exception) {
            Log.w(TAG, "代理 ${uri.path} 失败: ${error.message}")
            Responses.error(502, "网络请求失败")
        }
    }

    private fun resolveSource(uri: Uri): Source {
        val id = Texts.cleanText(uri.getQueryParameter("source"), 40)
        if (id.isNotEmpty()) {
            return builtinSources[id] ?: throw ApiException(404, "", "片源不存在")
        }

        val raw = uri.getQueryParameter("url").orEmpty()
        if (raw.isEmpty()) throw ApiException(400, "", "缺少片源参数")
        val target = UrlGuard.safeRemoteUrl(raw, maxLength = 800)
        if (target.isEmpty()) throw ApiException(400, "", "片源地址无效")
        if (!looksLikeMacCms(target)) throw ApiException(400, "", "仅支持苹果 CMS V10 采集接口地址")
        return Source("custom", "自定义片源", target)
    }

    private fun looksLikeMacCms(raw: String): Boolean {
        val path = try {
            URL(raw).path.orEmpty().lowercase()
        } catch (error: Exception) {
            return false
        }
        return path.endsWith(".php") || path.endsWith("/") || MAC_CMS_HINT.containsMatchIn(path)
    }

    private fun refererOf(sourceId: String?): String {
        if (sourceId.isNullOrEmpty()) return ""
        if (sourceId == "douban") return "https://movie.douban.com/"
        val source = builtinSources[sourceId] ?: return ""
        return sourceOrigin(source.url)
    }

    // 豆瓣图床校验 Referer，缺了会返回 418
    private fun defaultImageReferer(target: String): String {
        val host = UrlGuard.hostOf(target) ?: return ""
        return if (host == "doubanio.com" || host.endsWith(".doubanio.com")) "https://movie.douban.com/" else ""
    }

    private fun imageTypeOf(contentType: String?, url: String): String? {
        val type = contentType.orEmpty().substringBefore(';').trim().lowercase()
        if (IMAGE_TYPES.contains(type)) return type
        if (type != "application/octet-stream") return null
        val match = IMAGE_EXT.find(url) ?: return null
        return IMAGE_TYPE_BY_EXT[match.groupValues[1].lowercase()]
    }

    private fun rewriteManifest(text: String, baseUrl: String, sourceId: String?): String {
        val lines = text.replace("\r\n", "\n").split('\n')
        return lines.joinToString("\n") { line ->
            val value = line.trim()
            when {
                value.isEmpty() -> line
                value.startsWith("#") && !value.contains("URI=\"") -> line
                value.startsWith("#") -> URI_ATTR.replace(value) { match ->
                    "URI=\"" + rewriteManifestUri(match.groupValues[1], baseUrl, sourceId) + "\""
                }
                else -> rewriteManifestUri(value, baseUrl, sourceId)
            }
        }
    }

    private fun rewriteManifestUri(raw: String, baseUrl: String, sourceId: String?): String {
        val value = raw.trim()
        if (value.isEmpty()) return value
        // HLS 变量替换（{$var}）交给播放器自己处理，改写会破坏变量名
        if (value.contains("{$")) return value

        val base = baseUrl.toHttpUrlOrNull() ?: return value
        val absolute = base.resolve(value)?.toString() ?: return value
        return if (UrlGuard.looksPlaylistUrl(absolute)) manifestProxyPath(absolute, sourceId) else absolute
    }

    private fun manifestProxyPath(target: String, sourceId: String?): String {
        val params = StringBuilder("u=").append(encodeParam(target))
        if (!sourceId.isNullOrEmpty()) params.append("&r=").append(encodeParam(sourceId))
        return "/api/m3u8?$params"
    }

    private fun encodeParam(value: String): String =
        URLEncoder.encode(value, "UTF-8").replace("+", "%20")

    private fun clampInt(value: String?, fallback: Int, min: Int, max: Int): Int {
        val number = value?.toIntOrNull() ?: return fallback
        return minOf(max, maxOf(min, number))
    }

    // 片名降级搜索：把「庆余年 第二季 (2024)」压成「庆余年」，对应 src/search-title.js
    private fun fallbackQueryOf(keyword: String): String {
        val normalized = Normalizer.normalize(keyword, Normalizer.Form.NFKC)
            .replace(Regex("\\s+"), " ")
            .trim()
        if (normalized.isEmpty() || !FALLBACK_TRIGGER.containsMatchIn(normalized)) return ""

        var main = ""
        for (fragment in SEPARATORS.split(normalized)) {
            val part = fragment.trim()
            if (part.isEmpty() || YEAR_ONLY.matches(part)) continue
            if (part.codePointCount(0, part.length) > main.codePointCount(0, main.length)) main = part
        }
        if (main.isEmpty()) return ""

        var stripped = main.replace(SEASON_SUFFIX, "")
        stripped = stripped.replace(YEAR_SUFFIX, "").trim()
        if (stripped.codePointCount(0, stripped.length) >= 2) {
            main = stripped
        }
        return if (main == normalized) "" else main
    }

    // 只给文本类响应带 charset；图片带 charset 会被部分 WebView 当成文本处理。
    private fun charsetOf(contentType: String, mime: String): String? {
        val textual = mime.startsWith("text/") ||
            mime.contains("json") ||
            mime.contains("javascript") ||
            mime.contains("xml") ||
            mime.contains("mpegurl")
        if (!textual) return null
        return CHARSET.find(contentType)?.groupValues?.get(1)?.trim('"', ' ') ?: "utf-8"
    }

    private class CachedImage(val mime: String, val data: ByteArray)

    companion object {
        private const val TAG = "LocalWeb"
        private const val UA =
            "Mozilla/5.0 (Linux; Android 9; TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36"

        private const val TIMEOUT_SEARCH_MS = 5000L
        private const val TIMEOUT_DETAIL_MS = 10000L
        private const val TIMEOUT_MANIFEST_MS = 8000L
        private const val TIMEOUT_IMG_MS = 10000L
        private const val TIMEOUT_PROBE_MS = 5000L
        private const val TIMEOUT_PING_MS = 6000L

        private const val CACHE_SEARCH_TTL = 600_000L
        private const val CACHE_SEARCH_EMPTY_TTL = 120_000L
        private const val CACHE_DETAIL_TTL = 1_800_000L
        private const val CACHE_BROWSE_TTL = 600_000L
        private const val CACHE_BROWSE_EMPTY_TTL = 120_000L
        private const val CACHE_IMG_TTL = 604_800L
        private const val CACHE_PROBE_TTL = 120_000L
        private const val CACHE_PROBE_FAIL_TTL = 20_000L
        private const val CACHE_PING_TTL = 15_000L
        private const val IMAGE_FAIL_COOLDOWN_MS = 60_000L

        private const val MAX_IMAGE_BYTES = 8 * 1024 * 1024
        private const val IMAGE_CACHE_BYTES = 12 * 1024 * 1024
        private const val IMAGE_DISK_MAX_BYTES = 80L * 1024 * 1024
        private const val IMAGE_DISK_KEEP_BYTES = 48L * 1024 * 1024

        // 1×1 全透明 GIF，图片缓存没命中时先回它占位
        private const val PLACEHOLDER_PIXEL = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"

        private val IMAGE_TYPES = setOf(
            "image/jpeg", "image/png", "image/webp", "image/gif", "image/avif", "image/bmp"
        )
        private val IMAGE_TYPE_BY_EXT = mapOf(
            "jpg" to "image/jpeg",
            "jpeg" to "image/jpeg",
            "png" to "image/png",
            "webp" to "image/webp",
            "gif" to "image/gif",
            "avif" to "image/avif",
            "bmp" to "image/bmp"
        )
        private val IMAGE_EXT = Regex("\\.(jpe?g|png|webp|gif|avif|bmp)(?:$|[?#])", RegexOption.IGNORE_CASE)

        private val MEDIA_URL = Regex("\\.(?:m3u8|mp4|webm|flv|mkv|m4v)(?:$|[?#])", RegexOption.IGNORE_CASE)
        private val M3U8_QUERY = Regex("[?&](?:type|format)=m3u8", RegexOption.IGNORE_CASE)
        private val MAC_CMS_HINT = Regex("(?:api|vod|provide)")
        private val URI_ATTR = Regex("URI=\"([^\"]*)\"")
        private val CHARSET = Regex("charset=([^;\\s]+)", RegexOption.IGNORE_CASE)

        private val FALLBACK_TRIGGER = Regex(
            "(?:19|20)\\d{2}|第[一二三四五六七八九十百\\d]+季|season\\s*\\d+|s\\d{1,2}|[\\[【(（]",
            RegexOption.IGNORE_CASE
        )
        private val SEPARATORS = Regex("[().,!?;:#&|/~\\\\、。，！？；：＃＆｜／＼～〜…\\[\\]【】〔〕]+")
        private val YEAR_ONLY = Regex("^(?:19|20)\\d{2}$")
        private val SEASON_SUFFIX = Regex(
            "(?:第[一二三四五六七八九十百\\d]+季|season\\s*\\d+|s\\d{1,2})$",
            RegexOption.IGNORE_CASE
        )
        private val YEAR_SUFFIX = Regex("[\\s:：\\-—_·]+(?:19|20)\\d{2}$")
    }
}
