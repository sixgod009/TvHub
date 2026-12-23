// 播放器：起播、换源、选集、进度与片头片尾。
import { state, persistWatch, persistSkip, findWatch, watchTimeFor, rememberEpisodeTime } from '../lib/store.js'
import { showToast } from '../lib/ui.js'
import { esc, escAttr, episodeNumber, isRecord } from '../lib/text.js'
import { groupKey } from '../lib/group.js'
import { posterSrc } from '../lib/api.js'
import { mediaKind, proxyManifestUrl, lineTest, lineKey, markLineVerified, isInsecureLine, lineCaption, shortSourceName, qualityLabelOf, formatClock } from '../lib/media.js'
import { loadHls } from '../lib/hls.js'
import { shell, onShellEvent } from '../lib/shell.js'
import { isFavorite, toggleFavorite } from '../lib/favorites.js'
import { renderAltSources, updateOverlayLabel, playbackStarted, updatePlayerStage } from './line-panel.js'
import { clearMediaTests } from './media-test.js'
import { openTvStage, closeTvStage, dismissTvStageSoon } from './tv-stage.js'
import { noteHlsFragment } from '../lib/player-extras.js'
import { activeSourceGroupId } from '../lib/source-groups.js'

export {
  renderEpisodes,
  mappedEpisodeIndex,
  selectLine,
  playInitial,
  playEpisode,
  nextEpisode,
  prevEpisode,
  failover,
  onTimeUpdate,
  markProgressDone,
  flushProgress,
  stopPlayer,
  renderSkipPanel,
  setSkipPoint,
  setMessage,
  hideLoading,
  setDirectFailoverHandler
}

// 电视直点播放没有详情页可退：线路全部放不了时交给 detail.js，在同一块舞台上换其它片源或重试
let directFailoverHandler = null

function setDirectFailoverHandler(handler) {
  directFailoverHandler = typeof handler === 'function' ? handler : null
}

function renderEpisodes() {
  const grid = document.getElementById('episodeGrid')
  const meta = document.getElementById('epMeta')
  const line = state.lines[state.lineIndex]
  if (!grid || !line) return

  const indices = line.episodes.map((_, index) => index)
  if (state.episodeOrder === 'desc') indices.reverse()

  grid.innerHTML = indices.map(index => {
    const episode = line.episodes[index]
    const number = episodeNumber(episode.name)
    const short = number != null ? String(number).padStart(2, '0') : episode.name
    const active = index === state.episodeIndex
    return `<button type="button" class="ep-btn${active ? ' active' : ''}" data-ep="${index}"${active ? ' aria-current="true"' : ''} title="${escAttr(episode.name)}">${esc(short)}</button>`
  }).join('')

  grid.querySelectorAll('[data-ep]').forEach(button => {
    button.addEventListener('click', () => {
      state.linePicked = true
      playEpisode(state.lineIndex, Number(button.dataset.ep), { scroll: true })
    })
  })

  if (meta) meta.textContent = `${shortSourceName(line.sourceName)} · ${lineCaption(line)} · 共 ${line.episodes.length} 集`

  const active = grid.querySelector('.ep-btn.active')
  if (active) {
    // 只滚动选集容器，不用 scrollIntoView：后者会把整页一起带到选集区，
    // 导致从搜索/榜单进详情时看不到标题和海报。
    const gridRect = grid.getBoundingClientRect()
    const activeRect = active.getBoundingClientRect()
    if (activeRect.top < gridRect.top) grid.scrollTop -= gridRect.top - activeRect.top + 8
    else if (activeRect.bottom > gridRect.bottom) grid.scrollTop += activeRect.bottom - gridRect.bottom + 8
  }
}

function mappedEpisodeIndex(index) {
  const line = state.lines[index]
  if (!line) return 0
  const currentLine = state.lines[state.lineIndex]
  const currentEpisode = currentLine && currentLine.episodes[state.episodeIndex]
  const number = episodeNumber(currentEpisode && currentEpisode.name)
  let episodeIndex = number != null
    ? line.episodes.findIndex(episode => episodeNumber(episode.name) === number)
    : state.episodeIndex
  if (episodeIndex < 0) episodeIndex = Math.min(state.episodeIndex, line.episodes.length - 1)
  return Math.max(0, episodeIndex)
}

// 手动点线路或片源圆点：立刻播放，别再只改选中态。

function selectLine(index) {
  if (!state.lines[index]) return
  const wasPlaying = state.player.playing
  const overlay = document.getElementById('playerOverlay')
  const shouldPlay = wasPlaying || (overlay && overlay.classList.contains('is-hidden'))

  state.resumePending = false
  state.lineIndex = index
  state.episodeIndex = mappedEpisodeIndex(index)

  renderEpisodes()
  renderAltSources(state.group)

  if (shouldPlay) {
    playEpisode(index, state.episodeIndex)
  } else {
    updateOverlayLabel()
  }
}

