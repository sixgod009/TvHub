// 播放器增强：长按 2 倍速、投屏、播放中显示网速与时钟、播放器内选集面板。
// 只在详情页对 #mediaVideo 生效；电视壳（原生 ExoPlayer）不走这里。
import { state } from './store.js'

export { HOLD_RATE, bindPlayerExtras, releasePlayerExtras, noteHlsFragment }

// 长按多久生效：再短就变成误触，再长用户会以为没反应
const HOLD_RATE = 2
const HOLD_DELAY = 300
let holdTimer = null
let holdActive = false
let holdRestore = 1
// 「画面会自己亮起来」的计时器：只在用户碰屏幕/动鼠标时露一次，3 秒后自己藏
let dockRevealTimer = null
// 每个详情页一份，重新进入时整体替换，避免旧监听器挂在已销毁的节点上
let session = null

function setHoldSpeed(video, rate) {
  if (!video) return
  try {
    video.playbackRate = rate
  } catch {
    return
  }
  const tag = document.getElementById('playerSpeedTag')
  if (!tag) return
  tag.hidden = false
  tag.textContent = `${rate}× 倍速中`
}

function flashRate(video, text) {
  const tag = document.getElementById('playerSpeedTag')
  if (!tag) return
  tag.hidden = false
  tag.textContent = text
  clearTimeout(flashRate.timer)
  flashRate.timer = setTimeout(() => {
    tag.hidden = true
  }, 700)
}

