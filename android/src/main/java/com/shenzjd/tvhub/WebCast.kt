package com.shenzjd.tvhub

import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * 详情页窗口播放器的 DLNA 投屏（手机/平板壳）。
 *
 * v1.2.8 起设备选择面板画在网页的播放窗口内部（竖屏/横屏舞台里都跟着窗口走，不再弹竖屏样式的系统弹窗），
 * 壳这边只负责干活：
 *  - [search]：用 [DlnaCaster] 搜索同一 Wi-Fi 下的电视/盒子，回传
 *    {type:'cast', event:'devices', devices:[{name, controlUrl}], casting}；
 *  - [play]：把当前播放地址推给选中的设备，成功回传 {event:'connected', device}；
 *  - [stop]：停掉当前投屏并回传 {event:'disconnected'}；
 *  - 失败回传 {event:'error', message}。
 */
class WebCast(private val activity: MainActivity) {

    private val main = Handler(Looper.getMainLooper())
    private val executor = Executors.newCachedThreadPool()

    @Volatile
    private var casting: DlnaDevice? = null

    @Volatile
    private var devices: List<DlnaDevice> = emptyList()

    @Volatile
    private var discovering = false

    @Volatile
    private var destroyed = false

    /** 网页点「投屏」或「重新搜索」：搜索同一 Wi-Fi 下的电视/盒子，搜完回传设备列表。 */
    fun search() {
        emit(JSONObject().apply {
            put("type", "cast")
            put("event", "searching")
            put("casting", casting?.name ?: "")
        })
        // 上一轮搜索还没结束时不再重复广播包，等它结束统一回传设备列表
        if (discovering) return
        discovering = true
        executor.execute {
            val found = try {
                DlnaCaster.discover(activity, 2800L)
            } catch (_: Exception) {
                emptyList()
            }
            devices = found
            discovering = false
            main.post { if (!destroyed) emitDevices() }
        }
    }

    /** 网页选中了设备：payload: {controlUrl, url, title, startTime}。 */
    fun play(payload: JSONObject) {
        val url = payload.optString("url").trim()
        if (!url.startsWith("http://", true) && !url.startsWith("https://", true)) {
            emitError("播放地址无效，没法投屏")
            return
        }
        val control = payload.optString("controlUrl").trim()
        val device = devices.firstOrNull { it.controlUrl == control }
        if (device == null) {
            emitError("没有找到这台设备，请点「重新搜索」")
            return
        }
        val title = payload.optString("title").trim()
        val startMs = (payload.optDouble("startTime", 0.0) * 1000.0).toLong().coerceAtLeast(0L)
        val previous = casting
        executor.execute {
            try {
                if (previous != null && previous.controlUrl != device.controlUrl) {
                    runCatching { DlnaCaster.stop(previous) }
                }
                DlnaCaster.playMedia(device, url, title, startMs)
                casting = device
                val event = JSONObject().apply {
                    put("type", "cast")
                    put("event", "connected")
                    put("casting", true)
                    put("device", device.name)
                }
                main.post { if (!destroyed) emit(event) }
            } catch (error: Exception) {
                // 之前那台已经被停掉了就没在投了，状态清干净
                if (previous != null && previous.controlUrl != device.controlUrl) casting = null
                emitError("投屏失败：${errorText(error)}")
            }
        }
    }

    /** 断开当前投屏。 */
    fun stop() {
        val device = casting
        if (device == null) {
            emitDisconnected()
            return
        }
        casting = null
        executor.execute {
            runCatching { DlnaCaster.stop(device) }
            main.post { if (!destroyed) emitDisconnected() }
        }
    }

    /** Activity 销毁时调用：只停掉自己的线程，不打断电视上正在播的内容。 */
    fun destroy() {
        destroyed = true
        executor.shutdownNow()
    }

    private fun emitDevices() {
        val list = JSONArray()
        devices.forEach { device ->
            list.put(JSONObject().apply {
                put("name", device.name)
                put("controlUrl", device.controlUrl)
            })
        }
        emit(JSONObject().apply {
            put("type", "cast")
            put("event", "devices")
            put("devices", list)
            put("casting", casting?.name ?: "")
        })
    }

    private fun emitDisconnected() {
        emit(JSONObject().apply {
            put("type", "cast")
            put("event", "disconnected")
            put("casting", false)
            put("device", "")
        })
    }

    private fun emitError(message: String) {
        emit(JSONObject().apply {
            put("type", "cast")
            put("event", "error")
            put("message", message)
        })
    }

    private fun emit(event: JSONObject) {
        if (destroyed) return
        ShellBridge.current?.emit(event)
    }

    private fun errorText(error: Exception): String {
        val raw = error.message?.trim().orEmpty()
        return when {
            raw.isEmpty() -> "连接失败"
            raw.length > 60 -> raw.take(60) + "…"
            else -> raw
        }
    }
}