function playInitial(options = {}) {
  if (!state.lines.length) {
    // 线路还没到就点了「开始播放」：记下意图，等第一条线路到了直接开播
    if (state.group) {
      state.playIntent = true
      updateOverlayLabel()
      showToast('线路一到就自动播放')
    }
    return
  }
  // 线路还在试播：别急着播没测过的线路（很可能就是死链），等这批结果出来自动播能用的那条
  if (!options.auto && !state.playIntent && state.lineTesting) {
    state.playIntent = true
    updateOverlayLabel()
    showToast('正在试播线路')
    return
  }
  // 用户亲自点的播放就别再自动换线路了；播放意图触发的自动起播还可以被测速结果优化
  if (!options.auto) state.linePicked = true
  const record = findWatch(state.group)
  if (record) {
    let lineIndex = state.lines.findIndex(line => line.sourceId === record.sourceId && line.lineName === record.lineName)
    if (lineIndex < 0) lineIndex = state.lines.findIndex(line => line.sourceId === record.sourceId)
    if (lineIndex >= 0) {
      const number = episodeNumber(record.episodeName)
      let episodeIndex = number != null ? state.lines[lineIndex].episodes.findIndex(episode => episodeNumber(episode.name) === number) : -1
      if (episodeIndex < 0) episodeIndex = Math.min(record.episodeIndex || 0, state.lines[lineIndex].episodes.length - 1)
      playEpisode(lineIndex, Math.max(0, episodeIndex), {
        resumeTime: record.time || 0,
        scroll: true
      })
      return
    }
  }
  playEpisode(state.lines[state.lineIndex] ? state.lineIndex : 0, 0, { scroll: true })
}

function playEpisode(lineIndex, episodeIndex, options = {}) {
  const line = state.lines[lineIndex]
  const episode = line && line.episodes[episodeIndex]
  if (!line || !episode) return

  state.lineIndex = lineIndex
  state.episodeIndex = episodeIndex
  state.resumePending = false
  state.playIntent = false
  state.autoPlayOnTest = false
  if (!options.keepTried) state.player.tried = new Set()
  state.player.playing = false
  state.player.outroDone = false
  state.player.kind = mediaKind(episode.url)

  // 电视壳里没有放网页线路的 iframe。直通流程取线路时已经把网页线路滤掉了，
  // 真有漏网的，按「这条线路放不了」交回直通流程换源，别停在没有任何兜底的等待里。
  if (state.player.kind === 'frame' && shell.available) {
    state.player.failedLines.add(lineKey(line))
    if (state.directPlay && directFailoverHandler) directFailoverHandler({ reason: '网页线路放不了' })
    return
  }

  renderEpisodes()
  renderAltSources(state.group)
  updateOverlayLabel()

  const overlay = document.getElementById('playerOverlay')
  if (overlay) overlay.classList.add('is-hidden')

  const rawLink = document.getElementById('rawLink')
  if (rawLink) {
    rawLink.href = episode.url
    rawLink.hidden = false
  }

  resetPlayerMedia()
  showLoading()
  setMessage('正在加载：' + episode.name)
  // 选集面板里点完就收起；高亮在下次打开时重算
  if (typeof state.player.closeEpisodePanel === 'function') state.player.closeEpisodePanel()

  saveWatch(episode)

  if (options.scroll && state.player.kind !== 'frame') {
    document.getElementById('playerShell')?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }

  if (state.player.kind === 'frame') {
    playFrame(episode.url, options)
  } else {
    playMedia(episode.url, options)
  }
}

// 关掉原生播放页并清空原生状态；旧会话的 closed 事件会被 session 过滤掉
function clearNativeState() {
  if (state.player.native) shell.stop()
  state.directPlay = false
  state.player.native = false
  state.player.nativeUrl = ''
  state.player.nativeReady = false
  state.player.nativeTime = 0
  state.player.nativeDuration = 0
  state.player.nativeSession = ''
}

