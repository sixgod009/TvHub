// 电视壳桥接：Android 壳把原生对象注入为 window.TvHubNative，
// 原生 ExoPlayer 通过 window.__tvhubShellEvent 回传起播、进度、结束与退出。
// 网页只做能力检测（有没有 play 方法），没有壳时所有调用都是空操作。

export { shell, onShellEvent }

import { tvMode } from './tv.js'

const native = typeof window !== 'undefined' ? window.TvHubNative : null
const listeners = new Set()
const pending = []

function deliver(raw) {
  // 壳走 evaluateJavascript 注入，参数天然是 JSON 字符串；也兼容壳直接传对象
  let event = raw
  if (typeof raw === 'string') {
    try {
      event = JSON.parse(raw)
    } catch {
      return
    }
  }
  if (!event || typeof event !== 'object') return
  if (!listeners.size) {
    // 壳可能在模块初始化前就回事件（极快起播），先入队等播放器注册
    if (pending.length < 20) pending.push(event)
    return
  }
  for (const fn of listeners) {
    try {
      fn(event)
    } catch {}
  }
}

if (typeof window !== 'undefined') {
  window.__tvhubShellEvent = deliver
}

const shell = {
  get available() {
    return !!native && typeof native.play === 'function'
  },
  // 电视壳：电视盒子的 WebView 没有能用的网页 HLS 播放器，起播直接整屏交给原生 ExoPlayer。
  // 手机/平板壳不是这样：详情页视频窗口里用网页 <video> 播，「横屏播放」也是把这块窗口原地转 90°。
  get tvNative() {
    return this.available && tvMode
  },
  get info() {
    if (!native || typeof native.getShellInfo !== 'function') return null
    try {
      return JSON.parse(native.getShellInfo())
    } catch {
      return null
    }
  },
  play(options) {
    if (!this.available) return false
    try {
      native.play(JSON.stringify(options || {}))
      return true
    } catch {
      return false
    }
  },
  stop() {
    if (!native || typeof native.stop !== 'function') return
    try {
      native.stop()
    } catch {}
  },
  // 详情页窗口里的「横屏播放」：网页自己把播放窗口转 90° 铺满，壳只负责锁竖屏方向 + 收起系统栏
  landscapeStage(on) {
    if (!native || typeof native.landscapeStage !== 'function') return
    try {
      native.landscapeStage(!!on)
    } catch {}
  },
  // 详情页窗口里的「投屏到电视」：壳用 DLNA 搜索同一 Wi-Fi 下的电视/盒子，设备列表与投屏结果通过事件回传
  // （type:'cast', event:'searching' | 'devices' | 'connected' | 'disconnected' | 'error'）。设备面板画在网页里。
  castSearch() {
    if (!native || typeof native.castSearch !== 'function') return false
    try {
      native.castSearch()
      return true
    } catch {
      return false
    }
  },
  castPlay(options) {
    if (!native || typeof native.castPlay !== 'function') return false
    try {
      native.castPlay(JSON.stringify(options || {}))
      return true
    } catch {
      return false
    }
  },
  castStop() {
    if (!native || typeof native.castStop !== 'function') return
    try {
      native.castStop()
    } catch {}
  },
  // 页面启动完成后告诉壳一声。壳据此知道脚本真的跑起来了；
  // 老内核连页面脚本都解析不了时不会有这一声，壳超时后给出提示，而不是留一块空页面。
  booted() {
    if (!native || typeof native.booted !== 'function') return
    try {
      native.booted()
    } catch {}
  }
}

function onShellEvent(fn) {
  if (typeof fn !== 'function') return () => {}
  listeners.add(fn)
  while (pending.length) {
    const event = pending.shift()
    try {
      fn(event)
    } catch {}
  }
  return () => listeners.delete(fn)
}
