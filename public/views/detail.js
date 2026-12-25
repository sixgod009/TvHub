// 详情页：多源取片、匹配合并、页面骨架与事件绑定。
// 线路获取/试播在 ./lines.js，播放器在 ./player.js，线路面板在 ./line-panel.js。
import { state, persistSkip, findWatch } from '../lib/store.js'
import { app, ICONS, setTitle, showToast } from '../lib/ui.js'
import { esc, escAttr, firstChar, baseTitle, titlesMatch, episodeNumber } from '../lib/text.js'
import { betterItem, buildGroups, groupKey } from '../lib/group.js'
import { collectItemsProgressive, imageUrl, posterSrc, getJSON, detailPath } from '../lib/api.js'
import { isFavorite, toggleFavorite } from '../lib/favorites.js'
import { preloadHls, loadHls } from '../lib/hls.js'
import { goSearch } from './search.js'
import { renderAltSources, refreshLineViews, updateOverlayLabel, resetOverlayHint, updatePlayerStage } from './line-panel.js'
import { stopMediaTests, probeMedia } from './media-test.js'
import { tvMode, pushTvLayer } from '../lib/tv.js'
import { loadLines, loadMoreLines, testLines, pickAndPlayLine, resetLineTesting, seedResumeLine } from './lines.js'
import { lineScore, lineTest, lineTestRank, lineTestTargets, lineKey, lineIsDirect, markLineVerified } from '../lib/media.js'
import { shell, onShellEvent } from '../lib/shell.js'
import { openTvStage, closeTvStage } from './tv-stage.js'
import {
  renderEpisodes,
  playInitial,
  playEpisode,
  nextEpisode,
  prevEpisode,
  failover,
  onTimeUpdate,
  markProgressDone,
  renderSkipPanel,
  setSkipPoint,
  setMessage,
  hideLoading,
  stopPlayer,
  flushProgress,
  setDirectFailoverHandler,
  playLandscape,
  exitLandscapeStage
} from './player.js'
import { bindPlayerExtras, releasePlayerExtras } from '../lib/player-extras.js'

export { renderDetailRoute, stopPlayer, flushProgress, playDirect }

/* ---------------- detail drawers ---------------- */

let drawerTrigger = null

function closeDetailDrawers(restoreFocus = true) {
  let closed = false
  document.querySelectorAll('.detail-drawer').forEach(drawer => {
    if (drawer.hidden) return
    drawer.hidden = true
    closed = true
  })
  document.body.classList.remove('drawer-open')
  if (closed && restoreFocus && drawerTrigger && drawerTrigger.isConnected) {
    drawerTrigger.focus({ preventScroll: true })
  }
  if (restoreFocus) drawerTrigger = null
  return closed
}

// 横屏舞台里选完集（或切换线路）后把底部展开的选集面板收起来，让画面露出来
function closeLandscapeEpisodes() {
  const stage = document.getElementById('playerShell')
  if (!stage || !stage.classList.contains('episodes-open')) return
  stage.classList.remove('episodes-open')
  document.getElementById('playerEpisodes')?.setAttribute('aria-expanded', 'false')
}

function openDetailDrawer(name, trigger) {
  closeDetailDrawers(false)
  const drawer = document.getElementById(name === 'sources' ? 'sourceDrawer' : 'episodeDrawer')
  if (!drawer) return
  drawerTrigger = trigger || null
  drawer.hidden = false
  document.body.classList.add('drawer-open')
  if (name === 'episodes' && state.lines.length) renderEpisodes()
  // 抽屉打开后先落到内容上：选集落当前集，片源落当前线路。
  // 落在右上角的关闭键上，等于一按 OK 就把面板关掉，遥控器要多走一步。
  const primary = name === 'episodes'
    ? (drawer.querySelector('#episodeGrid .ep-btn[aria-current="true"]') || drawer.querySelector('#episodeGrid .ep-btn'))
    : (drawer.querySelector('#altSources .sp-line[aria-pressed="true"]') || drawer.querySelector('#altSources .sp-line'))
  ;(primary || drawer.querySelector('.drawer-close'))?.focus({ preventScroll: true })
}

// 普通网页按 Esc、电视遥控器/壳按返回时，优先关抽屉；没有抽屉再走原来的返回逻辑。
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return
  if (!closeDetailDrawers()) return
  event.preventDefault()
  event.stopPropagation()
}, true)

// 抽屉是可关闭的一层：电视返回键先关它，关不掉才继续退路由。
pushTvLayer(closeDetailDrawers)

/* ---------------- detail ---------------- */

async function renderDetailRoute(title, year) {
  if (!title) {
    location.hash = '#/'
    return
  }

  // 电视壳里没有详情页：万一走到这条路由（旧的历史记录、外部链接），回首页直接起播
  if (tvMode && shell.available) {
    const meta = state.pendingMeta && titlesMatch(state.pendingMeta.title || title, title) ? state.pendingMeta : null
    state.pendingMeta = null
    const start = () => {
      window.removeEventListener('hashchange', start)
      playDirect(title, year, meta)
    }
    window.addEventListener('hashchange', start)
    location.replace('#/')
    return
  }

  state.directPlay = false
  // 只有进详情才可能播放；首页/搜索/我的不再为 300KB 的 hls.js 白下载一次
  preloadHls()

  const pending = state.pendingGroup
  state.pendingGroup = null
  const meta = state.pendingMeta && titlesMatch(state.pendingMeta.title || title, title) ? state.pendingMeta : null
  state.pendingMeta = null
  // 从列表卡片点进来（或带元数据）的：试播成功后在详情页的视频窗口里直接起播；直接打开链接不自动播。
  // 手机/平板壳也走这条：窗口内用网页播放器播，不弹整屏播放页，用户点「横屏播放」才进原生横屏。
  // 电视壳起播是整屏 PlayerActivity：测速完只展示结果并选好默认线路，由用户自己点「全屏播放」再进播放器。
  state.autoPlayOnTest = (!!pending || !!meta) && !shell.tvNative
  state.playIntent = false
  const routeToken = ++state.routeToken

  state.detailQuery = { title, year }
  state.detailMeta = meta
  setTitle(title)

  if (pending && titlesMatch(pending.title, title) && (!year || !pending.year || pending.year === year)) {
    state.detailSearchDone = true
    showDetail(pending, meta, { keepIntent: true })
    return
  }

  // 继续观看：先用保存的播放地址直接续播，全源搜索留给失败回退
  if (meta && meta.resume && await resumeFromMeta(title, year, meta)) return

  if (state.detailAbort) state.detailAbort.abort()
  const abort = new AbortController()
  state.detailAbort = abort
  state.detailSearchDone = false

  renderDetailShell(title, year, meta)

  let shown = false
  let fallback = null

  try {
    const result = await collectItemsProgressive(title, {
      signal: abort.signal,
      onProgress: ({ done, total, items, errors }) => {
        if (routeToken !== state.routeToken) return
        const groups = buildGroups(items, title)
        updateDetailLoading(done, total, items.length ? groups.length : 0)
        const match = pickDetailMatch(groups, title, year)
        if (!match) return
        fallback = match
        // 先让首个匹配结果上屏，后面的片源继续合并进来，不阻塞首屏
        if (!shown) {
          shown = true
          showDetail(match, meta, { keepIntent: true })
        } else {
          adoptDetailGroup(match, title, year)
        }
      }
    })
    if (routeToken !== state.routeToken) return

    state.detailSearchDone = true
    const groups = buildGroups(result.items, title)
    const match = pickDetailMatch(groups, title, year) || fallback

    if (!match) {
      const answered = result.total - result.errors.length
      // 多数片源都正常回答了却没有这部片：多半是外部榜单里有、采集站里没有。
      // 告诉首页把这张精选 banner 先收起来，别让每个用户都来点一次才发现放不了。
      if (answered * 2 >= result.total) announceUnplayable(title, year)
      const reason = result.errors.length === result.total ? result.errors[0].message : ''
      renderNotFound(title, reason)
      return
    }
    if (!shown) {
      shown = true
      showDetail(match, meta, { keepIntent: true })
    } else {
      adoptDetailGroup(match, title, year)
      loadMoreLines(state.group)
    }
  } catch (error) {
    if (routeToken === state.routeToken) renderNotFound(title, error.message)
  }
}