function resetPlayerMedia() {
  state.player.token += 1
  clearTimeout(state.player.timer)
  // 上一集的进度定时器先停掉，免得它把旧地址的秒数反复写回记录
  if (typeof state.player.stopEpisodeMemory === 'function') {
    try { state.player.stopEpisodeMemory() } catch {}
  }
  state.player.stopEpisodeMemory = null
  // 播放 HUD 的网速来自 hls 分片回调，换片子就得清零，不然新片开头显示的还是上一部的速率
  state.player.bitrate = 0
  if (typeof state.player.closeEpisodePanel === 'function') state.player.closeEpisodePanel()
  clearNativeState()
  if (state.player.hls) {
    try { state.player.hls.destroy() } catch {}
    state.player.hls = null
  }
  const video = document.getElementById('mediaVideo')
  if (video) {
    video.pause()
    video.removeAttribute('src')
    video.load()
    video.hidden = true
  }
  const frame = document.getElementById('mediaFrame')
  if (frame) {
    frame.hidden = true
    frame.src = 'about:blank'
  }
  hideLoading()
}

async function playMedia(url, options) {
  const token = ++state.player.token
  // 电视壳：视频交给原生 ExoPlayer，网页只负责选集、进度与换源
  if (shell.available) {
    playNative(url, options, token)
    return
  }
  const video = document.getElementById('mediaVideo')
  const frame = document.getElementById('mediaFrame')
  if (!video) return

  // 默认带声音；自动起播被浏览器拦下时由 startVideo 退回静音，并在用户下一次操作时恢复
  if (!options.auto) video.muted = false

  video.hidden = false
  if (frame) frame.hidden = true

  // 续播点：调用方没指定时，按这一集自己的地址找上次真正播到的秒数。
  // 只读本地记录里的「地址 + 秒数」，不碰任何视频缓存
  const resumeTime = Number(options.resumeTime) || watchTimeFor(findWatch(state.group), url)
  const points = state.skip.auto !== false ? skipPointsFor(state.group) : null
  const intro = points && points.intro > 3 ? points.intro : 0
  const sourceUrl = proxyManifestUrl(url)
  const usingProxy = sourceUrl !== url
  // 起播只跳一次：跳成功后把这个值清掉，免得环回快进又跳回老位置
  let startPointOnce = resumeTime
  const applyStartPoint = () => {
    if (!video.duration) return
    const point = startPointOnce
    startPointOnce = 0
    const canResume = point > 5 && point < video.duration - 8
    let target = canResume ? point : 0
    // 从头看，或续播点还落在片头里时，直接跳到片头结束
    if (intro > target && intro < video.duration - 20) target = intro
    if (target > 0) {
      try { video.currentTime = target } catch {}
    }
  }

  state.player.playing = true
  state.player.kind = state.player.kind || 'mp4'
  updatePlayerStage()

  // 这一集实际播到的秒数：每 5 秒把当前 device 时间写进本地记录（只有秒数，不存画面/分片）。
  // 离开页面、切集、暂停都补记一次，关掉浏览器再打开同一集也能接着看
  const episodeUrl = url
  const remember = () => {
    if (token !== state.player.token) return
    if (!video.currentTime || video.currentTime < 3) return
    // 快进到片尾的接近结束位置不当作进度，下次从更早的地方接着看
    if (Number.isFinite(video.duration) && video.duration && video.currentTime > video.duration - 5) {
      rememberEpisodeTime(episodeUrl, 0, video.duration)
      return
    }
    rememberEpisodeTime(episodeUrl, video.currentTime, video.duration)
  }
  video.addEventListener('timeupdate', remember)
  video.addEventListener('pause', remember)
  const rememberTimer = setInterval(remember, 5000)
  const flushRemember = () => remember()
  window.addEventListener('pagehide', flushRemember)
  document.addEventListener('visibilitychange', () => { if (document.hidden) remember() })
  state.player.stopEpisodeMemory = () => {
    clearInterval(rememberTimer)
    window.removeEventListener('pagehide', flushRemember)
  }

  // 只有 mp4 或不支持 MSE 的浏览器才走原生播放；桌面 Chrome 的 canPlayType 不可信
  const nativeOnly = !window.MediaSource && !!video.canPlayType('application/vnd.apple.mpegurl')
  if (state.player.kind === 'mp4' || nativeOnly) {
    video.src = sourceUrl
    video.addEventListener('loadedmetadata', applyStartPoint, { once: true })
    video.addEventListener('loadeddata', () => nudgePlaybackTimeout(token), { once: true })
    startVideo(video)
    armPlaybackTimeout(token)
    return
  }

  try {
    const Hls = await loadHls()
    if (token !== state.player.token) return
    if (!Hls || !Hls.isSupported()) throw new Error('HLS 不支持')

    // 死线路的清单经常是超时或 404：默认策略要重试四次，用户会盯着黑屏几十秒。
    // 这里收紧成「一次不成就换线路」，正常线路本来几百毫秒就能拿到清单。
    const hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      manifestLoadingTimeOut: 8000,
      manifestLoadingMaxRetry: 0,
      levelLoadingTimeOut: 8000,
      levelLoadingMaxRetry: 1,
      fragLoadingTimeOut: 12000,
      fragLoadingMaxRetry: 1
    })
    state.player.hls = hls
    let retriedDirect = false
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data || !data.fatal || token !== state.player.token) return
      // 清单代理可能遇到不兼容的写法（加密 URI、变量替换等），清单层失败时先回退直连一次
      if (usingProxy && !retriedDirect && /^(?:manifest|level)(?:Load|Parsing)/i.test(String(data.details || ''))) {
        retriedDirect = true
        showToast('清单代理失败，改直连重试')
        hls.loadSource(url)
        return
      }
      failover('直链播放失败')
    })
    // 每次有进展就重新计时，慢但能播的线路不该被判死
    hls.on(Hls.Events.LEVEL_LOADED, () => nudgePlaybackTimeout(token))
    hls.on(Hls.Events.FRAG_LOADED, (event, data) => {
      nudgePlaybackTimeout(token)
      // 实测分片码率交给播放 HUD，用来显示真实网速
      noteHlsFragment(data)
    })
    hls.loadSource(sourceUrl)
    hls.attachMedia(video)
    hls.once(Hls.Events.MANIFEST_PARSED, () => {
      if (token !== state.player.token) return
      nudgePlaybackTimeout(token)
      video.addEventListener('loadedmetadata', applyStartPoint, { once: true })
      startVideo(video)
    })
    armPlaybackTimeout(token)
  } catch {
    if (token === state.player.token) failover('播放器加载失败')
  }
}