function formatSpeed(bytes) {
  if (!bytes || bytes < 0) return '0 KB/s'
  const MAX_BYTES_PER_SEC = 125 * 1024 * 1024
  const clamped = Math.min(bytes, MAX_BYTES_PER_SEC)
  const kb = clamped / 1024
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB/s`
  return `${(kb / 1024).toFixed(2)} MB/s`
}

function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = value => String(value).padStart(2, '0')
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

function formatWallClock() {
  const now = new Date()
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

// hls.js 每下完一个分片就把实测码率交过来，比用 buffered 长度估算准得多
function noteHlsFragment(data) {
  const stats = data && data.frag && data.frag.stats
  if (!stats) return
  const bytes = stats.loaded || stats.total || 0
  const start = stats.loading && stats.loading.first
  const end = stats.loading && stats.loading.end
  const seconds = start && end && end > start ? (end - start) / 1000 : 0
  if (!bytes || seconds < 0.05) return
  const rate = (bytes * 8) / seconds
  if (!Number.isFinite(rate) || rate <= 0 || rate > 5e8) return
  state.player.bitrate = state.player.bitrate ? state.player.bitrate * 0.85 + rate * 0.15 : rate
}

function releasePlayerExtras() {
  if (!session) return
  const { shell, cleanup } = session
  session = null
  clearTimeout(holdTimer)
  clearTimeout(dockRevealTimer)
  holdTimer = null
  dockRevealTimer = null
  holdActive = false
  if (shell) {
    shell.removeEventListener('pointerdown', onHoldStart)
    shell.removeEventListener('pointerup', onHoldEnd)
    shell.removeEventListener('pointercancel', onHoldEnd)
    shell.removeEventListener('pointerleave', onHoldEnd)
  }
  cleanup.forEach(fn => {
    try { fn() } catch {}
  })
}

function onHoldStart(event) {
  if (!session || !session.video) return
  if (event.pointerType === 'mouse' && event.button !== 0) return
  // 点在原生控件或按钮上不算长按画面
  if (event.target && event.target.closest && event.target.closest('button, a, input, .player-ep-panel, #skipPanel')) return
  const video = session.video
  if (video.hidden || video.paused) return
  clearTimeout(holdTimer)
  holdTimer = setTimeout(() => {
    holdActive = true
    holdRestore = video.playbackRate || 1
    setHoldSpeed(video, HOLD_RATE)
    if (navigator.vibrate) {
      try { navigator.vibrate(15) } catch {}
    }
  }, HOLD_DELAY)
}

function onHoldEnd() {
  clearTimeout(holdTimer)
  holdTimer = null
  if (!holdActive) return
  holdActive = false
  const video = session && session.video
  if (video) {
    try {
      video.playbackRate = holdRestore || 1
    } catch {}
    flashRate(video, `恢复 ${holdRestore || 1}×`)
  }
}

function supportsCast(video) {
  if (!video) return false
  if (video.remote && typeof video.remote.prompt === 'function') return true
  if (typeof video.webkitShowPlaybackTargetPicker === 'function') return true
  // 没有网页投屏接口时也显示按钮，点了给出系统投屏/直链复制引导
  return true
}

function startCast(video) {
  if (!video) return
  try {
    if (video.remote && typeof video.remote.prompt === 'function') {
      video.remote.prompt().catch(error => {
        if (error && error.name === 'NotAllowedError') return
        // 部分手机 Chromium 的 remote.prompt 会抛 NotFound/NotSupported，此时退回引导
        if (error && /NotFound|NotSupported|InvalidState/i.test(error.name || '')) {
          castHint(error.name)
          return
        }
        castHint(error && error.message)
      })
      return
    }
    if (typeof video.webkitShowPlaybackTargetPicker === 'function') {
      video.webkitShowPlaybackTargetPicker()
      return
    }
    castHint()
  } catch (error) {
    castHint(error && error.message)
  }
}

function castHint(detail) {
  const message = document.getElementById('playerMessage')
  if (!message) return
  const video = document.getElementById('mediaVideo')
  const current = video && Number.isFinite(video.currentTime) ? Math.floor(video.currentTime) : 0
  const mm = String(Math.floor(current / 60)).padStart(2, '0')
  const ss = String(current % 60).padStart(2, '0')
  const src = video && video.currentSrc ? `\n当前地址（${mm}:${ss}）：\n${video.currentSrc}` : ''
  message.textContent = `这个浏览器没有网页投屏接口${detail ? '（' + detail + '）' : ''}，可用系统投屏（Android 系统投屏 / 小米妙享 / 华为智屏）或把当前视频地址复制到电视上的播放器${src}`
}

// 播放器内选集面板已删掉，选集统一走详情页原有的「选集」抽屉
function bindPlayerExtras() {
  releasePlayerExtras()
  const shell = document.getElementById('playerShell')
  const video = document.getElementById('mediaVideo')
  if (!shell || !video) return

  const cleanup = []
  const on = (target, type, handler, options) => {
    if (!target) return
    target.addEventListener(type, handler, options)
    cleanup.push(() => target.removeEventListener(type, handler, options))
  }

  session = { shell, video, cleanup }

  // ---- 长按 2 倍速 ----
  on(shell, 'pointerdown', onHoldStart)
  on(shell, 'pointerup', onHoldEnd)
  on(shell, 'pointercancel', onHoldEnd)
  on(shell, 'pointerleave', onHoldEnd)
  // 拖动进度条或跑出页面时也要收手，不然倍速会一直卡在 2×
  on(document, 'visibilitychange', () => { if (document.hidden) onHoldEnd() })
  on(window, 'blur', onHoldEnd)

  // ---- 网速 / 时间 / 时钟 HUD ----
  const hud = document.getElementById('playerHud')
  const hudClock = document.getElementById('hudClock')
  const hudNet = document.getElementById('hudNet')
  const hudTime = document.getElementById('hudTime')

  const syncClock = () => {
    if (hudClock) hudClock.textContent = formatWallClock()
  }
  syncClock()
  const clockTimer = setInterval(syncClock, 20000)
  cleanup.push(() => clearInterval(clockTimer))

  let lastBufferedEnd = 0
  let lastSampleAt = 0
  const sampleByBuffer = () => {
    const buffered = video.buffered
    if (!buffered || !buffered.length) return
    const end = buffered.end(buffered.length - 1)
    const now = performance.now()
    if (!lastSampleAt) {
      lastSampleAt = now
      lastBufferedEnd = end
      return
    }
    const dt = (now - lastSampleAt) / 1000
    if (dt < 0.5) return
    const grew = end - lastBufferedEnd
    lastSampleAt = now
    lastBufferedEnd = Math.max(end, lastBufferedEnd)
    if (grew <= 0 || grew > 30) return
    // 缓冲进得多不代表码率高，用增长时长反推不成比例，只在 hls 没给码率时兜底估一个下限
    if (!state.player.bitrate) state.player.bitrate = Math.min(grew * 300000, 5e7)
  }

  const syncHud = () => {
    if (!hud) return
    const playing = !video.hidden && !video.paused
    hud.hidden = !(playing || (video.hidden === false && video.readyState >= 2))
    if (hud.hidden) return
    const hls = state.player.hls
    let bps = state.player.bitrate
    if (hls && Number.isFinite(hls.bandwidthEstimate) && hls.bandwidthEstimate > 0 && hls.bandwidthEstimate < 5e8) {
      // hls.js 内部 EWMA 平滑，比单分片实测稳；直接用，不和可能虚高的分片值混算
      bps = hls.bandwidthEstimate
      state.player.bitrate = bps
    }
    if (hudNet) hudNet.textContent = formatSpeed(bps ? bps / 8 : 0)
    if (hudTime) {
      const total = Number.isFinite(video.duration) ? video.duration : 0
      hudTime.textContent = `${formatClock(video.currentTime)} / ${total ? formatClock(total) : '直播'}`
    }
  }

  on(video, 'timeupdate', syncHud)
  on(video, 'progress', () => {
    sampleByBuffer()
    syncHud()
  })
  on(video, 'playing', () => {
    lastSampleAt = 0
    syncHud()
  })
  on(video, 'waiting', () => {
    if (hud) hud.hidden = false
    if (hudNet) hudNet.textContent = '缓冲中…'
  })
  on(video, 'pause', syncHud)
  on(video, 'emptied', () => {
    state.player.bitrate = 0
    if (hud) hud.hidden = true
  })

  // ---- 投屏 ----
  const castBtn = document.getElementById('playerCast')
  if (castBtn) {
    castBtn.hidden = !supportsCast(video)
    on(castBtn, 'click', () => startCast(video))
    if (video.remote && video.remote.addEventListener) {
      const onConnect = () => {
        const message = document.getElementById('playerMessage')
        if (message) message.textContent = '已连接投屏设备'
      }
      const onDisconnect = () => {
        const message = document.getElementById('playerMessage')
        if (message) message.textContent = '投屏已断开，回到本机播放'
      }
      video.remote.addEventListener('connect', onConnect)
      video.remote.addEventListener('disconnect', onDisconnect)
      cleanup.push(() => {
        video.remote.removeEventListener('connect', onConnect)
        video.remote.removeEventListener('disconnect', onDisconnect)
      })
      // 设备搜索是异步的，状态变化时仅反映“设备是否可用”的变化，
      // 不再因此隐藏按钮（手机浏览器没有投屏接口时仍保留引导入口）
      const onChange = () => {
        if (!session || session.video !== video || !castBtn.isConnected) return
        if (video.remote && video.remote.state === 'connected') {
          const message = document.getElementById('playerMessage')
          if (message) message.textContent = '已连接投屏设备'
        }
      }
      video.remote.addEventListener('change', onChange)
      cleanup.push(() => video.remote.removeEventListener('change', onChange))
    }
  }

  // ---- 静默玩法：不碰屏幕时 HUD 淡出，一碰屏幕只露 3 秒 ----
  // 按钮已经挪到播放器下方，不受影响；但鼠标移出播放器时外力改的 opacity 会残留，这里一并清
  // 横屏全屏看片时手机没鼠标可动，一淡出就再也点不回来，所以宽屏下 HUD 常亮
  let hudPinned = false
  const wideQuery = window.matchMedia ? window.matchMedia('(orientation: landscape), (min-aspect-ratio: 4/3)') : null
  const syncPinned = () => {
    hudPinned = wideQuery ? wideQuery.matches : window.innerWidth > window.innerHeight
    if (hudPinned && shell) shell.classList.remove('is-idle')
  }
  syncPinned()
  if (wideQuery) {
    if (wideQuery.addEventListener) {
      wideQuery.addEventListener('change', syncPinned)
      cleanup.push(() => wideQuery.removeEventListener('change', syncPinned))
    } else if (wideQuery.addListener) {
      wideQuery.addListener(syncPinned)
      cleanup.push(() => wideQuery.removeListener(syncPinned))
    }
  }
  on(window, 'resize', syncPinned)
  on(window, 'orientationchange', syncPinned)
  on(document, 'fullscreenchange', syncPinned)

  const wake = () => {
    if (!shell) return
    shell.classList.remove('is-idle')
    clearTimeout(dockRevealTimer)
    if (hudPinned) return
    // 暂停时不自动隐藏，免得用户找不到控件
    dockRevealTimer = setTimeout(() => {
      if (!video.paused) shell.classList.add('is-idle')
    }, 3000)
  }
  on(shell, 'pointermove', wake)
  on(shell, 'pointerdown', wake)
  on(shell, 'touchstart', wake, { passive: true })
  on(video, 'play', wake)
  on(video, 'pause', () => {
    clearTimeout(dockRevealTimer)
    if (shell) shell.classList.remove('is-idle')
  })
  wake()
}
