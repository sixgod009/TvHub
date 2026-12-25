package com.shenzjd.tvhub

import android.os.Build
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONObject

/**
 * 网页 <-> 壳的唯一通道，注入为 window.TvHubNative。
 * 网页按能力检测（存在 play 方法就走原生播放），不依赖壳版本号。
 */
class ShellBridge(private val activity: MainActivity, private val webView: WebView) {

    init {
        current = this
    }

    @JavascriptInterface
    fun getShellInfo(): String = JSONObject().apply {
        put("name", "TvHub")
        put("version", BuildConfig.VERSION_NAME)
        put("platform", "android")
        put("sdk", Build.VERSION.SDK_INT)
        // 网页内核的主版本号：电视 WebView 是哪个年代的 Chromium，排查兼容问题时第一件事就是看它
        put("chromium", activity.chromiumVersion())
        put("player", "exo")
        put("tv", activity.isTelevision)
    }.toString()

    /**
     * payload: {url, title, startTime, userAgent, lines, favorite}；解析失败直接忽略。
     * 播放器里的收藏、选集、换线通过 [emit] 回传网页（favorite / switch / closed 等事件）。
     */
    @JavascriptInterface
    @Suppress("DEPRECATION")
    fun play(payload: String) {
        val json = parse(payload) ?: return
        val scheme = android.net.Uri.parse(json.optString("url")).scheme
        if (scheme != "https" && scheme != "http") return
        activity.runOnUiThread {
            val open = PlayerActivity.current
            if (open != null) open.open(json)
            else activity.startActivityForResult(
                PlayerActivity.intentFor(activity, PlayPayloads.stash(json)),
                REQ_PLAYER
            )
        }
    }

    @JavascriptInterface
    fun stop() {
        activity.runOnUiThread { PlayerActivity.closeCurrent() }
    }

    /**
     * 详情页窗口里的「横屏播放」：网页把播放窗口原地转 90° 铺满整屏，壳这边锁竖屏方向 + 收起系统栏。
     * 只对手机/平板壳生效，电视壳（整屏原生播放）忽略。
     */
    @JavascriptInterface
    fun landscapeStage(on: Boolean) {
        activity.runOnUiThread { activity.setLandscapeStage(on) }
    }

    /**
     * 详情页窗口里的「投屏到电视」：设备面板画在网页的播放窗口内部，壳这边按网页指令干活。
     *  - castSearch()：DLNA 搜索同一 Wi-Fi 下的电视/盒子，回传 {type:'cast', event:'devices', devices, casting}；
     *  - castPlay(payload)：payload {controlUrl, url, title, startTime}，把当前播放地址推给选中的设备；
     *  - castStop()：断开当前投屏。
     */
    @JavascriptInterface
    fun castSearch() {
        activity.runOnUiThread { activity.webCastSearch() }
    }

    @JavascriptInterface
    fun castPlay(payload: String) {
        val json = parse(payload) ?: return
        activity.runOnUiThread { activity.webCastPlay(json) }
    }

    @JavascriptInterface
    fun castStop() {
        activity.runOnUiThread { activity.webCastStop() }
    }

    /**
     * 网页首屏画完后调一次。壳用它确认脚本真的跑起来了：
     * 老内核连页面脚本都解析不了时不会有这一声，壳超时后给出提示，而不是留一块空页面。
     */
    @JavascriptInterface
    fun booted() {
        activity.runOnUiThread { activity.onPageBooted() }
    }

    /**
     * 原生搜索输入框。payload: {initial}。
     * 输入框是异步的，结果通过 window.__tvhubInputResult(文本或 null) 回传。
     */
    @JavascriptInterface
    fun requestInput(payload: String) {
        val json = parse(payload)
        val initial = json?.optString("initial").orEmpty()
        activity.runOnUiThread {
            activity.showSearchInput(initial) { value ->
                val script = if (value == null) {
                    "window.__tvhubInputResult&&window.__tvhubInputResult(null)"
                } else {
                    "window.__tvhubInputResult&&window.__tvhubInputResult(${JSONObject.quote(value)})"
                }
                webView.post { webView.evaluateJavascript(script, null) }
            }
        }
    }

    /** 播放器事件回传：window.__tvhubShellEvent({type:'player', event:'time', ...}) */
    fun emit(event: JSONObject) {
        // 传 JSON 字符串，网页侧解析；避免壳与网页对事件结构各写一份
        val script = "window.__tvhubShellEvent&&window.__tvhubShellEvent(${JSONObject.quote(event.toString())})"
        webView.post { webView.evaluateJavascript(script, null) }
    }

    fun destroy() {
        if (current === this) current = null
    }

    private fun parse(text: String?): JSONObject? = try {
        if (text.isNullOrBlank()) null else JSONObject(text)
    } catch (error: Exception) {
        null
    }

    companion object {
        const val NAME = "TvHubNative"
        // 起播播放器带 requestCode，回来时主界面据此判断这次 onResume 是「从播放器返回」
        const val REQ_PLAYER = 7001

        @Volatile
        var current: ShellBridge? = null
            private set
    }
}