// 电视壳原生播放：ExoPlayer 直接吃 m3u8/mp4，避开盒子 WebView 的软解与 HLS 兼容问题。
// 续播点与片头跳过先在网页算好再交给壳，壳只负责播放与回报进度。
function playNative(url, options, token) {
  const resumeTime = Number(options.resumeTime) || 0
  const points = state.skip.auto !== false ? skipPointsFor(state.group) : null
  const intro = points && points.intro > 3 ? points.intro : 0
  const line = state.lines[state.lineIndex]
  const episode = line && line.episodes[state.episodeIndex]
  const session = 'n' + token

  state.player.native = true
  state.player.nativeUrl = url
  state.player.nativeSession = session
  state.player.nativeReady = false
  state.player.nativeTime = 0
  state.player.nativeDuration = 0
  state.player.playing = true
  state.player.kind = state.player.kind || 'hls'
  updatePlayerStage()

  // 续播点优先；没续播就按片头点起播
  const startTime = resumeTime > 5 ? resumeTime : intro
  const opened = shell.play({
    session,
    url,
    name: (state.group && state.group.title) || '',
    title: [state.group && state.group.title, episode && episode.name].filter(Boolean).join(' '),
    episodeName: (episode && episode.name) || '',
    lineName: (line && line.lineName) || '',
    startTime: startTime > 0 ? startTime : 0,
    userAgent: navigator.userAgent,
    lineIndex: state.lineIndex,
    episodeIndex: state.episodeIndex,
    // 整条线路表交给壳：电视上选集/换线都在播放器里完成，不再跳回网页
    lines: nativeLines(),
    // 收藏只在网页里落库；播放器控制栏的按钮按这个初始态显示，点了再回传
    favorite: !!state.group && isFavorite(groupKey(state.group))
  })
  // 原生播放页是另一个 Activity，起来要一小会儿：盖在上面的舞台层等它盖上来再撤
  if (opened) dismissTvStageSoon()
  else closeTvStage()
  armPlaybackTimeout(token)
}

// 壳只认识「线路 + 集」两层结构，把内部字段裁掉，减少跨进程 JSON 体积
function nativeLines() {
  return state.lines.map(line => ({
    name: line.lineName || '线路',
    sourceName: line.sourceName || '',
    note: nativeLineNote(line),
    episodes: (line.episodes || []).map(episode => ({ name: episode.name, url: episode.url }))
  }))
}

// 播放器线路面板里每条线路后面的结论：通过就带清晰度和耗时，确定失败的写原因，没测出来的不写
function nativeLineNote(line) {
  const test = lineTest(line)
  if (!test) return ''
  if (!test.ok) return test.soft ? '' : (test.reason || '无法播放')
  return [qualityLabelOf(test.height), test.manual ? '' : test.ms + 'ms'].filter(Boolean).join(' · ')
}

function playFrame(url, options) {
  const video = document.getElementById('mediaVideo')
  const frame = document.getElementById('mediaFrame')
  if (!frame) return

  const token = ++state.player.token
  if (video) video.hidden = true
  frame.hidden = false
  frame.src = url
  state.player.playing = true
  state.player.kind = 'frame'

  clearTimeout(state.player.timer)
  state.player.timer = setTimeout(() => {
    if (token === state.player.token) hideLoading()
  }, 1200)

  showLoading()
  updatePlayerStage()
  setMessage('网页线路，若画面空白或卡住，请换一条线路')
}

