// 播放器增强：长按 2 倍速、投屏、播放中显示网速与时钟、播放器内选集面板。
// 只在详情页对 #mediaVideo 生效；电视壳（原生 ExoPlayer）不走这里。
import { state } from './store.js'
import { shell as bridge, onShellEvent } from './shell.js'
import { esc, escAttr } from './text.js'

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
// 壳里 DLNA 投屏面板的状态（面板画在播放窗口内部，横屏舞台里跟着一起转）
let castPanel = null
let castDevices = []
let castSearching = false
let castingName = ''
let castPending = ''
let castError = ''
// 横屏左右滑动快进快退
let swipeTrack = null
let seekHintTimer = 0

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
  clearTimeout(seekHintTimer)
  holdTimer = null
  dockRevealTimer = null
  seekHintTimer = 0
  holdActive = false
  swipeTrack = null
  if (castPanel) {
    try { castPanel.remove() } catch {}
  }
  castPanel = null
  castDevices = []
  castSearching = false
  castingName = ''
  castPending = ''
  castError = ''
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
  if (event.target && event.target.closest && event.target.closest('button, a, input, .player-ep-panel, #skipPanel, .landscape-extra, .cast-panel')) return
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

// 当前要投屏的地址：用线路里的原始播放地址（video.currentSrc 是 blob:，电视播不了）+ 片名 + 当前进度
function currentCastTarget(video) {
  const line = state.lines[state.lineIndex]
  const episode = line && line.episodes[state.episodeIndex]
  const url = episode && episode.url ? String(episode.url) : ''
  const title = [state.group && state.group.title, episode && episode.name].filter(Boolean).join(' ')
  const startTime = video && Number.isFinite(video.currentTime) ? Math.max(0, Math.floor(video.currentTime)) : 0
  return { url, title, startTime }
}

// 投屏设备面板画在播放窗口内部：竖屏时盖在视频窗口上，横屏舞台是把整个窗口转 90°，
// 面板跟着一起转，所以不会再弹出一个竖屏样式的系统弹窗。
function paintCastPanel() {
  if (!castPanel) return
  const status = castPanel.querySelector('#castStatus')
  const list = castPanel.querySelector('#castList')
  const disconnect = castPanel.querySelector('[data-cast="disconnect"]')
  if (!status || !list) return
  if (disconnect) {
    disconnect.hidden = !castingName
    disconnect.textContent = castingName ? `断开投屏（${castingName}）` : '断开投屏'
  }
  if (castError) {
    status.textContent = castError
  } else if (castPending) {
    status.textContent = `正在投屏到 ${castPending}…`
  } else if (castSearching) {
    status.textContent = '正在搜索同一 Wi-Fi 下的电视 / 盒子…'
  } else if (!castDevices.length) {
    status.textContent = '没有发现可投屏的设备：确认手机和电视 / 盒子在同一 Wi-Fi，电视已开启无线投屏 / DLNA 后点「重新搜索」'
  } else {
    status.textContent = `发现 ${castDevices.length} 台设备，点一下就能投屏${castingName ? `（当前投屏：${castingName}）` : ''}`
  }
  if (castSearching && !castDevices.length) {
    list.innerHTML = '<p class="cast-empty">搜索中…</p>'
    return
  }
  list.innerHTML = castDevices.map(device => `
    <button type="button" class="cast-device${castingName && device.name === castingName ? ' is-on' : ''}" data-cast-device="${escAttr(device.controlUrl || device.name || '')}">
      <span>${esc(device.name || 'DLNA 设备')}</span>
    </button>`).join('')
}

function closeCastPanel() {
  if (castPanel) {
    try { castPanel.remove() } catch {}
  }
  castPanel = null
  if (session && session.shell) session.shell.classList.remove('cast-open')
}

