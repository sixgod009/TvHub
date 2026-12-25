package com.shenzjd.tvhub

import android.webkit.WebResourceResponse
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.net.URL

/**
 * 接口层业务错误：status / code / message 会原样变成 JSON 响应，
 * 与 Worker 端的 HttpError 口径保持一致，前端不用区分数据来自哪一侧。
 */
class ApiException(val status: Int, val code: String = "", override val message: String) : Exception(message)

/** 上游文本清洗，规则与网页端 src/lib/text.js 一致。 */
internal object Texts {
    private val CONTROL = Regex("[\\u0000-\\u001f\\u007f]")
    private val SPACES = Regex("\\s+")
    private val TAGS = Regex("<[^>]*>")
    private val TITLE_TAIL = Regex("[\\s$#]+$")

    fun cleanText(value: Any?, maxLength: Int): String {
        if (value == null || value == JSONObject.NULL) return ""
        return value.toString()
            .replace(CONTROL, " ")
            .replace(SPACES, " ")
            .trim()
            .take(maxLength)
    }

    fun stripTags(value: String?): String = TAGS.replace(value.orEmpty(), "").trim()

    // 采集站偶尔把两个片名用 $ 拼在一起，展示时只取第一个，并清掉尾部残留分隔符。
    fun cleanTitle(value: Any?): String {
        var text = stripTags(cleanText(value, 160))
        val cut = text.indexOf('$')
        if (cut > 0) text = text.substring(0, cut)
        return TITLE_TAIL.replace(text, "").trim()
    }
}

/** 地址闸门：只放行公网 http(s)，拒绝内网、回环、带账号信息的地址（对应 src/lib/url.js）。 */
internal object UrlGuard {
    private val HTTP = Regex("^https?://", RegexOption.IGNORE_CASE)
    private val IPV4 = Regex("^\\d{1,3}(?:\\.\\d{1,3}){3}$")
    private val BARE_HOST = Regex("^\\d+$")
    private val HEX_HOST = Regex("^0x[0-9a-f]+$", RegexOption.IGNORE_CASE)

    fun safeRemoteUrl(raw: String?, maxLength: Int = 1000): String {
        var value = raw.orEmpty().trim()
        if (value.isEmpty()) return ""
        if (value.startsWith("//")) value = "https:$value"
        if (!HTTP.containsMatchIn(value)) return ""
        if (authorityOf(value).contains('@')) return ""
        val host = hostOf(value) ?: return ""
        if (isPrivateHost(host)) return ""
        return value.take(maxLength)
    }

    fun assertPublic(raw: String) {
        val value = raw.trim()
        if (!HTTP.containsMatchIn(value)) throw ApiException(400, "", "地址无效")
        if (authorityOf(value).contains('@')) throw ApiException(400, "", "地址不允许携带账号信息")
        val host = hostOf(value) ?: throw ApiException(400, "", "地址无效")
        if (isPrivateHost(host)) throw ApiException(403, "", "该地址不允许访问")
    }

    fun hostOf(raw: String): String? = try {
        val host = URL(raw).host
        if (host.isNullOrEmpty()) null else host.lowercase().removePrefix("[").removeSuffix("]")
    } catch (error: Exception) {
        null
    }

    fun isPrivateHost(host: String): Boolean {
        val value = host.lowercase()
        if (value.isEmpty()) return true
        if (value == "localhost" || value.endsWith(".localhost") ||
            value.endsWith(".local") || value.endsWith(".internal")
        ) {
            return true
        }
        if (value.contains(':')) {
            if (value == "::1" || value == "::") return true
            if (value.startsWith("fc") || value.startsWith("fd") || value.startsWith("fe80")) return true
        }
        if (BARE_HOST.matches(value) || HEX_HOST.matches(value)) return true
        return isPrivateIpv4(value)
    }

    fun looksPlaylistUrl(raw: String): Boolean = try {
        val url = URL(raw)
        val protocol = url.protocol.lowercase()
        if (protocol != "http" && protocol != "https") {
            false
        } else {
            val path = url.path.orEmpty().lowercase()
            path.endsWith(".m3u8") || Regex("[?&](?:type|format)=m3u8", RegexOption.IGNORE_CASE)
                .containsMatchIn(url.query.orEmpty())
        }
    } catch (error: Exception) {
        false
    }

    private fun authorityOf(value: String): String {
        val start = value.indexOf("://").let { if (it < 0) return "" else it + 3 }
        val end = value.indexOf('/', start).let { if (it < 0) value.length else it }
        return value.substring(start, end)
    }

    private fun isPrivateIpv4(host: String): Boolean {
        if (!IPV4.matches(host)) return false
        val parts = host.split('.').map { it.toIntOrNull() ?: return true }
        if (parts.any { it < 0 || it > 255 }) return true
        val a = parts[0]
        val b = parts[1]
        if (a == 0 || a == 10 || a == 127) return true
        if (a == 169 && b == 254) return true
        if (a == 172 && b in 16..31) return true
        if (a == 192 && b == 168) return true
        if (a == 100 && b in 64..127) return true
        return a >= 224
    }
}