// 起播优先带声音。浏览器会拦带声音的自动播放：退一次静音先把画面放出来，
// 用户下一次点击/按键就把声音打开，而不是一直静音下去。
function startVideo(video) {
  const attempt = video.play()
  if (!attempt || typeof attempt.catch !== 'function') return
  attempt.catch(error => {
    const blocked = !!error && (error.name === 'NotAllowedError' || /autoplay|gesture|user/i.test(String(error.message || '')))
    if (!blocked || video.muted) {
      onPlayBlocked()
      return
    }
    video.muted = true
    video.play().catch(onPlayBlocked)
    showToast('已静音播放，点页面恢复声音')
    unmuteOnFirstGesture(video)
  })
}

function unmuteOnFirstGesture(video) {
  const resume = () => {
    document.removeEventListener('pointerdown', resume, true)
    document.removeEventListener('keydown', resume, true)
    if (state.player.kind === 'frame') return
    video.muted = false
  }
  document.addEventListener('pointerdown', resume, true)
  document.addEventListener('keydown', resume, true)
}

// 浏览器（尤其 iOS 低电量模式）会拦截带声音的自动播放，这时退回「点一下播放」而不是让用户对着黑屏
function onPlayBlocked() {
  if (state.player.kind === 'frame') return
  state.player.playing = false
  clearTimeout(state.player.timer)
  hideLoading()
  setMessage('')
  updatePlayerStage()
  const overlay = document.getElementById('playerOverlay')
  if (!overlay) {
    setMessage('点击播放')
    return
  }
  overlay.classList.remove('is-hidden')
  const label = document.getElementById('overlayLabel')
  const note = document.getElementById('overlayNote')
  if (label) label.textContent = '点击播放'
  if (note) note.textContent = ''
}

function armPlaybackTimeout(token) {
  clearTimeout(state.player.timer)
  const native = state.player.native
  state.player.timer = setTimeout(() => {
    if (token !== state.player.token || !state.player.playing) return
    if (native) {
      // 原生播放器有 ready 或已有进度就说明活着；一直没画面才换源
      if (state.player.nativeReady || state.player.nativeTime > 0) return
      failover('播放器没有画面')
      return
    }
    const video = document.getElementById('mediaVideo')
    if (video && (video.currentTime > 0 || video.readyState >= 2)) return
    // 一直没有画面和进度就换源；有进展时会由 nudgePlaybackTimeout 重新计时
    failover('线路加载超时')
  }, native ? 20000 : 12000)
}

function nudgePlaybackTimeout(token) {
  if (token !== state.player.token || !state.player.playing) return
  armPlaybackTimeout(token)
}

function failover(reason) {
  if (!state.player.playing) return
  const wasDirect = state.directPlay
  const line = state.lines[state.lineIndex]
  const episode = line && line.episodes[state.episodeIndex]
  const number = episodeNumber(episode && episode.name)
  state.player.tried.add(state.lineIndex + ':' + state.episodeIndex)
  // 电视直点播放里这条线路真机放不了：记在线路自己身上，换源后线路表重建、下标变了也不会再选中它
  if (wasDirect && line) state.player.failedLines.add(lineKey(line))

  // 换源优先挑试播通过且快的线路，没试过的排中间，试播失败的留到最后
  const order = state.lines
    .map((item, index) => {
      if (index === state.lineIndex) return null
      if (wasDirect && state.player.failedLines.has(lineKey(item))) return null
      const test = lineTest(item)
      const cost = !test ? 5000 : test.ok ? test.ms : 1000000
      return { index, cost: cost + (isInsecureLine(item) ? 1000000 : 0) }
    })
    .filter(Boolean)
    .sort((a, b) => a.cost - b.cost)

  const resumeRecord = findWatch(state.group)
  for (const candidate of order) {
    const nextLine = state.lines[candidate.index]
    let nextEpisodeIndex = number != null
      ? nextLine.episodes.findIndex(item => episodeNumber(item.name) === number)
      : -1
    if (nextEpisodeIndex < 0) nextEpisodeIndex = Math.min(state.episodeIndex, nextLine.episodes.length - 1)
    if (nextEpisodeIndex < 0) continue
    if (state.player.tried.has(candidate.index + ':' + nextEpisodeIndex)) continue

    const resumeTime = resumeRecord && nextEpisodeIndex === state.episodeIndex ? resumeRecord.time || 0 : 0
    if (wasDirect) {
      // 旧播放页正在关、新播放页还没起来：先用舞台盖住这一瞬，别闪一下底下的列表
      openTvStage({
        note: '线路出错，正在切换…',
        poster: state.group ? posterSrc(state.group) : ''
      })
    }
    showToast(`${reason}，已切到：${shortSourceName(nextLine.sourceName)}`)
    playEpisode(candidate.index, nextEpisodeIndex, { keepTried: true, resumeTime })
    if (wasDirect) state.directPlay = true
    return
  }

  state.player.playing = false
  hideLoading()
  setMessage(reason + '，所有线路都试过了')
  updatePlayerStage()

  // 电视直点播放没有详情页可退：交给直通流程，在同一块舞台上换其它片源或者重试
  if (wasDirect && directFailoverHandler) {
    flushProgress()
    clearNativeState()
    directFailoverHandler({ reason })
  }
}