function openCastPanel() {
  if (!session || !session.shell) return
  const shell = session.shell
  if (castPanel) {
    // 面板已经开着：再点「投屏」等于重新搜一轮
    castError = ''
    castSearching = true
    paintCastPanel()
    bridge.castSearch()
    return
  }
  const box = document.createElement('div')
  box.className = 'cast-panel'
  box.id = 'castPanel'
  box.setAttribute('role', 'dialog')
  box.setAttribute('aria-label', '投屏到电视')
  box.innerHTML = `
    <div class="cast-card">
      <div class="cast-head">
        <strong>投屏到电视</strong>
        <button type="button" class="cast-close" data-cast-close aria-label="关闭">×</button>
      </div>
      <p class="cast-status" id="castStatus"></p>
      <div class="cast-list" id="castList"></div>
      <div class="cast-actions">
        <button type="button" class="btn btn-small btn-ghost" data-cast="refresh">重新搜索</button>
        <button type="button" class="btn btn-small btn-ghost" data-cast="disconnect" hidden>断开投屏</button>
      </div>
    </div>`
  box.addEventListener('click', event => {
    if (event.target === box) {
      closeCastPanel()
      return
    }
    if (event.target.closest('[data-cast-close]')) {
      closeCastPanel()
      return
    }
    const action = event.target.closest('[data-cast]')
    if (action) {
      if (action.dataset.cast === 'refresh') {
        castError = ''
        castSearching = true
        paintCastPanel()
        bridge.castSearch()
      } else if (action.dataset.cast === 'disconnect') {
        bridge.castStop()
      }
      return
    }
    const deviceBtn = event.target.closest('[data-cast-device]')
    if (!deviceBtn) return
    const device = castDevices.find(item => (item.controlUrl || item.name || '') === deviceBtn.dataset.castDevice)
    if (!device) return
    const target = currentCastTarget(session && session.video)
    if (!target.url) {
      castError = '还没有可投屏的播放地址'
      paintCastPanel()
      return
    }
    castError = ''
    castPending = device.name || '电视'
    paintCastPanel()
    bridge.castPlay({ controlUrl: device.controlUrl || '', url: target.url, title: target.title, startTime: target.startTime })
  })
  shell.appendChild(box)
  castPanel = box
  shell.classList.add('cast-open')
  castError = ''
  castPending = ''
  castSearching = true
  paintCastPanel()
  bridge.castSearch()
}