/** WebResourceResponse 工厂：统一补 nosniff 与缓存头。 */
internal object Responses {
    fun json(data: JSONObject, status: Int = 200, cacheControl: String = "no-store"): WebResourceResponse =
        json(data.toString(), status, cacheControl)

    fun json(body: String, status: Int = 200, cacheControl: String = "no-store"): WebResourceResponse {
        val headers = linkedMapOf(
            "Cache-Control" to cacheControl,
            "X-Content-Type-Options" to "nosniff"
        )
        return WebResourceResponse(
            "application/json",
            "utf-8",
            status,
            if (status == 200) "OK" else "Error",
            headers,
            ByteArrayInputStream(body.toByteArray(Charsets.UTF_8))
        )
    }

    fun text(body: String, mime: String, cacheControl: String = "no-store"): WebResourceResponse {
        val headers = linkedMapOf(
            "Cache-Control" to cacheControl,
            "X-Content-Type-Options" to "nosniff"
        )
        return WebResourceResponse(
            mime,
            "utf-8",
            200,
            "OK",
            headers,
            ByteArrayInputStream(body.toByteArray(Charsets.UTF_8))
        )
    }

    fun bytes(
        body: ByteArray,
        mime: String,
        cacheControl: String = "no-store",
        extra: Map<String, String> = emptyMap()
    ): WebResourceResponse {
        val headers = linkedMapOf(
            "Cache-Control" to cacheControl,
            "X-Content-Type-Options" to "nosniff"
        )
        headers.putAll(extra)
        // 图片不能带 charset，否则老 WebView 会当文本解析
        return WebResourceResponse(mime, null, 200, "OK", headers, ByteArrayInputStream(body))
    }

    fun error(status: Int, message: String, code: String = ""): WebResourceResponse = json(JSONObject().apply {
        put("ok", false)
        put("error", message)
        if (code.isNotEmpty()) put("code", code)
    }, status)

    // 上游请求已经派给后台线程、结果还没出来：网页看到 code=pending 就隔 retryAfterMs 再来问一次。
    // 壳的拦截回调是单线程串行的，绝不能在回调里等上游，否则会把整个页面的资源加载都堵住。
    fun pending(retryAfterMs: Long = 220L): WebResourceResponse = json(JSONObject().apply {
        put("ok", false)
        put("code", "pending")
        put("error", "")
        put("retryAfterMs", retryAfterMs)
    }, cacheControl = "no-store")
}

/** 进程内 TTL 缓存：壳内没有 KV，搜索/详情/片库的分类表放这里就够用。 */
internal class TtlCache<V>(private val maxEntries: Int = 200) {
    private class Entry<V>(val value: V, val expiresAt: Long)

    private val map = object : LinkedHashMap<String, Entry<V>>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Entry<V>>): Boolean =
            size > maxEntries
    }

    @Synchronized
    fun get(key: String): V? {
        val entry = map[key] ?: return null
        if (entry.expiresAt <= System.currentTimeMillis()) {
            map.remove(key)
            return null
        }
        return entry.value
    }

    @Synchronized
    fun put(key: String, value: V, ttlMs: Long) {
        if (ttlMs <= 0) return
        map[key] = Entry(value, System.currentTimeMillis() + ttlMs)
    }
}

/** 取原始字段值：JSON 数字整型不带小数点，「null」字符串按空处理。 */
internal fun jsonText(raw: JSONObject, key: String): String {
    if (!raw.has(key)) return ""
    val value = raw.opt(key) ?: return ""
    if (value == JSONObject.NULL) return ""
    if (value is Number) {
        val double = value.toDouble()
        return if (!double.isInfinite() && double == Math.floor(double)) double.toLong().toString() else value.toString()
    }
    return value.toString()
}

/** 取第一个非空字段并清洗文本，对应前端 `raw.a != null ? raw.a : raw.b`。 */
internal fun jsonField(raw: JSONObject, maxLength: Int, vararg keys: String): String {
    for (key in keys) {
        val text = jsonText(raw, key)
        if (text.isBlank()) continue
        return Texts.cleanText(text, maxLength)
    }
    return ""
}

/** 片源 Origin：采集站常校验 Referer，缺了会直接 403。 */
internal fun sourceOrigin(raw: String): String = try {
    val url = URL(raw)
    val port = if (url.port > 0 && url.port != url.defaultPort) ":${url.port}" else ""
    "${url.protocol}://${url.host}$port/"
} catch (error: Exception) {
    ""
}

/** 在片源接口地址上追加查询参数，保留原有的 path 与查询串。 */
internal fun buildCmsUrl(base: String, params: Map<String, String>): String? {
    val url = base.trim().toHttpUrlOrNull() ?: return null
    val builder = url.newBuilder()
    params.forEach { (key, value) -> if (value.isNotEmpty()) builder.setQueryParameter(key, value) }
    return builder.build().toString()
}
