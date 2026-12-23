// 播放器增强：长按 2 倍速、投屏、播放中显示网速与时钟、播放器内选集面板。
// 只在详情页对 #mediaVideo 生效；电视壳（原生 ExoPlayer）不走这里。
import { state } from './store.js'
import { esc, escAttr, episodeNumber } from './text.js'

export { HOLD_RATE, bindPlayerExtras, releasePlayerExtras, noteHlsFragment, renderPanelEpisodes }

// 长按多久生效：再短就变成误触，再长用户会以为没反应
const HOLD_RATE = 2
const HOLD_DELAY = 300
// 竖屏时这些按钮会压住画面，只有横屏（或宽屏）才显示
const LANDSCAPE_QUERY = '(orientation: landscape), (min-aspect-ratio: 4/3)'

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
  const kb = bytes / 1024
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
  const seconds = start && end ? (end - start) / 1000 : 0
  if (!bytes || seconds <= 0) return
  const rate = (bytes * 8) / seconds
  // 平滑一下：单个分片抖动大，直接显示会一直跳
  state.player.bitrate = state.player.bitrate ? state.player.bitrate * 0.6 + rate * 0.4 : rate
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
  return typeof video.webkitShowPlaybackTargetPicker === 'function'
}

function startCast(video) {
  if (!video) return
  try {
    if (video.remote && typeof video.remote.prompt === 'function') {
      video.remote.prompt().catch(error => {
        if (error && error.name === 'NotAllowedError') return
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
  message.textContent = `这个浏览器没有网页投屏接口${detail ? '（' + detail + '）' : ''}，可长按系统投屏或直接用电视版 App 播放`
}

function renderPanelEpisodes() {
  const grid = document.getElementById('epPanelGrid')
  const title = document.getElementById('epPanelTitle')
  const line = state.lines[state.lineIndex]
  if (!grid || !line) return
  if (title) title.textContent = `${line.lineName || '当前线路'} · 共 ${line.episodes.length} 集`
  const indices = line.episodes.map((_, index) => index)
  if (state.episodeOrder === 'desc') indices.reverse()
  grid.innerHTML = indices.map(index => {
    const episode = line.episodes[index]
    const number = episodeNumber(episode.name)
    const label = number != null ? String(number).padStart(2, '0') : esc(episode.name)
    const active = index === state.episodeIndex
    return `<button type="button" class="ep-btn${active ? ' active' : ''}" data-panel-ep="${index}" title="${escAttr(episode.name)}">${label}</button>`
  }).join('')
  const active = grid.querySelector('.ep-btn.active')
  if (active) {
    const box = grid.getBoundingClientRect()
    const rect = active.getBoundingClientRect()
    if (rect.top < box.top || rect.bottom > box.bottom) active.scrollIntoView({ block: 'nearest' })
  }
}

// playEpisodeAt：由 detail.js 传进来，面板点集后用同一个播放入口，保持换源、试播、记忆一致
function bindPlayerExtras({ playEpisodeAt } = {}) {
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
    if (!state.player.bitrate) state.player.bitrate = grew * 900 * 8
  }

  const syncHud = () => {
    if (!hud) return
    const playing = !video.hidden && !video.paused
    hud.hidden = !(playing || (video.hidden === false && video.readyState >= 2))
    if (hud.hidden) return
    if (hudNet) hudNet.textContent = formatSpeed(state.player.bitrate ? state.player.bitrate / 8 : 0)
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
    }
  }

  // ---- 播放器内选集 ----
  const epBtn = document.getElementById('playerEpBtn')
  const epPanel = document.getElementById('playerEpPanel')
  const epGrid = document.getElementById('epPanelGrid')
  const epClose = document.getElementById('epPanelClose')
  const dock = document.getElementById('playerFloatDock')

  const closePanel = () => {
    if (epPanel) epPanel.hidden = true
    if (epBtn) epBtn.setAttribute('aria-expanded', 'false')
  }
  const togglePanel = () => {
    if (!epPanel) return
    const open = epPanel.hidden
    if (open) renderPanelEpisodes()
    epPanel.hidden = !open
    if (epBtn) epBtn.setAttribute('aria-expanded', String(open))
  }

  // ---- 悬浮按钮只在横屏（宽屏）出现，竖屏让出画面 ----
  const mq = window.matchMedia ? window.matchMedia(LANDSCAPE_QUERY) : null
  const applyOrientation = () => {
    const wide = mq ? mq.matches : window.innerWidth > window.innerHeight
    if (dock) dock.hidden = !wide
    if (!wide) closePanel()
  }
  applyOrientation()
  if (mq) {
    if (mq.addEventListener) {
      mq.addEventListener('change', applyOrientation)
      cleanup.push(() => mq.removeEventListener('change', applyOrientation))
    } else if (mq.addListener) {
      mq.addListener(applyOrientation)
      cleanup.push(() => mq.removeListener(applyOrientation))
    }
  }
  cleanup.push(() => window.removeEventListener('orientationchange', applyOrientation))
  on(window, 'orientationchange', applyOrientation)

  if (epBtn) {
    on(epBtn, 'click', togglePanel)
    epBtn.hidden = false
  }
  if (epClose) on(epClose, 'click', closePanel)
  if (epGrid) {
    on(epGrid, 'click', event => {
      const button = event.target.closest('[data-panel-ep]')
      if (!button) return
      const index = Number(button.dataset.panelEp)
      if (!Number.isFinite(index)) return
      closePanel()
      if (typeof playEpisodeAt === 'function') playEpisodeAt(state.lineIndex, index)
    })
  }
  // 点面板外面就收起，省得挡住画面
  on(document, 'pointerdown', event => {
    if (!epPanel || epPanel.hidden) return
    if (epPanel.contains(event.target) || (epBtn && epBtn.contains(event.target))) return
    closePanel()
  })
  // 换集后刷新面板里的高亮
  state.player.closeEpisodePanel = closePanel

  // ---- 静默玩法：不碰屏幕时按钮和 HUD 一起淡出，一碰屏幕只露 3 秒 ----
  const wake = () => {
    if (!shell) return
    shell.classList.remove('is-idle')
    clearTimeout(dockRevealTimer)
    // 面板开着或者暂停时不自动隐藏，免得用户找不到按钮
    dockRevealTimer = setTimeout(() => {
      if (!epPanel || epPanel.hidden) {
        if (!video.paused) shell.classList.add('is-idle')
      }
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