function startCast(video) {
  if (!video) return
  // App 壳（手机/平板）：打开窗口内的投屏面板，由壳用原生 DLNA 搜索同一 Wi-Fi 下的电视/盒子，
  // 点选设备后把当前线路的地址和进度推过去；不再用浏览器那套「没有网页投屏接口」的提示
  if (bridge.available && typeof bridge.castSearch === 'function') {
    const target = currentCastTarget(video)
    if (!target.url) {
      const message = document.getElementById('playerMessage')
      if (message) message.textContent = '还没有可投屏的播放地址'
      return
    }
    openCastPanel()
    return
  }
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

  // ---- 双击播放/暂停（触屏双击；桌面鼠标保留浏览器原生行为） ----
  let lastTapAt = 0
  let lastTapX = 0
  let lastTapY = 0
  const onDoubleTapStart = event => {
    if (!event || event.pointerType === 'mouse') return
    if (event.target && event.target.closest && event.target.closest('button, a, input, .player-ep-panel, #skipPanel, .landscape-extra, .cast-panel')) return
    const now = Date.now()
    if (now - lastTapAt <= 320 && Math.abs(event.clientX - lastTapX) <= 48 && Math.abs(event.clientY - lastTapY) <= 48) {
      lastTapAt = 0
      clearTimeout(holdTimer)
      holdTimer = null
      if (video.paused) {
        video.play().catch(() => {})
        flashRate(video, '继续播放')
      } else {
        video.pause()
        flashRate(video, '已暂停')
      }
      return
    }
    lastTapAt = now
    lastTapX = event.clientX
    lastTapY = event.clientY
  }
  on(shell, 'pointerdown', onDoubleTapStart)
  // 拖动进度条或跑出页面时也要收手，不然倍速会一直卡在 2×
  on(document, 'visibilitychange', () => { if (document.hidden) onHoldEnd() })
  on(window, 'blur', onHoldEnd)

  // ---- 横屏舞台：左右滑动快进 / 快退 ----
  // 横屏舞台是竖屏窗口原地转 90°：手指在横屏里「向右滑」= 竖屏坐标里 clientY 变大，
  // 所以横向位移用 clientY 算；往右滑快进、往左滑快退，松手才真正跳进度，拖动中先显示秒数和时间。
  const seekHint = document.getElementById('landscapeSeekHint')
  const showSeekHint = text => {
    if (!seekHint) return
    clearTimeout(seekHintTimer)
    seekHint.hidden = false
    seekHint.textContent = text
  }
  const hideSeekHint = delay => {
    if (!seekHint) return
    clearTimeout(seekHintTimer)
    if (!delay) {
      seekHint.hidden = true
      return
    }
    seekHintTimer = setTimeout(() => { seekHint.hidden = true }, delay)
  }
  on(shell, 'pointerdown', event => {
    swipeTrack = null
    if (!shell.classList.contains('is-landscape')) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (event.isPrimary === false) return
    // 点在按钮、进度条、底部控制条或投屏面板上不算滑动手势
    if (event.target && event.target.closest && event.target.closest('button, a, input, .landscape-extra, .cast-panel')) return
    if (video.hidden) return
    swipeTrack = { id: event.pointerId, x: event.clientX, y: event.clientY, mode: '', startTime: 0, target: 0, span: 0, duration: 0, width: 1 }
  })
  on(shell, 'pointermove', event => {
    const track = swipeTrack
    if (!track || event.pointerId !== track.id) return
    const dxScreen = event.clientX - track.x
    const dyScreen = event.clientY - track.y
    if (!track.mode) {
      if (Math.abs(dyScreen) < 14 && Math.abs(dxScreen) < 14) return
      // 横屏里的横向滑动在竖屏坐标里是纵向位移；偏竖向的滑动不算快进快退
      if (Math.abs(dyScreen) <= Math.abs(dxScreen)) {
        swipeTrack = null
        return
      }
      const total = Number.isFinite(video.duration) ? video.duration : 0
      track.mode = 'seek'
      track.duration = total
      track.startTime = Number.isFinite(video.currentTime) ? video.currentTime : 0
      track.target = track.startTime
      // 整屏宽度拖满大约快进/快退 100 秒上下（按片长收紧），长剧集也好控制
      track.span = total > 0 ? Math.min(120, Math.max(20, total * 0.25)) : 120
      track.width = Math.max(1, shell.offsetWidth || 1)
      // 开始拖进度就取消长按 2 倍速，免得滑到一半倍速被拉起来
      clearTimeout(holdTimer)
      holdTimer = null
      if (holdActive) onHoldEnd()
    }
    const delta = (dyScreen / track.width) * track.span
    let target = track.startTime + delta
    if (target < 0) target = 0
    if (track.duration > 0 && target > track.duration - 0.5) target = Math.max(0, track.duration - 0.5)
    track.target = target
    const step = Math.round(target - track.startTime)
    const clock = track.duration > 0
      ? `${formatClock(target)} / ${formatClock(track.duration)}`
      : formatClock(target)
    showSeekHint(`${step >= 0 ? '快进' : '快退'} ${Math.abs(step)} 秒 · ${clock}`)
  })
  const endSwipe = event => {
    const track = swipeTrack
    if (!track || (event && event.pointerId !== track.id)) return
    swipeTrack = null
    if (track.mode !== 'seek') return
    if (Math.abs(track.target - track.startTime) >= 1) {
      try { video.currentTime = track.target } catch {}
      hideSeekHint(800)
    } else {
      hideSeekHint(0)
    }
  }
  const cancelSwipe = event => {
    if (!swipeTrack || (event && event.pointerId !== swipeTrack.id)) return
    swipeTrack = null
    hideSeekHint(0)
  }
  // 绑在 window 上：手指滑出播放窗口再松手也能正常结算
  on(window, 'pointerup', endSwipe)
  on(window, 'pointercancel', cancelSwipe)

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

  // ---- 横屏舞台的播放条：横屏下 <video controls> 被关掉（免得原生控件压住底部按钮），
  // 换成这里的播放/暂停与进度条；竖屏时这组元素在 CSS 里是隐藏的 ----
  const landscapePlay = document.getElementById('landscapePlay')
  const landscapeSeek = document.getElementById('landscapeSeek')
  const landscapeTime = document.getElementById('landscapeTime')
  const landscapeDuration = document.getElementById('landscapeDuration')
  let landscapeSeeking = false

  const syncLandscapeControls = () => {
    if (landscapePlay) landscapePlay.textContent = video.paused ? '播放' : '暂停'
    const total = Number.isFinite(video.duration) ? video.duration : 0
    const current = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0
    if (landscapeTime) landscapeTime.textContent = formatClock(current)
    if (landscapeDuration) landscapeDuration.textContent = total ? formatClock(total) : '直播'
    if (landscapeSeek && !landscapeSeeking) {
      const max = total > 0 ? Math.floor(total) : 0
      landscapeSeek.max = String(max)
      landscapeSeek.value = max > 0 ? String(Math.min(Math.floor(current), max)) : '0'
    }
  }

  if (landscapePlay) {
    on(landscapePlay, 'click', () => {
      if (video.paused) video.play().catch(() => {})
      else video.pause()
    })
  }
  if (landscapeSeek) {
    on(landscapeSeek, 'input', () => {
      landscapeSeeking = true
      const target = Number(landscapeSeek.value) || 0
      if (landscapeTime) landscapeTime.textContent = formatClock(target)
      const total = Number.isFinite(video.duration) ? video.duration : 0
      if (total > 0) {
        try { video.currentTime = Math.min(target, Math.max(0, total - 0.5)) } catch {}
      }
    })
    const endLandscapeSeek = () => { landscapeSeeking = false }
    on(landscapeSeek, 'change', endLandscapeSeek)
    on(landscapeSeek, 'pointerup', endLandscapeSeek)
    on(landscapeSeek, 'pointercancel', endLandscapeSeek)
    on(landscapeSeek, 'touchend', endLandscapeSeek)
  }
  on(video, 'play', syncLandscapeControls)
  on(video, 'loadedmetadata', syncLandscapeControls)
  on(video, 'durationchange', syncLandscapeControls)
  on(video, 'emptied', () => {
    landscapeSeeking = false
    syncLandscapeControls()
  })

  const syncHud = () => {
    syncLandscapeControls()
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
  // 壳里原生 DLNA 投屏的事件回传：searching / devices / connected / disconnected / error
  const offCast = onShellEvent(event => {
    if (!event || event.type !== 'cast') return
    const message = document.getElementById('playerMessage')
    if (event.event === 'searching') {
      castSearching = true
      castError = ''
      if (event.casting) castingName = event.casting
      paintCastPanel()
      return
    }
    if (event.event === 'devices') {
      castSearching = false
      castDevices = Array.isArray(event.devices) ? event.devices.filter(device => device && device.name) : []
      castingName = event.casting || ''
      paintCastPanel()
      return
    }
    if (event.event === 'connected') {
      castingName = event.device || '电视'
      castPending = ''
      castSearching = false
      closeCastPanel()
      // 投上电视后先暂停本机画面，免得手机和电视同时出声
      if (!video.hidden && !video.paused) {
        try { video.pause() } catch {}
      }
      if (message) message.textContent = `正在投屏到 ${castingName}…`
      if (castBtn) {
        castBtn.classList.add('is-casting')
        castBtn.setAttribute('aria-label', `正在投屏到 ${castingName}`)
      }
      return
    }
    if (event.event === 'disconnected') {
      castingName = ''
      castPending = ''
      if (message) message.textContent = '已断开投屏'
      if (castBtn) {
        castBtn.classList.remove('is-casting')
        castBtn.setAttribute('aria-label', '投屏到电视')
      }
      paintCastPanel()
      return
    }
    if (event.event === 'error') {
      castPending = ''
      castSearching = false
      castError = event.message || '投屏失败'
      if (castPanel) paintCastPanel()
      else if (message) message.textContent = castError
    }
  })
  cleanup.push(offCast)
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
      if (video.paused) return
      // 横屏舞台里选集 / 片头片尾 / 投屏面板开着时别自动收起，不然整排按钮连面板一起淡出
      if (shell.classList.contains('is-landscape')) {
        const skipPanel = document.getElementById('skipPanel')
        if (shell.classList.contains('episodes-open') || shell.classList.contains('cast-open') || (skipPanel && !skipPanel.hidden)) return
      }
      shell.classList.add('is-idle')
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