function nextEpisode() {
  const line = state.lines[state.lineIndex]
  if (!line) return
  if (state.episodeIndex + 1 < line.episodes.length) {
    state.linePicked = true
    playEpisode(state.lineIndex, state.episodeIndex + 1, { scroll: true })
  } else {
    showToast('已经是最后一集')
  }
}

function prevEpisode() {
  const line = state.lines[state.lineIndex]
  if (!line) return
  if (state.episodeIndex > 0) {
    state.linePicked = true
    playEpisode(state.lineIndex, state.episodeIndex - 1, { scroll: true })
  } else {
    showToast('已经是第一集')
  }
}

function showLoading() {
  const loading = document.getElementById('playerLoading')
  if (loading) loading.hidden = false
  // 加载期间把 video/iframe 藏起来，否则浏览器原生的视频缓冲图标会和这里的转圈叠成两层
  document.getElementById('playerShell')?.classList.add('is-loading')
}

function hideLoading() {
  const loading = document.getElementById('playerLoading')
  if (loading) loading.hidden = true
  document.getElementById('playerShell')?.classList.remove('is-loading')
}

function setMessage(text) {
  const message = document.getElementById('playerMessage')
  if (message) message.textContent = text || ''
}

function stopPlayer() {
  state.player.playing = false
  state.player.token += 1
  clearTimeout(state.player.timer)
  clearNativeState()
  if (state.player.hls) {
    try { state.player.hls.destroy() } catch {}
    state.player.hls = null
  }
  const video = document.getElementById('mediaVideo')
  if (video) {
    try { video.pause() } catch {}
    video.removeAttribute('src')
    try { video.load() } catch {}
  }
  const frame = document.getElementById('mediaFrame')
  if (frame) frame.src = 'about:blank'
}

function saveWatch(episode) {
  const group = state.group
  const line = state.lines[state.lineIndex]
  if (!group || !line || !episode) return

  const key = groupKey(group)
  const existing = state.watch.find(record => record.key === key)
  const entry = group.sources.find(item => item.source.id === line.sourceId)
  const source = state.sources.find(item => item.id === line.sourceId) || (entry && entry.source)
  // 记录下当前接口组：首页观看记录按组过滤，切到别的组就不显示这条
  const groupIds = new Set(Array.isArray(existing && existing.groupIds) ? existing.groupIds.map(String) : [])
  groupIds.add(activeSourceGroupId())
  // 记录来自组内接口时，把该组也记上，之后切成这个组仍然看得到
  for (const item of state.sourceGroups || []) {
    if (Array.isArray(item.sourceIds) && item.sourceIds.includes(String(line.sourceId))) groupIds.add(item.id)
  }
  const record = {
    key,
    groupIds: Array.from(groupIds),
    title: group.title,
    year: group.year,
    poster: group.poster,
    type: group.type,
    remarks: group.remarks,
    sourceId: line.sourceId,
    sourceName: line.sourceName || (source && source.name) || '',
    sourceUrl: source && source.url ? source.url : '',
    itemId: entry && entry.item && entry.item.id ? entry.item.id : '',
    lineName: line.lineName,
    episodeIndex: state.episodeIndex,
    episodeName: episode.name,
    episodeUrl: episode.url,
    time: existing && existing.episodeName === episode.name && existing.lineName === line.lineName ? existing.time || 0 : 0,
    duration: existing && existing.episodeName === episode.name ? existing.duration || 0 : 0,
    progress: existing && existing.episodeName === episode.name ? existing.progress || 0 : 0,
    updatedAt: Date.now()
  }

  if (existing) {
    Object.assign(existing, record)
    state.watch = [existing, ...state.watch.filter(item => item.key !== key)]
  } else {
    state.watch.unshift(record)
  }
  state.watch = state.watch.slice(0, 30)
  persistWatch()
}

