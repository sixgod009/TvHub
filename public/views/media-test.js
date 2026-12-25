// 浏览器内真实试播：hls.js 拉清单和首个分片，能过才算这条线路可用。
// 服务端 /api/probe 只看 HTTP 状态，测不出分片失效、跨域和清单内容问题。
import { state } from '../lib/store.js'
import { mediaKind, proxyManifestUrl, hlsErrorText } from '../lib/media.js'
import { loadHls } from '../lib/hls.js'
import { getJSON } from '../lib/api.js'
import { shell } from '../lib/shell.js'

export { stopMediaTests, registerMediaTest, probeMedia, clearMediaTests }

const activeMediaTests = new Set()

// 试播只负责排个大概：慢和「探测失败」要分开，超时不能当成不能播
// 用户要的是「别干等」：正常线路首片 1~2 秒就回来了，慢线路多给的时间拿来等它不如直接切别的线路。
// 空闲 6 秒、总预算 10 秒，慢的直接标「未确认」，用户想点还能点开。
const PROBE_IDLE_MS = 6000
const PROBE_BUDGET_MS = 10000

function softError(message) {
  const error = new Error(message)
  error.soft = true
  return error
}

function stopMediaTests() {
  state.testToken += 1
  state.testing.clear()
  for (const stop of Array.from(activeMediaTests)) {
    try { stop() } catch {}
  }
  activeMediaTests.clear()
}

function registerMediaTest(stop) {
  activeMediaTests.add(stop)
  return () => activeMediaTests.delete(stop)
}

// 播放器关掉回到网页时收尾：电视壳开原生播放器会挂起 WebView，
// 挂起期间还在跑的探测可能永远不回调，testing 里留下僵尸 URL，
// 遮罩就一直显示「正在试播线路」，用户再也点不到播放。
// 已经测出来的结果保留，只结束进行中的这一批。
function clearMediaTests() {
  stopMediaTests()
  state.lineTesting = false
}

// options.manifestOnly：只确认到「子清单拿到」就算通过，不等首个分片。
// 电视直通起播前的判断用它：分片动辄几 MB，等它到位比用户愿意等的时间还长。
async function probeMedia(url, token, sourceId, options = {}) {
  // 原生播放不受 WebView 的 CORS/解码限制，不能用网页试播失败否定原生线路。
  // 这里只做小流量 HTTP 可达性探测，真正能否解码以 ExoPlayer 的 ready/error 为准。
  // 手机/平板壳不走这里：详情页视频窗口用的是网页播放器，照浏览器那套真实试播来测。
  if (shell.tvNative) {
    const params = new URLSearchParams({ u: url })
    if (sourceId) params.set('r', sourceId)
    const data = await getJSON('/api/probe?' + params)
    if (token !== state.testToken) throw new Error('已取消')
    if (!data.reachable) throw softError(data.error || '线路暂未响应')
    return { ms: Number(data.ms) || 1, height: 0, probeOnly: true }
  }
  if (mediaKind(url) === 'mp4') return testNativeVideo(url, token)
  const Hls = await loadHls().catch(() => null)
  if (token !== state.testToken) throw new Error('已取消')
  if (Hls && Hls.isSupported()) return testHlsPlayback(Hls, url, token, sourceId, options)
  // 原生 HLS（Safari）：清单代理失败时同样回退直连一次
  return testNativeVideo(proxyManifestUrl(url, sourceId), token, url)
}

function makeTestVideo() {
  const video = document.createElement('video')
  video.muted = true
  video.setAttribute('muted', '')
  video.setAttribute('playsinline', '')
  video.preload = 'metadata'
  video.setAttribute('aria-hidden', 'true')
  video.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none'
  document.body.appendChild(video)
  return video
}

function testHlsPlayback(Hls, url, token, sourceId, options = {}) {
  return new Promise((resolve, reject) => {
    const video = makeTestVideo()
    const started = performance.now()
    const proxyUrl = proxyManifestUrl(url, sourceId)
    let usingProxy = proxyUrl !== url
    let retriedDirect = false

    // 和正式播放保持同一套超时与重试：试播比播放更严，正常线路会被误判成失败
    const hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      manifestLoadingTimeOut: 5000,
      manifestLoadingMaxRetry: 0,
      levelLoadingTimeOut: 5000,
      levelLoadingMaxRetry: 1,
      fragLoadingTimeOut: 6000,
      fragLoadingMaxRetry: 1,
      maxBufferLength: 4,
      maxMaxBufferLength: 8
    })
    let settled = false
    let timer = null
    const finish = (error, data) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { hls.destroy() } catch {}
      try { video.removeAttribute('src'); video.load() } catch {}
      video.remove()
      unregister()
      if (error) reject(error)
      else resolve(data)
    }
    const unregister = registerMediaTest(() => finish(new Error('已取消')))
    // 每次有进展就重新计时，慢但能播的线路不该被判死；总时长仍有上限，别堵住后面的线路
    const arm = () => {
      clearTimeout(timer)
      const left = PROBE_BUDGET_MS - (performance.now() - started)
      timer = setTimeout(() => finish(softError('试播超时')), Math.max(1500, Math.min(PROBE_IDLE_MS, left)))
    }
    arm()
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data || !data.fatal) return
      const details = String(data.details || '')
      // 清单代理遇到不兼容写法时和正式播放一样回退直连一次
      if (usingProxy && !retriedDirect && /^(?:manifest|level)(?:Load|Parsing)/i.test(details)) {
        retriedDirect = true
        usingProxy = false
        hls.loadSource(url)
        arm()
        return
      }
      const text = hlsErrorText(details)
      finish(/timeout/i.test(details) ? softError(text) : new Error(text))
    })
    hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
      arm()
      if (!options.manifestOnly || settled) return
      const level = data && hls.levels[data.level]
      finish(null, { ms: performance.now() - started, height: (level && level.height) || 0 })
    })
    hls.on(Hls.Events.FRAG_LOADED, () => {
      const height = video.videoHeight ||
        (hls.levels && hls.levels[0] && hls.levels[0].height) || 0
      finish(null, { ms: performance.now() - started, height })
    })
    hls.once(Hls.Events.MANIFEST_PARSED, () => {
      if (settled) return
      arm()
      video.play().catch(() => {})
    })
    hls.loadSource(proxyUrl)
    hls.attachMedia(video)
  })
}

function testNativeVideo(src, token, fallbackSrc) {
  return new Promise((resolve, reject) => {
    const video = makeTestVideo()
    const started = performance.now()
    let settled = false
    let retried = !fallbackSrc || fallbackSrc === src
    const timer = setTimeout(() => finish(softError('试播超时')), PROBE_BUDGET_MS)
    const finish = (error, data) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { video.removeAttribute('src'); video.load() } catch {}
      video.remove()
      unregister()
      if (error) reject(error)
      else resolve(data)
    }
    const unregister = registerMediaTest(() => finish(new Error('已取消')))
    video.addEventListener('loadedmetadata', () => {
      finish(null, { ms: performance.now() - started, height: video.videoHeight || 0 })
    }, { once: true })
    video.addEventListener('error', () => {
      if (settled) return
      // 清单代理失败不代表直连不行，和网页播放器一样回退一次
      if (!retried) {
        retried = true
        video.src = fallbackSrc
        video.load()
        video.play().catch(() => {})
        return
      }
      finish(new Error('无法加载'))
    })
    video.src = src
    video.load()
    video.play().catch(() => {})
  })
}