// 用观看记录里的单条线路先进播放器：命中时用户看到的是续播，不是重新找源。
async function resumeFromMeta(title, year, meta) {
  if (!meta.episodeUrl || !meta.itemId || !meta.sourceId) return false
  if (state.detailAbort) state.detailAbort.abort()
  const source = state.sources.find(item => item.id === meta.sourceId) || (meta.sourceUrl ? {
    id: meta.sourceId,
    name: meta.sourceName || '上次片源',
    url: meta.sourceUrl,
    custom: true,
    priority: 99
  } : null)
  if (!source) return false

  state.detailSearchDone = false
  renderDetailShell(title, year, meta)
  const item = {
    id: meta.itemId,
    name: title,
    year: year || meta.year || '',
    pic: meta.poster || '',
    type: meta.type || '',
    remarks: meta.remarks || '',
    episodes: 1
  }
  const group = buildGroups([{ source, item }], title)[0]
  if (!group) return false

  showDetail(group, meta, { keepIntent: true, skipLoad: true })
  if (seedResumeLine(meta) < 0) {
    loadLines(group)
    return true
  }
  // 手机壳和浏览器一样直接在窗口里续播；电视壳停在详情页展示上次的集数和进度，由用户点播放后再进全屏播放器
  if (!shell.tvNative) playInitial({ auto: true })
  // 补齐同一片源的完整选集和线路；直连失败时能立即切到别的线路。
  loadLines(group, [{ source, item }])
  return true
}

function renderDetailShell(title, year, meta) {
  const poster = metaPosterUrl(meta)

  // 网页端骨架按两栏版式排：播放器 + 操作栏 + 标题区，右侧预留线路面板，
  // 主体回来时是同一套网格尺寸，播放器不会从整屏宽突然缩成两栏。
  const skeletonPlayer = `
    <div class="player-shell loading-player-shell${poster ? ' has-poster' : ''}">
      ${poster ? `<img class="loading-poster" src="${escAttr(poster)}" alt="" referrerpolicy="no-referrer">` : ''}
      <div class="loading-player-overlay">
        <span class="spinner"></span>
        <p id="detailLoadingText">正在查找《${esc(title)}》…</p>
      </div>
    </div>

    <div class="player-bar" aria-hidden="true">
      <div class="player-actions">
        <span class="loading-chip"></span>
        <span class="loading-chip"></span>
        <span class="loading-chip"></span>
        <span class="loading-chip"></span>
      </div>
    </div>
  `

  if (tvMode) {
    // 电视端复用直点播放的等待画面：取线路和找源期间是同一个 UI，只换文案，
    // 不再先闪一个 loading 再换另一个。
    app.innerHTML = `
      <section class="detail detail-loading">
        <div class="tv-direct-loading">
          ${loadingStageMarkup(title, poster, `正在查找《${esc(title)}》…`, 'detailLoadingText')}
        </div>
      </section>
    `
    return
  }

  app.innerHTML = `
    <section class="detail detail-loading">
      <div class="watch-layout">
        <div class="watch-main">
          ${skeletonPlayer}

          <div class="detail-title" aria-hidden="true">
            <div class="loading-head-main">
              <span class="loading-title"></span>
              <span class="loading-meta"><i></i><i></i><i></i></span>
            </div>
            <span class="loading-fav"></span>
          </div>
        </div>

        <aside class="source-panel loading-panel" aria-label="片源与线路">
          <span class="loading-panel-head"></span>
          ${Array.from({ length: 5 }, () => '<span class="loading-panel-row"></span>').join('')}
        </aside>
      </div>
    </section>
  `
}

function updateDetailLoading(done, total, matched) {
  const text = document.getElementById('detailLoadingText')
  if (!text) return
  text.textContent = matched
    ? `${done}/${total} · 找到 ${matched} 部`
    : `正在查找《${state.detailQuery ? state.detailQuery.title : ''}》… ${done}/${total}`
}

function detailMetaBits(group, meta) {
  const year = (group && group.year) || (meta && meta.year) || ''
  const type = (meta && meta.type) || (group && group.type) || ''
  const area = (group && group.area) || (meta && meta.area) || ''
  const parts = []
  if (year) parts.push(`<span>${esc(year)}</span>`)
  if (type) parts.push(`<span>${esc(type)}</span>`)
  if (area) parts.push(`<span>${esc(area)}</span>`)
  if (group && Array.isArray(group.sources)) parts.push(`<span>${group.sources.length} 源</span>`)
  const rate = Number(meta && meta.rate)
  if (rate > 0) parts.push(`<span class="detail-rate">★ ${rate.toFixed(1)}</span>`)
  return parts.join('')
}