function onTimeUpdate() {
  if (!state.group || !state.player.playing) return
  if (state.player.native) {
    const time = state.player.nativeTime || 0
    const duration = state.player.nativeDuration || 0
    maybeSkipOutroAt(time, duration)
    saveProgress(time, duration)
    return
  }
  const video = document.getElementById('mediaVideo')
  if (!video) return
  maybeSkipOutro(video)
  saveProgress(video.currentTime || 0, video.duration || 0)
}

// 进度每 4 秒落一次盘；原生播放的 time 事件频率更高，节流放在这里
function saveProgress(time, duration) {
  const group = state.group
  if (!group) return
  const now = Date.now()
  if (now - (state.player.lastSave || 0) < 4000) return
  state.player.lastSave = now

  const record = findWatch(group)
  if (!record) return
  record.time = time || 0
  record.duration = duration || 0
  record.progress = record.duration ? Math.min(1, record.time / record.duration) : 0
  record.updatedAt = Date.now()
  // 顺手把「这一集播到第几秒」也按地址记下，换线/重开播放器时能精确回到同一位置
  const line = state.lines[state.lineIndex]
  const episode = line && line.episodes[state.episodeIndex]
  if (episode && episode.url && record.episodeUrl === String(episode.url)) {
    record.episodeTime = Math.max(0, Math.floor(Number(time) || 0))
    record.episodeDuration = Math.max(0, Math.floor(Number(duration) || 0))
    record.episodeTimeAt = Date.now()
  }
  persistWatch()
}

function markProgressDone() {
  const record = findWatch(state.group)
  if (!record) return
  record.progress = 1
  record.time = record.duration || record.time || 0
  record.updatedAt = Date.now()
  persistWatch()
}

function flushProgress() {
  const play = currentPlayback()
  const group = state.group
  if (!play || !group || !play.time) return
  const record = findWatch(group)
  if (!record) return
  record.time = play.time || 0
  record.duration = play.duration || record.duration || 0
  record.progress = record.duration ? Math.min(1, record.time / record.duration) : 0
  record.updatedAt = Date.now()
  // 网页播放：离开详情页/切后台时也补记一次本集地址的进度
  const line = state.lines[state.lineIndex]
  const episode = line && line.episodes[state.episodeIndex]
  if (episode && episode.url && record.episodeUrl === String(episode.url)) {
    record.episodeTime = Math.max(0, Math.floor(Number(play.time) || 0))
    record.episodeDuration = Math.max(0, Math.floor(Number(play.duration) || record.episodeDuration || 0))
    record.episodeTimeAt = Date.now()
  }
  persistWatch()
}

// 当前播放进度：原生播放读壳回传的 time 事件，网页播放读 video 元素
function currentPlayback() {
  if (state.player.native) {
    return { time: state.player.nativeTime || 0, duration: state.player.nativeDuration || 0 }
  }
  const video = document.getElementById('mediaVideo')
  if (!video || video.hidden) return null
  return { time: video.currentTime || 0, duration: video.duration || 0 }
}

function skipPointsFor(group) {
  if (!group || !state.skip || !isRecord(state.skip.points)) return null
  return state.skip.points[groupKey(group)] || null
}

function renderSkipPanel() {
  const info = document.getElementById('skipInfo')
  if (!info) return
  const points = skipPointsFor(state.group)
  const intro = points && points.intro ? formatClock(points.intro) : '未设置'
  const outro = points && points.outro ? formatClock(points.outro) : '未设置'
  info.textContent = `片头 ${intro} · 片尾 ${outro}`
  const auto = document.getElementById('skipAuto')
  if (auto) auto.checked = state.skip.auto !== false
}

function setSkipPoint(kind) {
  const group = state.group
  const video = document.getElementById('mediaVideo')
  if (!group) return
  if (!video || video.hidden || !video.duration || !Number.isFinite(video.duration)) {
    showToast('先用直连 m3u8/mp4 播放，再记时间点')
    return
  }
  const seconds = Math.floor(video.currentTime || 0)
  if (seconds < 3) {
    showToast('先播放到要跳过的位置再记')
    return
  }

  const key = groupKey(group)
  const point = { ...(state.skip.points[key] || { intro: 0, outro: 0 }) }
  if (kind === 'intro') {
    point.intro = seconds
    if (point.outro && point.outro <= seconds + 10) point.outro = 0
  } else {
    if (video.duration - seconds < 5) {
      showToast('离结尾太近了，片尾点要早一点')
      return
    }
    point.outro = seconds
    if (point.intro && point.intro >= seconds - 10) point.intro = 0
  }

  state.skip.points[key] = point
  persistSkip()
  renderSkipPanel()
  showToast(`片${kind === 'intro' ? '头' : '尾'}已记为 ${formatClock(seconds)}`)
}

function maybeSkipOutro(video) {
  if (!video.duration || video.paused) return
  maybeSkipOutroAt(video.currentTime || 0, video.duration)
}

// 网页播放与原生播放共用：按当前进度判断是否自动跳片尾并切下一集
function maybeSkipOutroAt(time, duration) {
  const points = skipPointsFor(state.group)
  if (!points || !points.outro || state.skip.auto === false) return
  if (!duration) return
  const line = state.lines[state.lineIndex]
  // 只有还有下一集才自动跳，电影和最后一集留在结尾
  if (!line || state.episodeIndex + 1 >= line.episodes.length) return
  if (points.outro <= (points.intro || 0) + 20) return
  if (duration - points.outro < 4) return

  if (state.player.outroDone) {
    if (time < points.outro - 5) state.player.outroDone = false
    return
  }
  if (time < points.outro) return
  if (time > points.outro + 15) {
    // 用户自己拖到更后面，说明想看结尾，不强制切集
    state.player.outroDone = true
    return
  }
  state.player.outroDone = true
  showToast('已跳过片尾')
  nextEpisode()
}

/* ---------------- 电视壳事件 ---------------- */

// 原生播放器回报：起播、进度、结束、错误、用户退出。
// session 用来丢弃上一部片的残留事件（切集/换源时旧播放页正在关闭）。
onShellEvent(event => {
  if (!event || event.type !== 'player') return
  if (!state.player.native || event.session !== state.player.nativeSession) return

  if (event.event === 'favorite') {
    // 播放器控制栏点了收藏：以壳回传的状态为准，网页只负责落库
    const wanted = event.favorite === true
    if (state.group && isFavorite(groupKey(state.group)) !== wanted) toggleFavorite(state.group)
    return
  }

  const position = Number(event.position) || 0
  const duration = Number(event.duration) || 0

  if (event.event === 'ready') {
    state.player.nativeReady = true
    state.player.nativeTime = position
    state.player.nativeDuration = duration
    // 原生播放器已经出画面，这条线路就是可用的
    const episode = state.lines[state.lineIndex] && state.lines[state.lineIndex].episodes[state.episodeIndex]
    markLineVerified(episode && episode.url, 0)
    hideLoading()
    setMessage('')
    updatePlayerStage()
    renderAltSources(state.group)
    nudgePlaybackTimeout(state.player.token)
    return
  }

  if (event.event === 'time') {
    state.player.nativeTime = position
    state.player.nativeDuration = duration
    if (!state.player.playing) return
    if (position > 0) nudgePlaybackTimeout(state.player.token)
    onTimeUpdate()
    return
  }

  if (event.event === 'ended') {
    state.player.nativeTime = position
    state.player.nativeDuration = duration
    markProgressDone()
    // 原生播放器自己会接下一集（有下一集时随后发 switch），网页不再重复拉起播放页
    return
  }

  if (event.event === 'switch') {
    // 电视上在播放器里选集/换线：把网页状态跟上，进度才记得住
    const nextLine = Number(event.lineIndex)
    const nextEpisode = Number(event.episodeIndex)
    if (!Number.isInteger(nextLine) || !Number.isInteger(nextEpisode)) return
    if (!state.lines[nextLine] || !state.lines[nextLine].episodes[nextEpisode]) return
    state.lineIndex = nextLine
    state.episodeIndex = nextEpisode
    state.player.nativeUrl = event.url || ''
    state.player.nativeTime = 0
    state.player.nativeDuration = 0
    saveWatch(state.lines[nextLine].episodes[nextEpisode])
    return
  }

  if (event.event === 'error') {
    if (!state.player.playing) return
    failover(event.message ? `播放器错误：${event.message}` : '播放器错误')
    return
  }

  if (event.event === 'closed') {
    // 用户按返回退出原生播放页：存进度、恢复遮罩与焦点
    state.player.nativeTime = position
    flushProgress()
    clearNativeState()
    state.player.playing = false
    clearTimeout(state.player.timer)
    // 退出播放就是不要再自动起播；顺手清掉挂起期间不可能回调的试播探测，
    // 否则遮罩会一直停在「正在试播线路」。
    state.playIntent = false
    state.autoPlayOnTest = false
    clearMediaTests()
    hideLoading()
    setMessage('')
    updatePlayerStage()
    renderAltSources(state.group)
    // 换源途中留下的舞台层不该在回到网页后还盖着
    closeTvStage()
    const overlay = document.getElementById('playerOverlay')
    if (overlay) {
      overlay.classList.remove('is-hidden')
      try {
        overlay.focus({ preventScroll: true })
      } catch {}
    }
    updateOverlayLabel()
  }
})