function metaPosterUrl(meta) {
  if (!meta) return ''
  if (meta.posterUrl) return meta.posterUrl
  if (!meta.poster) return ''
  const referer = meta.sourceId || (/^https:\/\/img\d*\.doubanio\.com\//i.test(meta.poster) ? 'douban' : '')
  return imageUrl(meta.poster, referer)
}

function updateDetailHeader(group) {
  const metaBox = document.getElementById('detailMeta')
  if (metaBox) metaBox.innerHTML = detailMetaBits(group, state.detailMeta)

  const titleBox = document.querySelector('.detail-title h1')
  if (titleBox && group.title) titleBox.textContent = group.title

  const remarksBox = document.getElementById('detailRemarks')
  const remarks = group.remarks || (state.detailMeta && state.detailMeta.remarks) || ''
  if (remarksBox) {
    remarksBox.textContent = remarks
    remarksBox.hidden = !remarks
  }

  const overlay = document.getElementById('playerOverlay')
  const poster = posterSrc(group) || metaPosterUrl(state.detailMeta)
  if (overlay) overlay.style.backgroundImage = poster ? `url("${poster}")` : ''
}

function sameDetailTarget(current, next) {
  if (!current || !next) return false
  if (baseTitle(current.title) !== baseTitle(next.title)) return false
  return !current.year || !next.year || current.year === next.year
}

function mergeDetailGroup(current, next) {
  const bySource = new Map()
  for (const entry of current.sources) bySource.set(entry.source.id, entry)
  for (const entry of next.sources) {
    const old = bySource.get(entry.source.id)
    if (!old || betterItem(entry.item, old.item)) bySource.set(entry.source.id, entry)
  }

  const sources = [...bySource.values()].sort((a, b) => (a.source.priority || 99) - (b.source.priority || 99))
  const primary = sources
    .slice()
    .sort((a, b) => (b.item.episodes || 0) - (a.item.episodes || 0) || (a.source.priority || 99) - (b.source.priority || 99))[0]
  const posterEntry = sources.find(entry => entry.item.pic && /^https:/i.test(entry.item.pic)) || sources.find(entry => entry.item.pic)

  return {
    ...current,
    year: current.year || next.year || '',
    type: sources.map(entry => entry.item.type).find(Boolean) || current.type || next.type || '',
    area: sources.map(entry => entry.item.area).find(Boolean) || current.area || next.area || '',
    remarks: (primary && primary.item.remarks) || current.remarks || next.remarks || '',
    poster: (posterEntry && posterEntry.item.pic) || current.poster || next.poster || '',
    sources,
    primary: primary || current.primary
  }
}

function adoptDetailGroup(next, title, year) {
  if (!state.group) return
  if (!sameDetailTarget(state.group, next)) {
    // 同名不同年或片名更接近时，只要还没开始播放就换成得分更高的那部
    const currentScore = detailMatchScore(state.group, title, year)
    const nextScore = detailMatchScore(next, title, year)
    if (!state.player.playing && nextScore > currentScore) {
      showDetail(next, state.detailMeta, { keepIntent: true })
    }
    return
  }
  state.group = mergeDetailGroup(state.group, next)
  updateDetailHeader(state.group)
  renderAltSources(state.group)
  loadMoreLines(state.group)
}

function pickDetailMatch(groups, title, year) {
  let best = null
  let bestScore = 0
  for (const group of groups) {
    const score = detailMatchScore(group, title, year)
    if (!score) continue
    if (score > bestScore) {
      best = group
      bestScore = score
    }
  }
  return best
}

function detailMatchScore(group, title, year) {
  const score = titleScore(group.title, title)
  if (!score) return 0
  return score + (year && group.year === year ? 0.5 : 0)
}

function titleScore(candidate, query) {
  const left = baseTitle(candidate)
  const right = baseTitle(query)
  if (!left || !right) return 0
  if (left === right) return 3
  if (left.startsWith(right)) return 2
  if (left.includes(right)) return 1.5
  if (right.includes(left)) return 1
  return 0
}

function renderNotFound(title, detail) {
  setTitle('没有找到 ' + title)
  app.innerHTML = `
    <div class="search-view">
      <div class="empty">
        <span class="big">无</span>
        <h2>没找到《${esc(title)}》</h2>
        ${detail ? `<p>${esc(detail)}</p>` : ''}
        <div style="display:flex;gap:8px">
          <button type="button" class="btn btn-small" id="notFoundSearch">搜索《${esc(title)}》</button>
          <button type="button" class="btn btn-small" id="notFoundBack">返回搜索</button>
          <a class="btn btn-small" href="#/sources">检查片源</a>
        </div>
      </div>
    </div>
  `
  document.getElementById('notFoundSearch')?.addEventListener('click', () => goSearch(title))
  document.getElementById('notFoundBack')?.addEventListener('click', () => history.length > 1 ? history.back() : (location.hash = '#/'))
}

function playerMarkup(poster, overlayLabel, overlayNote) {
  return `
    <div class="player-shell" id="playerShell">
      <video id="mediaVideo" class="player-media" controls playsinline preload="metadata" tabindex="0" hidden></video>
      <iframe id="mediaFrame" class="player-media player-frame" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="no-referrer" title="视频播放器" hidden></iframe>
      <div class="player-overlay" id="playerOverlay" tabindex="0" role="button" aria-label="播放">
        <div class="overlay-inner">
          <span class="play-big">${ICONS.play}</span>
          <b id="overlayLabel">${esc(overlayLabel)}</b>
          <small id="overlayNote">${esc(overlayNote)}</small>
        </div>
      </div>
      <div class="player-hud" id="playerHud" hidden>
        <span class="hud-right">
          <span class="hud-clock" id="hudClock">--:--</span>
          <span class="hud-net" id="hudNet">0 KB/s</span>
        </span>
        <span class="hud-time" id="hudTime">00:00 / 00:00</span>
      </div>
      <div class="player-speed-tag" id="playerSpeedTag" hidden></div>
      <div class="player-message" id="playerMessage"></div>
      <div class="player-stage" id="playerStage" hidden><i></i><span id="playerStageText"></span></div>
      <div class="player-loading" id="playerLoading" hidden><span class="spinner"></span></div>
      <div class="landscape-seek-hint" id="landscapeSeekHint" hidden></div>
    </div>
  `
}

function controlsMarkup() {
  return `
    <div class="player-bar">
      <!-- 横屏舞台里的进度条：竖屏靠 <video controls>，横屏把它关了换成这套；竖屏下不显示 -->
      <div class="landscape-progress" id="landscapeProgress">
        <span class="landscape-time" id="landscapeTime">00:00</span>
        <input type="range" class="landscape-seek" id="landscapeSeek" min="0" max="0" step="1" value="0" aria-label="播放进度">
        <span class="landscape-time" id="landscapeDuration">00:00</span>
      </div>
      <div class="player-actions">
        <button type="button" class="float-btn player-cast" id="playerCast" hidden title="投屏到电视" aria-label="投屏到电视">${ICONS.cast || '投屏'}</button>
        <button type="button" class="btn btn-small" id="prevEp">上一集</button>
        <button type="button" class="btn btn-small" id="landscapePlay" hidden title="播放 / 暂停">暂停</button>
        <button type="button" class="btn btn-small" id="nextEp">下一集</button>
        <button type="button" class="btn btn-small btn-ghost" id="playerEpisodes" hidden aria-expanded="false" aria-controls="episodeSection">选集</button>
        <button type="button" class="btn btn-small btn-ghost" id="playerLandscape" hidden title="横屏播放">横屏播放</button>
        <button type="button" class="btn btn-small btn-ghost" id="playerRotateExit" hidden title="退出横屏回到竖屏">退出横屏</button>
        <button type="button" class="btn btn-small btn-ghost" id="skipBtn" aria-expanded="false" aria-controls="skipPanel">片头片尾</button>
        <a class="btn btn-small btn-ghost" id="rawLink" target="_blank" rel="noopener noreferrer" hidden>源地址</a>
      </div>
    </div>

    <div class="skip-panel" id="skipPanel" hidden>
      <span class="skip-info" id="skipInfo">片头未设置 · 片尾未设置</span>
      <div class="skip-actions">
        <button type="button" class="btn btn-small" id="skipIntro">片头设为此处</button>
        <button type="button" class="btn btn-small" id="skipOutro">片尾设为此处</button>
        <label class="skip-auto"><input type="checkbox" id="skipAuto" checked> 自动跳过</label>
        <button type="button" class="btn btn-small btn-ghost" id="skipClear">清除</button>
      </div>
    </div>
  `
}

function episodesMarkup() {
  return `
    <section class="episodes" id="episodeSection" hidden>
      <div class="ep-head">
        <div class="ep-title">
          <h2>选集</h2>
          <p id="epMeta"></p>
        </div>
        <button type="button" class="btn btn-small btn-ghost" id="epOrder">倒序</button>
      </div>
      <div class="ep-grid" id="episodeGrid" data-nav="grid"></div>
    </section>
  `
}

function detailTitleMarkup(group, remarks, favorite) {
  return `
    <div class="detail-title">
      <div class="detail-title-main">
        <h1>${esc(group.title)}</h1>
        <p class="detail-meta" id="detailMeta">${detailMetaBits(group, state.detailMeta)}</p>
        <p class="detail-remarks" id="detailRemarks"${remarks ? '' : ' hidden'}>${esc(remarks)}</p>
      </div>
      <button type="button" class="btn btn-ghost${favorite ? ' is-on' : ''}" id="detailFav">${favorite ? '★ 已收藏' : '☆ 收藏'}</button>
    </div>
  `
}

// 网页端：左播放器、右线路与测速面板，选集在播放器下方。
function webDetailMarkup(view) {
  return `
    <section class="detail">
      <div class="watch-layout">
        <div class="watch-main">
          ${playerMarkup(view.poster, view.overlayLabel, view.overlayNote)}
          ${controlsMarkup()}
          ${detailTitleMarkup(view.group, view.remarks, view.favorite)}
          ${episodesMarkup()}
        </div>
        <aside class="source-panel" id="altSources" aria-label="片源与线路" data-nav="column"></aside>
      </div>
    </section>
  `
}

// 电视端：标题与操作在播放器上方，片源和选集走抽屉，一屏放完。
function tvDetailMarkup(view) {
  const { group } = view
  return `
    <section class="detail">
      <button type="button" class="detail-back" id="detailBack">← 返回</button>

      <div class="detail-stage">
        ${playerMarkup(view.poster, view.overlayLabel, view.overlayNote)}
        ${controlsMarkup()}
      </div>

      <div class="detail-info">
        <div class="detail-poster-wrap">
          ${view.poster
            ? `<img class="detail-poster" src="${escAttr(view.poster)}" alt="" referrerpolicy="no-referrer">`
            : `<span class="detail-poster detail-poster-fallback">${esc(firstChar(group.title))}</span>`}
        </div>
        <div class="detail-copy">
          <p class="detail-kicker">片源聚合</p>
          <div class="detail-title">
            <div class="detail-title-main">
              <h1>${esc(group.title)}</h1>
              <p class="detail-meta" id="detailMeta">${detailMetaBits(group, state.detailMeta)}</p>
              <p class="detail-remarks" id="detailRemarks"${view.remarks ? '' : ' hidden'}>${esc(view.remarks)}</p>
            </div>
          </div>
          <div class="detail-actions" data-nav="row">
            <button type="button" class="btn btn-primary" id="detailPlay">${esc(view.overlayLabel)}</button>
            <button type="button" class="btn btn-ghost${view.favorite ? ' is-on' : ''}" id="detailFav">${view.favorite ? '★ 已收藏' : '☆ 收藏'}</button>
            <button type="button" class="btn btn-ghost" id="detailSourcesBtn">片源</button>
            <button type="button" class="btn btn-ghost" id="detailEpisodesBtn">选集</button>
          </div>
        </div>
      </div>
    </section>

    <aside class="detail-drawer" id="sourceDrawer" hidden>
      <button type="button" class="drawer-scrim" data-close-drawer tabindex="-1" aria-label="关闭片源面板"></button>
      <section class="drawer-panel" role="dialog" aria-modal="true" aria-label="片源与线路">
        <button type="button" class="drawer-close" data-close-drawer aria-label="关闭">×</button>
        <aside class="source-panel" id="altSources" aria-label="片源与线路" data-nav="column">
          <p class="drawer-empty">正在取线路…</p>
        </aside>
      </section>
    </aside>

    <aside class="detail-drawer" id="episodeDrawer" hidden>
      <button type="button" class="drawer-scrim" data-close-drawer tabindex="-1" aria-label="关闭选集"></button>
      <section class="drawer-panel" role="dialog" aria-modal="true" aria-label="选集">
        <button type="button" class="drawer-close" data-close-drawer aria-label="关闭">×</button>
        ${episodesMarkup()}
        <p class="drawer-empty">线路到达后显示选集</p>
      </section>
    </aside>
  `
}

function showDetail(group, meta, options = {}) {
  setTitle(group.title)
  resetOverlayHint()
  state.group = group
  state.detailMeta = meta || state.detailMeta || null
  state.lines = []
  state.lineFailures = []
  state.requestedSources = new Set()
  state.linePending = new Set()
  state.resumeApplied = false
  state.resumePending = false
  state.resumeRecord = findWatch(group) || null
  state.linePicked = false
  state.lineManual = false
  state.autoPlayOnTest = options.keepIntent ? state.autoPlayOnTest : false
  state.tests = {}
  state.testing = new Set()
  resetLineTesting()
  // 同名结果中途换成另一条记录时，用户刚点下的「播放」意图要保留
  state.playIntent = options.keepIntent ? state.playIntent : false
  state.lineIndex = 0
  state.episodeIndex = 0
  state.episodeOrder = 'asc'
  state.lineToken += 1
  state.player.tried = new Set()
  // 上一部片子挂着的长按/HUD/投屏监听都指着已经要换掉的节点，先收掉
  releasePlayerExtras()
  // 上一部片子还停在横屏舞台里的话先退出（收系统栏、去掉旋转类），别把新详情页也转着
  exitLandscapeStage()

  const resume = findWatch(group)
  const overlayLabel = resume
    ? `继续观看 · ${resume.episodeName || '正片'}`
    : shell.tvNative ? '全屏播放' : '开始播放'
  const overlayNote = state.playIntent
    ? '线路到了自动播放，请稍候'
    : state.autoPlayOnTest
      ? '试播成功后直接播放'
      : resume ? '从上次看到的位置继续' : `从 ${group.sources.length} 个片源取线路，试播后自动选最快`
  const poster = posterSrc(group) || metaPosterUrl(state.detailMeta)
  const remarks = group.remarks || (state.detailMeta && state.detailMeta.remarks) || ''

  const favorite = isFavorite(groupKey(group))
  app.innerHTML = tvMode
    ? tvDetailMarkup({ group, poster, overlayLabel, overlayNote, remarks, favorite })
    : webDetailMarkup({ group, poster, overlayLabel, overlayNote, remarks, favorite })

  const overlay = document.getElementById('playerOverlay')
  overlay.style.backgroundImage = poster ? `url("${poster}")` : ''
  overlay.addEventListener('click', playInitial)
  // 长按 2 倍速、投屏、播放 HUD、播放器内选集都挂在这儿；电视壳没有网页播放器，跳过
  if (!tvMode) bindPlayerExtras()

  document.getElementById('detailFav')?.addEventListener('click', () => toggleFavorite(group, true))
  document.getElementById('detailBack')?.addEventListener('click', () => {
    if (history.length > 1) history.back()
    else location.hash = '#/'
  })
  document.getElementById('detailPlay')?.addEventListener('click', () => {
    closeDetailDrawers(false)
    playInitial()
  })
  document.getElementById('detailSourcesBtn')?.addEventListener('click', event => {
    openDetailDrawer('sources', event.currentTarget)
  })
  document.getElementById('detailEpisodesBtn')?.addEventListener('click', event => {
    openDetailDrawer('episodes', event.currentTarget)
  })
  document.querySelectorAll('[data-close-drawer]').forEach(button => {
    button.addEventListener('click', () => closeDetailDrawers())
  })
  document.getElementById('episodeGrid').addEventListener('click', event => {
    if (!event.target.closest('[data-ep]')) return
    closeDetailDrawers(false)
    closeLandscapeEpisodes()
  })

  const video = document.getElementById('mediaVideo')
  video.addEventListener('error', () => {
    if (state.player.playing) failover('视频加载失败')
  })
  video.addEventListener('playing', () => {
    hideLoading()
    setMessage('')
    // 真的出画面了，比任何试播结论都可信：把这条线路标成可播放
    const episode = state.lines[state.lineIndex] && state.lines[state.lineIndex].episodes[state.episodeIndex]
    markLineVerified(episode && episode.url, video.videoHeight)
    updatePlayerStage()
    renderAltSources(state.group)
  })
  video.addEventListener('waiting', updatePlayerStage)
  video.addEventListener('timeupdate', onTimeUpdate)
  video.addEventListener('pause', onTimeUpdate)
  video.addEventListener('ended', () => {
    markProgressDone()
    nextEpisode()
  })

  const frame = document.getElementById('mediaFrame')
  frame.addEventListener('load', () => {
    if (state.player.playing && state.player.kind === 'frame' && frame.src !== 'about:blank') {
      hideLoading()
      setMessage('网页线路，若画面空白或卡住，请换一条线路')
    }
  })

  document.getElementById('altSources').addEventListener('click', event => {
    const retestBtn = event.target.closest('#retestBtn')
    if (retestBtn) {
      if (retestBtn.disabled) return
      state.tests = {}
      resetLineTesting()
      refreshLineViews()
      testLines()
      showToast('正在测全部线路')
      return
    }
    const loadBtn = event.target.closest('[data-load-source]')
    if (loadBtn) {
      const entry = (state.group ? state.group.sources : []).find(item => item.source.id === loadBtn.dataset.loadSource)
      if (!entry) return
      loadBtn.disabled = true
      loadLines(state.group, [entry])
      return
    }
    const lineBtn = event.target.closest('[data-line]')
    if (lineBtn) {
      closeDetailDrawers(false)
      pickAndPlayLine(Number(lineBtn.dataset.line))
    }
  })
  document.getElementById('epOrder').addEventListener('click', () => {
    state.episodeOrder = state.episodeOrder === 'asc' ? 'desc' : 'asc'
    const button = document.getElementById('epOrder')
    if (button) button.textContent = state.episodeOrder === 'asc' ? '倒序' : '正序'
    renderEpisodes()
  })
  document.getElementById('prevEp').addEventListener('click', prevEpisode)
  document.getElementById('nextEp').addEventListener('click', nextEpisode)

  // 手机/平板壳：窗口旁的「横屏播放」把同一个播放窗口原地转 90° 铺满屏幕，视频接着播不重新加载
  const landscapeBtn = document.getElementById('playerLandscape')
  if (landscapeBtn) {
    landscapeBtn.hidden = !shell.available || shell.tvNative
    landscapeBtn.addEventListener('click', () => playLandscape())
  }
  // 横屏舞台里的「退出横屏」：回到详情页竖屏窗口，视频接着播
  const rotateExit = document.getElementById('playerRotateExit')
  if (rotateExit) {
    rotateExit.addEventListener('click', event => {
      event.stopPropagation()
      exitLandscapeStage()
    })
  }
  // 横屏舞台里的「选集」：展开/收起底部（原播放器下方）的选集面板
  const episodesToggle = document.getElementById('playerEpisodes')
  if (episodesToggle) {
    episodesToggle.addEventListener('click', () => {
      const stage = document.getElementById('playerShell')
      if (!stage || !stage.classList.contains('is-landscape')) return
      const open = !stage.classList.contains('episodes-open')
      stage.classList.toggle('episodes-open', open)
      episodesToggle.setAttribute('aria-expanded', String(open))
      if (!open) return
      // 两个面板互斥：展开选集时收掉片头片尾
      const skipPanel = document.getElementById('skipPanel')
      if (skipPanel && !skipPanel.hidden) {
        skipPanel.hidden = true
        skipBtn?.setAttribute('aria-expanded', 'false')
      }
      const active = document.querySelector('#episodeGrid .ep-btn.active')
      if (active && active.scrollIntoView) {
        try { active.scrollIntoView({ block: 'nearest' }) } catch {}
      }
    })
  }

  const skipBtn = document.getElementById('skipBtn')
  skipBtn.addEventListener('click', () => {
    const panel = document.getElementById('skipPanel')
    if (!panel) return
    const open = panel.hidden
    panel.hidden = !open
    skipBtn.setAttribute('aria-expanded', String(open))
    if (open) {
      renderSkipPanel()
      // 横屏舞台里两个面板互斥：展开片头片尾时收掉选集
      const stage = document.getElementById('playerShell')
      if (stage && stage.classList.contains('is-landscape')) {
        stage.classList.remove('episodes-open')
        episodesToggle?.setAttribute('aria-expanded', 'false')
      }
    }
  })
  document.getElementById('skipIntro').addEventListener('click', () => setSkipPoint('intro'))
  document.getElementById('skipOutro').addEventListener('click', () => setSkipPoint('outro'))
  document.getElementById('skipAuto').addEventListener('change', event => {
    state.skip.auto = !!event.target.checked
    persistSkip()
    showToast(state.skip.auto ? '已开启自动跳过' : '已关闭自动跳过')
  })
  document.getElementById('skipClear').addEventListener('click', () => {
    if (!state.group) return
    delete state.skip.points[groupKey(state.group)]
    persistSkip()
    renderSkipPanel()
    showToast('已清除本片的片头片尾')
  })
  renderSkipPanel()

  updateOverlayLabel()
  if (!options.skipLoad) loadLines(group)
}

/* ---------------- 电视端点卡片直接播放 ---------------- */

// 电视上的常规操作是「选中就播」：点卡片不渲染详情页，拿到线路就交给原生播放器全屏起播，
// 选集、换线、收藏都在播放器里完成，列表页一直留在舞台层底下。
//
// - 带片源与影片 ID 的卡片（搜索、分类、观看记录）：只取当前片源，一次请求就起播
// - 只有片名的卡片（首屏精选、收藏）：先全源找到这部片，把各片源的线路一起交给播放器
// - 当前片源的线路都放不了：同一块舞台上升级成全源；还是没有就停在舞台上重试或返回
const DIRECT_SOURCE_LIMIT = 8
const DETAIL_TIMEOUT_MS = 12000
// 全源搜索只等到这部片出现为止；后面的片源在后台继续合并，不拖住起播
const SEARCH_TIMEOUT_MS = 20000
// 线路到了却一直没有可用结论（都慢、都没响应）：等这么久就按默认顺序交给播放器，换源兜底
const LINE_CAP_MS = 6000
const LINE_WAIT_MS = 15000

// 当前这次直通的会话。换成别的对象（或 null）就说明旧会话作废，它挂着的回调全部直接返回。
let direct = null
let directAbort = null
let directTimers = []

function playDirect(title, year, meta) {
  if (!tvMode || !shell.available || !title) return false
  // 从卡片重新点进来是一次全新的尝试，上一轮「放不了」的线路重新算
  state.player.failedLines = new Set()
  startDirect({ title, year, meta: meta || null })
  return true
}

function startDirect(request, note) {
  cancelDirect()
  const session = {
    request,
    stage: null,
    title: request.title,
    poster: metaPosterUrl(request.meta),
    started: false,
    firstLineAt: 0,
    probing: false,
    searchDone: false,
    // 问过的片源里有只给了网页线路的：最后一条都放不了时，失败原因要说准
    webOnly: false
  }
  direct = session

  const group = request.wide ? null : directGroup(request.title, request.year, request.meta)
  const entry = group ? directEntry(group, request.meta) : null
  if (!group || !entry) {
    runWide(session, note)
    return
  }

  session.stage = openTvStage({
    note: note || `正在打开《${group.title}》`,
    poster: posterSrc(group) || session.poster,
    onClose: cancelDirect
  })
  fetchDirectDetail(entry).then(data => {
    if (direct !== session) return
    const lines = data ? directLines(data, entry) : []
    if (!lines.length) {
      // 当前片源没有可播放线路：不回详情页，在同一块舞台上接着去别的片源找
      request.wide = true
      session.webOnly = onlyWebLines(data)
      runWide(session, session.webOnly
        ? '当前片源只有网页线路，正在找其它片源…'
        : '当前片源没有可播放线路，正在找其它片源…')
      return
    }
    session.title = group.title
    resetDirectState(group, request.meta)
    mergeDirectLines(lines, session)
    startNative(session, directTarget(state.lines, group, resumeLineIndex(0)))
  })
}

// 作废当前会话：挂着的搜索、取线路、试播和定时器全部停掉
function cancelDirect() {
  direct = null
  if (directAbort) directAbort.abort()
  directAbort = null
  directTimers.forEach(clearTimeout)
  directTimers = []
  stopMediaTests()
}

function directLater(delay, fn) {
  const timer = setTimeout(() => {
    directTimers = directTimers.filter(item => item !== timer)
    fn()
  }, delay)
  directTimers.push(timer)
}

async function fetchDirectDetail(entry) {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), DETAIL_TIMEOUT_MS)
  try {
    return await getJSON(detailPath(entry), { signal: abort.signal })
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// 全源：先找到这部片，再把各个片源的线路并起来交给播放器。
async function runWide(session, note) {
  const { request } = session
  const { title, year, meta } = request
  const wantedYear = rememberedYear(title, year)
  session.stage = openTvStage({
    note: note || `正在查找《${title}》…`,
    poster: session.poster,
    onClose: cancelDirect
  })

  // 试播要用 hls.js（300 多 KB）：找片的同时就让它下载、编译，线路到了不用再等它
  if (!shell.tvNative) loadHls().catch(() => {})

  const abort = new AbortController()
  directAbort = abort
  let match = null

  // 搜索结果回来一批就看一眼：这部片一出现就去取线路，不等其余片源
  const adopt = items => {
    if (direct !== session) return
    const found = pickDetailMatch(buildGroups(items, title), title, wantedYear)
    if (!found) return
    if (!match) {
      match = found
      beginDirectLines(session, found)
      return
    }
    if (sameDetailTarget(match, found)) {
      match = mergeDetailGroup(match, found)
      state.group = match
      loadDirectLines(match, session, session.linesToken)
      return
    }
    // 同名不同年的那一部（比如以前看过的年份）来得晚：还没起播就换成它，续播才接得上
    if (!session.started && detailMatchScore(found, title, wantedYear) > detailMatchScore(match, title, wantedYear)) {
      match = found
      beginDirectLines(session, found)
    }
  }

  directLater(SEARCH_TIMEOUT_MS, () => {
    if (!match) failDirect(session, '片源里没有找到这部片', '各片源迟迟没有响应，可以重试或换一部')
  })

  const result = await collectItemsProgressive(title, {
    signal: abort.signal,
    onProgress: ({ done, total, items }) => {
      if (direct !== session) return
      adopt(items)
      if (!match) session.stage.note(`正在查找《${title}》… ${done}/${total}`)
    }
  }).catch(() => null)
  if (direct !== session) return
  session.searchDone = true
  state.detailSearchDone = true
  if (!match) {
    const errors = (result && result.errors) || []
    const total = (result && result.total) || 0
    // 多数片源都正常回答了却没有这部片：多半是外部榜单里有、采集站里没有（TMDB 上的欧美综艺就是）。
    // 告诉首页把这张 banner 先收起来，别让每个用户都来点一次才发现放不了。
    if ((total - errors.length) * 2 >= total) announceUnplayable(title, year)
    const unreachable = !!result && errors.length === result.total
    failDirect(session, unreachable ? '片源都没有响应' : '片源里没有找到这部片', unreachable ? errors[0].message : '')
    return
  }
  settleDirect(session)
}

// 首页监听这个事件，把确认没有片源的精选 banner 收起来；别处（收藏卡）触发不会有影响
function announceUnplayable(title, year) {
  window.dispatchEvent(new CustomEvent('tvhub:unplayable', { detail: { title, year } }))
}

// 同一部片在不同片源里年份常对不上（辛普森一家就有 1989 / 2016 / 2024 几种写法）。
// 观看记录和收藏按「片名|年份」存，全源找片时优先认以前看过或收藏过的那个年份，续播和收藏状态才接得上。
function rememberedYear(title, year) {
  const base = baseTitle(title)
  if (!base) return year
  const known = state.watch.find(record => baseTitle(record.title) === base) ||
    state.favorites.find(record => baseTitle(record.title) === base)
  return (known && known.year) || year
}

function beginDirectLines(session, group) {
  // 中途换成另一部同名片时，旧片源还在路上的取线路请求靠这个序号作废
  session.linesToken = (session.linesToken || 0) + 1
  resetDirectState(group, session.request.meta)
  session.title = group.title
  session.poster = posterSrc(group) || session.poster
  session.stage.note(`正在取《${group.title}》的播放线路…`)
  loadDirectLines(group, session, session.linesToken)
  // 找到了这部片却一直取不到线路（片源都不响应）：别让用户对着转圈干等
  directLater(LINE_WAIT_MS, () => {
    if (!state.lines.length) failDirect(session, '没有取到播放地址', '各片源都没有响应，可以重试或换一部')
  })
}

// 向还没问过的片源取线路。一条线路都还没有时保持最多 8 个请求在飞、取完接着往后问；
// 已经有线路了就只在 8 个片源以内补齐，不为后面几十个源白等。
function loadDirectLines(group, session, token) {
  if (direct !== session || token !== session.linesToken) return
  const rest = group.sources.filter(entry => !state.requestedSources.has(entry.source.id))
  const room = state.lines.length
    ? DIRECT_SOURCE_LIMIT - state.requestedSources.size
    : DIRECT_SOURCE_LIMIT - state.linePending.size
  for (const entry of rest.slice(0, Math.max(0, room))) {
    state.requestedSources.add(entry.source.id)
    state.linePending.add(entry.source.id)
    fetchDirectDetail(entry)
      .then(data => {
        if (direct !== session || token !== session.linesToken) return
        const lines = data ? directLines(data, entry) : []
        if (onlyWebLines(data)) session.webOnly = true
        if (lines.length) mergeDirectLines(lines, session)
      })
      .finally(() => {
        if (direct !== session || token !== session.linesToken) return
        state.linePending.delete(entry.source.id)
        loadDirectLines(group, session, token)
        settleDirect(session)
      })
  }
}

// 多个片源常指向同一家上游：首集地址和集数都一样的线路只留一条
function directLineKey(line) {
  return String((line.episodes[0] && line.episodes[0].url) || '') + '|' + line.episodes.length
}

function mergeDirectLines(fresh, session) {
  const seen = new Set(state.lines.map(directLineKey))
  const added = []
  for (const line of fresh) {
    const key = directLineKey(line)
    if (seen.has(key)) continue
    seen.add(key)
    added.push(line)
  }
  if (!added.length) return
  state.lines = state.lines.concat(added)
  if (!session.started) rankDirectLines()
  if (!session.firstLineAt) {
    session.firstLineAt = Date.now()
    directLater(LINE_CAP_MS, () => settleDirect(session))
  }
  ensureDirectProbes(session)
}

// 试播通过的排前面、确定失败的沉底，其余按线路评分：起播前的默认顺序和播放器的线路面板都按它。
// 起播后不再排：原生播放页按下标记线路，重排会让两边的下标对不上。
function rankDirectLines() {
  const order = new Map(state.lines.map((line, index) => [line, index]))
  state.lines.sort((a, b) =>
    lineTestRank(b) - lineTestRank(a) ||
    lineScore(b) - lineScore(a) ||
    order.get(a) - order.get(b))
}

// 播放前先试播：试出第一条活着的就起播，不用对着几条死线路一条条等它超时。
// 只确认到子清单（见 probeMedia 的 manifestOnly）：分片几 MB，等它比用户愿意等的时间还长。
function ensureDirectProbes(session) {
  if (session.probing || direct !== session) return
  session.probing = true
  state.lineTesting = true

  const worker = async index => {
    while (direct === session) {
      // 起播后只留一路继续试，给正片让带宽；结论留给换源时排顺序
      if (session.started && index > 0) return
      const targets = lineTestTargets(state.lines, {
        activeIndex: state.lineIndex,
        tested: state.tests,
        testing: state.testing
      })
      if (!targets.length) return
      const target = targets[0]
      const started = performance.now()
      state.testing.add(target.url)
      let result = null
      let failure = null
      try {
        result = await probeMedia(target.url, state.testToken, target.sourceId, { manifestOnly: true })
      } catch (error) {
        failure = error
      }
      state.testing.delete(target.url)
      if (direct !== session) return
      // 被「停止试播」打断的不算结论，否则好好的线路会被记成放不了
      if (failure && failure.message === '已取消') return
      state.testedCount += 1
      state.tests[target.url] = failure
        ? {
          ok: false,
          soft: !!failure.soft,
          ms: Math.round(performance.now() - started),
          height: 0,
          reason: failure.message || '无法播放',
          at: Date.now()
        }
        : {
          ok: true,
          ms: Math.max(1, Math.round(result.ms || performance.now() - started)),
          height: Number(result.height) || 0,
          probeOnly: !!result.probeOnly,
          at: Date.now()
        }
      settleDirect(session)
    }
  }

  Promise.all([worker(0), worker(1)]).finally(() => {
    if (direct !== session) return
    session.probing = false
    state.lineTesting = false
  })
}

// 线路或试播结论每变一次就判断一次：能不能起播、该起哪一条，还是已经可以判定失败。
function settleDirect(session) {
  if (direct !== session || session.started) return

  if (!state.lines.length) {
    // 能问的片源都问完了还是没有线路，搜索也结束了（不会有新的片源再来）
    if (!state.linePending.size && session.searchDone) {
      failDirect(session, '没有取到播放地址', session.webOnly
        ? '片源只提供网页播放页，原生播放器无法播放，可以重试或换一部'
        : '找到的片源都没有给出可播放的线路，可以重试')
    }
    return
  }

  rankDirectLines()
  const capped = Date.now() - session.firstLineAt >= LINE_CAP_MS
  const record = state.resumeRecord
  let target = null

  if (record) {
    // 上次看的那条线路到了就直接续播，不让别的源抢播后丢掉集数和进度
    const index = resumeLineIndex(-1)
    if (index >= 0) target = directTarget(state.lines, state.group, index)
    else if (capped) target = directTarget(state.lines, state.group, usableLineIndex())
  } else {
    const ok = state.lines.findIndex(line => {
      const test = lineTest(line)
      return !!test && test.ok
    })
    if (ok >= 0) target = directTarget(state.lines, state.group, ok)
    else if (capped) target = directTarget(state.lines, state.group, usableLineIndex())
  }
  if (target) startNative(session, target)
}

// 第一条没被真机判过「放不了」的线路（列表已经排好：可用 → 没结论 → 放不了）
function usableLineIndex() {
  const index = state.lines.findIndex(line => !state.player.failedLines.has(lineKey(line)))
  return index >= 0 ? index : 0
}

// 有观看记录就优先回到记录里的那条线路；找不到就退回调用方选好的线路
function resumeLineIndex(fallback) {
  const record = state.resumeRecord
  if (!record) return fallback
  let index = state.lines.findIndex(line => line.sourceId === record.sourceId && line.lineName === record.lineName)
  if (index < 0) index = state.lines.findIndex(line => line.sourceId === record.sourceId)
  return index >= 0 && !state.player.failedLines.has(lineKey(state.lines[index])) ? index : fallback
}

function startNative(session, target) {
  session.started = true
  playEpisode(target.lineIndex, target.episodeIndex, { resumeTime: target.resumeTime })
  // playEpisode 会先清掉上一次的原生状态，标记要放在它之后
  state.directPlay = true
}

// 所有办法都试过了：停在舞台上让用户重试或返回，不回详情页
function failDirect(session, reason, detail) {
  const { title, poster, request } = session
  cancelDirect()
  openTvStage({ poster, onClose: cancelDirect }).fail({
    title: `《${title}》`,
    reason,
    detail,
    onRetry: () => startDirect(request)
  })
}

// 直通没有 showDetail 那一步：把进详情页时会重置的线路状态在这里一并清干净
function resetDirectState(group, meta) {
  state.pendingGroup = null
  state.pendingMeta = null
  state.group = group
  state.detailMeta = meta || null
  state.detailQuery = { title: group.title, year: group.year || '' }
  state.detailSearchDone = true
  state.lines = []
  state.lineFailures = []
  state.requestedSources = new Set()
  state.linePending = new Set()
  state.resumeApplied = true
  state.resumePending = false
  state.resumeRecord = findWatch(group)
  state.linePicked = true
  state.lineManual = true
  state.autoPlayOnTest = false
  state.playIntent = false
  state.tests = {}
  state.testing = new Set()
  state.lineTesting = false
  state.testedCount = 0
  state.lineIndex = 0
  state.episodeIndex = 0
  state.episodeOrder = 'asc'
  state.lineToken += 1
  state.routeToken += 1
  state.player.tried = new Set()
}

// 只保留能直接交给原生播放器的线路（m3u8 / mp4）；按页面同一套评分排序，m3u8/HTTPS 排前面。
// 网页线路要放进 iframe 才放得了，壳里没有这一层：混进来只会停在等待层。
function directLines(data, entry) {
  const raw = data && Array.isArray(data.lines) ? data.lines : []
  return raw
    .filter(line => lineIsDirect(line))
    .map(line => ({
      sourceId: entry.source.id,
      sourceName: entry.source.name,
      lineName: line.name || '线路',
      episodes: line.episodes,
      priority: entry.source.priority || 99
    }))
    .sort((a, b) => lineScore(b) - lineScore(a))
}

// 片源给了线路，却没有一条能直接播的（只有网页线路，或地址都无效）
function onlyWebLines(data) {
  const raw = data && Array.isArray(data.lines) ? data.lines : []
  return raw.length > 0 && !raw.some(line => lineIsDirect(line))
}

function directGroup(title, year, meta) {
  if (meta && meta.group && Array.isArray(meta.group.sources) && meta.group.sources.length) return meta.group
  const entry = directMetaEntry(meta)
  if (!entry) return null
  return buildGroups([entry], title || entry.item.name)[0] || null
}

function directMetaEntry(meta) {
  if (!meta || !meta.itemId) return null
  const source = state.sources.find(item => item.id === meta.sourceId) ||
    (meta.sourceUrl
      ? { id: meta.sourceId, name: meta.sourceName || '自定义片源', url: meta.sourceUrl, custom: true, priority: 99 }
      : null)
  if (!source) return null
  return {
    source,
    item: {
      id: meta.itemId,
      name: meta.title || '',
      year: meta.year || '',
      pic: meta.poster || '',
      type: meta.type || '',
      area: meta.area || '',
      remarks: meta.remarks || '',
      episodes: Number(meta.episodes) || 1,
      lines: Number(meta.lines) || 1
    }
  }
}

function directEntry(group, meta) {
  const sourceId = meta && meta.sourceId
  if (sourceId) {
    const hit = group.sources.find(entry => entry.source.id === sourceId)
    if (hit) return hit
  }
  const itemId = meta && meta.itemId
  if (itemId) {
    const hit = group.sources.find(entry => entry.item && entry.item.id === itemId)
    if (hit) return hit
  }
  return group.primary || group.sources[0] || null
}

// preferred 是选好的线路。有观看记录就回到记录里的那一集和进度，没有就从第一部正片开始。
function directTarget(lines, group, preferred) {
  const lineIndex = Math.min(Math.max(0, preferred), lines.length - 1)
  const record = findWatch(group)
  if (!record) return { lineIndex, episodeIndex: 0, resumeTime: 0 }

  const episodes = lines[lineIndex].episodes
  const number = episodeNumber(record.episodeName)
  let episodeIndex = number != null ? episodes.findIndex(episode => episodeNumber(episode.name) === number) : -1
  if (episodeIndex < 0) episodeIndex = episodes.findIndex(episode => episode.name === record.episodeName)
  if (episodeIndex < 0) episodeIndex = Math.min(record.episodeIndex || 0, episodes.length - 1)

  // 记录里这一集的播放地址和接下来要放的那一集一致，就用秒级进度；否则退回整片时间
  const wanted = lines[lineIndex].episodes[episodeIndex]
  const sameEpisode = wanted && record.episodeUrl && String(record.episodeUrl) === String(wanted.url)
  return {
    lineIndex,
    episodeIndex: Math.max(0, episodeIndex),
    resumeTime: (sameEpisode ? Number(record.episodeTime) || 0 : 0) || record.time || 0
  }
}

// 当前片源的线路真机都放不了：升级成全源去找别的片源；已经是全源就停在舞台上重试
setDirectFailoverHandler(({ reason }) => {
  const session = direct
  if (!session) return
  if (session.request.wide) {
    failDirect(session, '所有线路都无法播放', reason)
    return
  }
  session.request.wide = true
  startDirect(session.request, '当前片源的线路都放不了，正在找其它片源…')
})

// 用户退出原生播放页：这次直通结束，后台还在跑的搜索、取线路和试播一并停掉
onShellEvent(event => {
  if (!event || event.type !== 'player' || event.event !== 'closed') return
  // 已经开始播下一部了，这是上一轮残留的事件
  if (state.player.native) return
  cancelDirect()
})

// 舞台层盖着的时候列表页不会跳转；真有路由变化（比如从详情路由退回）就当作取消
window.addEventListener('hashchange', () => {
  cancelDirect()
  closeTvStage()
})

// 电视端（浏览器 ?tv=1、没有壳）详情页找源期间的等待画面：暗场 + 模糊海报 + 转圈 + 一行文字。
// 壳里点卡片走上面的直通播放，同一套视觉在 ./tv-stage.js 里。
function loadingStageMarkup(title, poster, note, textId) {
  return `
    ${poster ? `<img class="tv-direct-poster" src="${escAttr(poster)}" alt="" referrerpolicy="no-referrer">` : ''}
    <div class="tv-direct-copy">
      <span class="spinner"></span>
      <p${textId ? ` id="${textId}"` : ''}>${esc(note)}</p>
    </div>
  `
}
