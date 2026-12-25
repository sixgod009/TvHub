// 首页（TMDB banner + 精选 + 继续观看 + 分类/排行网格）。
import { state } from '../lib/store.js'
import { activeSourceGroup, activeSourceGroupId, activeSourceGroupName, activeSources, recordInActiveGroup, setActiveSourceGroup } from '../lib/source-groups.js'
import { app, ICONS, setTitle, showToast } from '../lib/ui.js'
import { esc, escAttr, firstChar, timeAgo } from '../lib/text.js'
import { enabledSources, getJSON, imageUrl } from '../lib/api.js'
import { fetchBrowsePage, fetchSourceClasses, browseCard, browseKey, openBrowseCard } from '../lib/catalog.js'
import { CATEGORIES, categoryForBoard } from '../lib/categories.js'
import { openTitle, resumeMeta } from '../lib/nav.js'
import { tvMode } from '../lib/tv.js'
import { shell, onShellEvent } from '../lib/shell.js'

export { renderHome }

// 首页：TMDB 横版剧照 banner + 精选横排 + 分类 tab 切换网格。
const FEATURED_LIMIT = 6
const FEATURED_INTERVAL_MS = 6500
let homeSourceId = ''
let homeTabCategories = CATEGORIES
let homeToken = 0
let homeAutoplay = null
let homeActiveIndex = 0
let homeCopyTimer = 0
let heroArtFront = 'heroArt'
// 首屏当前的精选清单；焦点进出精选条的处理函数只挂一次，要从这里拿最新的一份
let homeFeaturedItems = []

// 电视端：焦点在轮播条上左右移动时实时切换大图（Apple TV 行为），焦点离开轮播条后恢复自动轮播。
//
// 监听挂在 #app 上、整个页面只挂一次：收起没片源的 banner 后精选条会原地重铺，挂在 track 上会越挂越多。
// 也不能写 track.onfocusin：Chromium 里挂在上层元素上的 onfocusin / onfocusout 不会因子元素获得焦点而触发，
// 大图就成了自顾自轮播、OK 放的却不是画面上那一部。
app.addEventListener('focusin', event => {
  if (!tvMode) return
  const card = event.target.closest && event.target.closest('.home-featured-track [data-featured]')
  if (!card) return
  const index = Number(card.dataset.featured)
  if (!homeFeaturedItems[index]) return
  stopHomeAutoplay()
  selectFeatured(homeFeaturedItems, index, homeToken)
})

app.addEventListener('focusout', event => {
  if (!tvMode) return
  const track = event.target.closest && event.target.closest('.home-featured-track')
  // 焦点只是在条内换了一张卡，不算离开
  if (!track || track.contains(event.relatedTarget)) return
  startHomeAutoplay(homeFeaturedItems, homeToken)
})

const TMDB_IMAGE = /^https:\/\/image\.tmdb\.org\/t\/p\//

// 内置 TMDB 横图走 CDN 直连；本地片库图片仍走壳里的 /api/img。
function featuredImage(item, art) {
  return art && item.imageDirect ? art : imageUrl(art, item.sourceId)
}

// 首屏清单是打进 APK 的，片源却天天变。点进去确认「片源里没有这部片」的先收起来一阵子，
// 不用等发新版；到期再放回来重试。
const FEATURED_DEAD_KEY = 'tvhub:featured-dead:v1'
const FEATURED_DEAD_TTL = 7 * 24 * 60 * 60 * 1000

function readDeadFeatured() {
  try {
    const value = JSON.parse(localStorage.getItem(FEATURED_DEAD_KEY) || '{}')
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

function featuredKey(title, year) {
  return String(title || '') + '|' + String(year || '')
}

// direct：电视壳直连 TMDB 图片 CDN；网页的 CSP 不放行 TMDB 域名，要改走 /api/img
function configFeatured(direct) {
  const list = state.config && state.config.featured
  if (!Array.isArray(list)) return []
  const dead = readDeadFeatured()
  return list
    .filter(item => item && item.title && item.backdrop && TMDB_IMAGE.test(item.backdrop))
    .filter(item => {
      const at = Number(dead[featuredKey(item.title, item.year)])
      return !at || Date.now() - at >= FEATURED_DEAD_TTL
    })
    .slice(0, FEATURED_LIMIT)
    .map(item => Object.assign({}, item, { imageDirect: !!direct }))
}

// 点精选卡进去（电视壳里直通播放，网页里进详情页），确认片源里没有这部片（detail.js 派发）：记下来并重铺首屏。
// 只动清单里的片，收藏卡片不受影响。
window.addEventListener('tvhub:unplayable', event => {
  const { title, year } = (event && event.detail) || {}
  if (!title) return
  const list = (state.config && state.config.featured) || []
  if (!Array.isArray(list)) return
  const dead = readDeadFeatured()
  // 顺手清掉已经不在清单里的旧记录
  const kept = {}
  for (const item of list) {
    const key = featuredKey(item.title, item.year)
    if (dead[key]) kept[key] = dead[key]
  }
  kept[featuredKey(title, year)] = Date.now()
  try {
    localStorage.setItem(FEATURED_DEAD_KEY, JSON.stringify(kept))
  } catch {}
  if (!document.getElementById('homeFeatured')) return
  loadHomeFeatured(homeToken)
})

function hideFeatured(myToken) {
  if (myToken !== homeToken) return
  const featured = document.getElementById('homeFeatured')
  if (featured) {
    featured.hidden = true
    featured.classList.remove('is-loading')
  }
  document.body.classList.add('home-no-hero')
}

function renderHome() {
  stopHomeAutoplay()
  clearTimeout(homeCopyTimer)
  homeActiveIndex = 0
  heroArtFront = 'heroArt'
  const myToken = ++homeToken
  setTitle('')
  // 电视端先用骨架撑住首屏；真实横图没拿到时才退回普通页头。
  // 电视壳里点卡片直接起播，首屏按钮也就不叫「查看片源」了
  const directPlay = tvMode && shell.available
  const showSkeleton = shell.available
  document.body.classList.toggle('home-no-hero', !showSkeleton)
  app.innerHTML = `
    <section class="home-page" id="homePage">
      <div class="home-featured${showSkeleton ? ' is-loading' : ''}" id="homeFeatured"${showSkeleton ? '' : ' hidden'}>
        <div class="home-hero" id="homeHero">
          <div class="home-hero-art is-visible" id="heroArt" aria-hidden="true"></div>
          <div class="home-hero-art" id="heroArtAlt" aria-hidden="true"></div>
          <div class="home-hero-scrim" id="heroScrim" role="button" tabindex="0" data-tv-autofocus data-tv-no-scroll aria-label="${directPlay ? '播放当前精选' : '查看当前精选片源'}"></div>
          <div class="home-hero-copy">
            <h1 class="home-hero-title" id="heroTitle"></h1>
            <p class="home-hero-meta" id="heroMeta"></p>
            <button type="button" class="home-hero-btn" id="heroAction">${directPlay ? '播放' : '查看片源'}</button>
          </div>
          <div class="home-featured-track" id="featuredTrack" role="tablist" aria-label="精选" data-nav="row"></div>
          <div class="home-hero-skeleton" aria-hidden="true">
            <div class="hero-loading">
              <span class="hero-loading-text">正在加载首页内容…</span>
              <span class="hero-loading-bar"><i></i></span>
            </div>
            <div class="hero-skeleton-track"><i></i><i></i><i></i><i></i><i></i><i></i></div>
          </div>
        </div>
      </div>
      <div class="home-resume" id="homeResume" hidden></div>
      <div class="home-library" id="homeLibrary">
        <div class="home-source-bar" id="homeSourceBar">
          <label class="home-source-group">首页接口组
            <select id="homeSourceGroup" aria-label="选择首页搜索和片库接口组">
              <option value="all"${state.activeSourceGroupId === 'all' ? ' selected' : ''}>全部已启用接口</option>
              ${state.sourceGroups.map(group => `<option value="${escAttr(group.id)}"${state.activeSourceGroupId === group.id ? ' selected' : ''}>${esc(group.name)}</option>`).join('')}
            </select>
          </label>
          <label class="home-source-group">首页接口
            <select id="homeSourceMode" aria-label="按分组汇总或选择单个接口">
              <option value="">按分组汇总</option>
              ${activeSources(enabledSources()).map(source => `<option value="${escAttr(source.id)}"${homeSourceId === source.id ? ' selected' : ''}>${esc(source.name)} · 单接口分类</option>`).join('')}
            </select>
          </label>
        </div>
        <div class="home-tabs-bar">
          <button type="button" class="home-tabs-arrow" id="homeTabsPrev" aria-label="向左滚动分类" aria-controls="homeTabs" hidden>${ICONS.arrow}</button>
          <div class="browse-tabs" id="homeTabs" role="tablist" aria-label="分类与排行" data-nav="row"></div>
          <button type="button" class="home-tabs-arrow" id="homeTabsNext" aria-label="向右滚动分类" aria-controls="homeTabs" hidden>${ICONS.arrow}</button>
        </div>
        <div class="board-grid home-grid" id="homeGrid" data-nav="grid"></div>
        <div class="board-foot" id="homeGridFoot"></div>
      </div>
    </section>
  `

  if (state.sourcesError) setTimeout(() => showToast(state.sourcesError), 300)
  renderResumeShelf()
  loadHomeFeatured(myToken)
  bindHomeLibrary(myToken)
}

// 观看记录：本地记录铺成和下面分类网格同一套列数的海报网格，只占一行，
// 多出来的记录去「我的片匣」看；海报底边叠进度条、角上叠集数，单击从上次位置续播。
// 数据都在本机，同步渲染，不依赖任何接口。
let homeResumeFit = null
let homeResumeStamp = ''

function watchStamp() {
  return JSON.stringify([
    activeSourceGroupId(),
    state.watch.map(record => record && [record.key, record.episodeName, Math.round((record.progress || 0) * 20)])
  ])
}

function renderResumeShelf() {
  const box = document.getElementById('homeResume')
  if (!box || !box.isConnected) return
  if (homeResumeFit) {
    window.removeEventListener('resize', homeResumeFit)
    homeResumeFit = null
  }
  // 观看记录跟着接口组走：选了分组只铺该组的记录，切组后这一行自动换成新组的内容
  const group = activeSourceGroup()
  const watch = (state.watch || [])
    .map((record, index) => ({ record, index }))
    .filter(item => item.record && item.record.title && recordInActiveGroup(item.record))
    .slice(0, 12)
  homeResumeStamp = watchStamp()
  if (!watch.length) {
    box.hidden = true
    box.innerHTML = ''
    return
  }
  box.hidden = false
  box.innerHTML = `
    <section class="shelf resume-shelf">
      <div class="shelf-head">
        <h2>观看记录</h2>
        <span class="shelf-scope">${esc(group ? activeSourceGroupName() : '全部接口')}</span>
        <a class="shelf-more" href="#/library">更多</a>
      </div>
      <div class="board-grid home-grid resume-grid" data-nav="grid">
        ${watch.map(item => resumeCard(item.record, item.index)).join('')}
      </div>
    </section>
  `

  const grid = box.querySelector('.resume-grid')
  // auto-fill 的列数只由容器宽度决定：按列数裁掉多余卡片，首页永远只有一行
  const fitOneRow = () => {
    if (!grid || !grid.isConnected) return
    const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length
    Array.from(grid.children).forEach((card, index) => {
      card.style.display = index >= cols ? 'none' : ''
    })
  }
  fitOneRow()
  homeResumeFit = fitOneRow
  window.addEventListener('resize', fitOneRow)

  // 用赋值而不是 addEventListener：这一行退出播放器后会重铺，不能每次都再挂一个监听
  box.onclick = event => {
    const card = event.target.closest('[data-resume-index]')
    if (!card) return
    const record = state.watch[Number(card.dataset.resumeIndex)]
    if (record) openTitle(record.title, record.year, resumeMeta(record))
  }
}

// 原生播放页退出后观看记录多半变了（新看了一集、看完了一部）：回到首页时把这一行重铺。
// 卡片带 data-tv-key，重铺后焦点按「哪部片」找回，不按会变的集数文案。
onShellEvent(event => {
  if (!event || event.type !== 'player' || event.event !== 'closed') return
  if ((location.hash && location.hash !== '#/') || !document.getElementById('homeResume')) return
  if (watchStamp() === homeResumeStamp) return
  renderResumeShelf()
})

function resumeCard(record, index) {
  const percent = Math.round(Math.min(1, Math.max(0, record.progress || 0)) * 100)
  const ep = record.episodeName || (record.episodeIndex > 0 ? `第 ${record.episodeIndex + 1} 集` : '')
  const meta = [percent ? `看到 ${percent}%` : '未开始', timeAgo(record.updatedAt)].filter(Boolean).join(' · ')
  const image = record.poster ? imageUrl(record.poster, record.sourceId) : ''
  return `
    <button type="button" class="shelf-card resume-card" data-resume-index="${index}" data-tv-key="watch:${escAttr(record.key || '')}" style="animation-delay:${Math.min(index * 40, 320)}ms" aria-label="继续观看《${escAttr(record.title)}》${ep}">
      <span class="shelf-poster">
        <span class="shelf-fallback">${esc(firstChar(record.title))}</span>
        ${image ? `<img src="${escAttr(image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
        ${ep ? `<span class="shelf-tag">${esc(ep)}</span>` : ''}
        <span class="resume-progress"><span style="width:${percent}%"></span></span>
      </span>
      <span class="shelf-name">${esc(record.title)}</span>
      <span class="shelf-meta">${esc(meta)}</span>
    </button>
  `
}

// 分类 tab：点哪个分类，下面整片网格切换成该分类；滚到底自动取下一页
// （与片库同口径）。每个分类已取页数留在缓存里，切回来保留结果和位置。
const HOME_GRID_LIMIT = 48
let homeCategoryToken = 0
let homeMoreObserver = null
const homeCategoryCache = new Map()
const homeBoardCache = new Map()

// 按整行宽度判断，避免箭头本身占位导致窗口变宽后仍然显示。
function updateHomeTabArrows() {
  const tabs = document.getElementById('homeTabs')
  if (!tabs || tvMode) return
  const prev = document.getElementById('homeTabsPrev')
  const next = document.getElementById('homeTabsNext')
  const fits = tabs.scrollWidth <= tabs.parentElement.clientWidth
  if (prev.hidden !== fits) prev.hidden = next.hidden = fits
  if (fits) return
  prev.disabled = tabs.scrollLeft <= 1
  next.disabled = tabs.scrollLeft + tabs.clientWidth >= tabs.scrollWidth - 1
}

if (!tvMode) window.addEventListener('resize', updateHomeTabArrows)

function bindHomeTabScroll(tabs) {
  const pageBy = direction => tabs.scrollBy({
    left: direction * tabs.clientWidth * 0.8,
    behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
  })
  document.getElementById('homeTabsPrev').onclick = () => pageBy(-1)
  document.getElementById('homeTabsNext').onclick = () => pageBy(1)
  tabs.addEventListener('scroll', updateHomeTabArrows, { passive: true })

  // 触屏、触控板横滑交给浏览器。普通滚轮在分类栏两端仍能上下滚动页面。
  tabs.addEventListener('wheel', event => {
    if (event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY || tabs.scrollWidth <= tabs.clientWidth) return
    const before = tabs.scrollLeft
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? tabs.clientWidth : 1
    tabs.scrollLeft += event.deltaY * unit
    if (tabs.scrollLeft !== before) event.preventDefault()
  }, { passive: false })

  // 只在拖动超过阈值后由分类栏捕获指针，松开时不会点到手下的分类按钮。
  let drag = null
  tabs.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse' || event.button !== 0 || tabs.scrollWidth <= tabs.clientWidth) return
    drag = { id: event.pointerId, x: event.clientX, left: tabs.scrollLeft }
  })
  tabs.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return
    const distance = drag.x - event.clientX
    if (!tabs.hasPointerCapture(drag.id)) {
      if (Math.abs(distance) < 5) return
      tabs.setPointerCapture(drag.id)
      tabs.classList.add('is-dragging')
    }
    tabs.scrollLeft = drag.left + distance
  })
  const endDrag = event => {
    if (!drag || event.pointerId !== drag.id) return
    drag = null
    tabs.classList.remove('is-dragging')
  }
  tabs.addEventListener('pointerup', endDrag)
  tabs.addEventListener('pointercancel', endDrag)
  tabs.addEventListener('lostpointercapture', endDrag)
  tabs.addEventListener('pointerleave', endDrag)
}

function bindHomeLibrary(myToken) {
  const tabs = document.getElementById('homeTabs')
  const grid = document.getElementById('homeGrid')
  if (!tabs || !grid) return
  if (!tvMode) bindHomeTabScroll(tabs)

  document.getElementById('homeSourceGroup')?.addEventListener('change', event => {
    setActiveSourceGroup(event.target.value)
    homeCategoryCache.clear()
    homeBoardCache.clear()
    homeSourceId = ''
    const mode = document.getElementById('homeSourceMode')
    if (mode) mode.innerHTML = `<option value="">按分组汇总</option>${activeSources(enabledSources()).map(source => `<option value="${escAttr(source.id)}">${esc(source.name)} · 单接口分类</option>`).join('')}`
    renderResumeShelf()
    void setHomeSourceMode('', myToken)
    loadHomeFeatured(myToken)
  })

  document.getElementById('homeSourceMode')?.addEventListener('change', event => {
    homeSourceId = event.target.value
    homeCategoryCache.clear()
    homeBoardCache.clear()
    loadHomeFeatured(myToken)
    void setHomeSourceMode(homeSourceId, myToken)
  })

  tabs.addEventListener('click', event => {
    const tab = event.target.closest('.browse-tab')
    if (!tab) return
    // 点击边缘露出一部分的分类时，只滚动分类栏，不改变页面的纵向位置。
    if (!tvMode && tabs.scrollWidth > tabs.clientWidth) {
      const view = tabs.getBoundingClientRect()
      const rect = tab.getBoundingClientRect()
      if (rect.left < view.left) tabs.scrollLeft += rect.left - view.left
      else if (rect.right > view.right) tabs.scrollLeft += rect.right - view.right
    }
    if (tab.classList.contains('is-active')) return
    if (tab.dataset.board) switchHomeBoard(tab.dataset.board, myToken)
    else switchHomeCategory(tab.dataset.category, myToken)
  })
  grid.addEventListener('click', event => {
    const browse = event.target.closest('[data-browse-title]')
    if (browse) {
      openBrowseCard(browse)
      return
    }
    openBoardCard(event.target.closest('[data-board-title]'))
  })

  void setHomeSourceMode(homeSourceId, myToken)
}

async function setHomeSourceMode(sourceId, myToken) {
  const tabs = document.getElementById('homeTabs')
  if (!tabs) return
  homeCategoryToken += 1
  if (homeMoreObserver) {
    homeMoreObserver.disconnect()
    homeMoreObserver = null
  }
  const grid = document.getElementById('homeGrid')
  const foot = document.getElementById('homeGridFoot')
  if (grid) grid.innerHTML = ''
  if (foot) foot.innerHTML = ''
  let categories = CATEGORIES
  if (sourceId) {
    const source = activeSources(enabledSources()).find(item => item.id === sourceId)
    if (!source) {
      homeSourceId = ''
      sourceId = ''
      const mode = document.getElementById('homeSourceMode')
      if (mode) mode.value = ''
    } else {
      tabs.innerHTML = '<span class="board-loading"><span class="spinner"></span>读取接口分类…</span>'
      updateHomeTabArrows()
      try {
        const classes = await fetchSourceClasses(source)
        // 已经离开首页（切去「我的」等）就别再碰旧页面，等回来时 renderHome 会重新跑一遍
        if (myToken !== homeToken || homeSourceId !== sourceId || !tabs.isConnected) return
        categories = [
          { id: 'latest', title: '推荐 / 最新', nativeType: '' },
          ...classes.map(item => ({ id: 'native:' + item.id, title: item.name, nativeType: item.id }))
        ]
      } catch (error) {
        if (myToken !== homeToken || homeSourceId !== sourceId || !tabs.isConnected) return
        categories = [{ id: 'latest', title: '推荐 / 最新', nativeType: '' }]
        // 把壳/接口给的具体原因带出来（请求超时、网络请求失败、片源数据格式异常…），
        // 只提示一句「读取接口分类失败」用户没法判断是源挂了还是等太久了
        const reason = error && error.message ? String(error.message).slice(0, 40) : ''
        showToast(reason ? `读取接口分类失败（${reason}），先显示推荐 / 最新` : '读取接口分类失败，先显示推荐 / 最新')
      }
    }
  }
  if (myToken !== homeToken) return
  homeTabCategories = categories
  tabs.innerHTML = categories.map((category, index) => `<button type="button" class="browse-tab${index === 0 ? ' is-active' : ''}" role="tab" aria-selected="${index === 0}" data-category="${escAttr(category.id)}">${esc(category.title)}</button>`).join('') +
    (!sourceId ? `<span class="tab-sep" aria-hidden="true"></span><span class="tab-group" aria-hidden="true">排行</span>${CATEGORIES.filter(category => category.board).map(category => `<button type="button" class="browse-tab" role="tab" aria-selected="false" data-board="${category.board}" title="${escAttr(category.boardLabel + '（' + category.title + '榜单）')}">${esc(category.boardLabel)}</button>`).join('')}` : '')
  tabs.scrollLeft = 0
  updateHomeTabArrows()
  switchHomeCategory(categories[0]?.id || 'movie', myToken)
  if (!sourceId) prefetchHomeCategories()
}

// 网络空闲时把其余分类的第一页悄悄取回来写缓存：下次打开或切 tab 直接命中，
// 不用对着一屏骨架等。两个 worker 并发够快，又不会把带宽全占满。
let homePrefetching = false
let homePrefetched = false
function prefetchHomeCategories() {
  if (!tvMode || homePrefetching || homePrefetched) return
  homePrefetching = true
  homePrefetched = true
  const queue = homeTabCategories.filter(category => category.id !== activeHomeCategory())
  const worker = async () => {
    while (queue.length) {
      if (!document.getElementById('homeGrid')) return
      const category = queue.shift()
      // 预取只是顺手缓存，不能因为某个源挂住就拖住其余分类：12 秒拿不到就放弃这一页
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 12000)
      try {
        await fetchBrowsePage(category.id, 1, { signal: controller.signal })
      } catch {}
      clearTimeout(timer)
      await new Promise(resolve => setTimeout(resolve, 300))
    }
  }
  const run = () => {
    Promise.all([worker(), worker()]).finally(() => {
      homePrefetching = false
    })
  }
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 5000 })
  else setTimeout(run, 3000)
}

function activeHomeCategory() {
  return document.querySelector('#homeTabs [data-category].is-active')?.dataset.category || ''
}

function homeCacheKey(kind, value) {
  const sourceIds = activeSources(enabledSources()).map(source => source.id).join('|')
  return `${sourceIds}::single:${homeSourceId}::${kind}:${value}`
}

// 分类 tab 和排行 tab 共用一个选中态：同一时间只有一组生效
function setHomeTabActive(kind, value) {
  const tabs = document.getElementById('homeTabs')
  if (!tabs) return
  tabs.querySelectorAll('[data-category]').forEach(tab => {
    const active = kind === 'category' && tab.dataset.category === value
    tab.classList.toggle('is-active', active)
    tab.setAttribute('aria-selected', String(active))
  })
  tabs.querySelectorAll('[data-board]').forEach(tab => {
    const active = kind === 'board' && tab.dataset.board === value
    tab.classList.toggle('is-active', active)
    tab.setAttribute('aria-selected', String(active))
  })
}

function openBoardCard(card) {
  if (!card) return
  // 电视上的榜单来自本地片库，卡片带着片源与影片 ID：和分类网格一样直接起播，不用再全源找
  openTitle(card.dataset.boardTitle, card.dataset.boardYear, {
    title: card.dataset.boardTitle,
    year: card.dataset.boardYear,
    poster: card.dataset.boardPoster,
    rate: Number(card.dataset.boardRate) || 0,
    type: card.dataset.boardType,
    area: card.dataset.boardArea,
    remarks: card.dataset.boardRemarks,
    sourceId: card.dataset.boardSource,
    sourceName: card.dataset.boardSourceName,
    sourceUrl: card.dataset.boardSourceUrl,
    itemId: card.dataset.boardId
  })
}

function switchHomeCategory(categoryId, myToken) {
  const category = homeTabCategories.find(item => item.id === categoryId) || homeTabCategories[0] || CATEGORIES[0]
  const tabs = document.getElementById('homeTabs')
  const grid = document.getElementById('homeGrid')
  const foot = document.getElementById('homeGridFoot')
  if (!tabs || !grid || !foot) return

  setHomeTabActive('category', category.id)

  if (homeMoreObserver) {
    homeMoreObserver.disconnect()
    homeMoreObserver = null
  }
  const token = ++homeCategoryToken

  const cacheKey = homeCacheKey('category', category.id)
  let entry = homeCategoryCache.get(cacheKey)
  // 上次加载失败留下的空条目（items 为空且 hasMore=false）：丢掉重建，
  // 否则复用时 loadNext 会被 hasMore=false 直接挡掉，返回首页后网格永远停在空白/骨架。
  if (entry && !entry.items.length && !entry.hasMore) {
    homeCategoryCache.delete(cacheKey)
    entry = null
  }
  if (!entry) {
    entry = { items: [], page: 0, hasMore: true, loading: false, seen: new Set(), error: '' }
    homeCategoryCache.set(cacheKey, entry)
  } else if (entry.loading) {
    // 上一次取数属于已经离开的页面（token 已失效，回来时不会再写 DOM）：松掉占用，让本次重新拉取
    entry.loading = false
  }

  const fresh = () => {
    if (token !== homeCategoryToken || myToken !== homeToken || !grid.isConnected) return false
    return true
  }
  const renderGrid = () => {
    grid.innerHTML = entry.items.length
      ? entry.items.map((item, index) => browseCard(item, index)).join('')
      : `<div class="empty board-empty"><p>${esc(entry.error || '暂时没有内容。')}</p></div>`
  }
  const renderFoot = () => {
    if (entry.loading) foot.innerHTML = '<span class="board-loading"><span class="spinner"></span>加载更多…</span>'
    else if (!entry.hasMore) foot.innerHTML = entry.items.length ? '<span class="board-done">已经到底了</span>' : ''
    else foot.innerHTML = '<button type="button" class="btn btn-small" id="homeMore">加载更多</button>'
    document.getElementById('homeMore')?.addEventListener('click', loadNext)
  }

  // 一页要并发问 8 个源，谁先回来谁先上屏：命中缓存的源几乎瞬间返回，
  // 不能因为剩下一个慢源就让整页停在骨架上。后面回来的源再增量补卡片。
  const loadNext = async () => {
    if (entry.loading || !entry.hasMore || !fresh()) return
    entry.loading = true
    renderFoot()
    const pageKeys = new Set()
    const pending = []
    let scheduled = false

    const flush = () => {
      scheduled = false
      if (!pending.length || !fresh()) return
      const batch = pending.splice(0, pending.length)
      const firstPage = entry.items.length === 0
      const start = entry.items.length
      // 骨架可能已经被遥控器选中：替换前先把焦点位置记下来，换完接到同位置的卡片上
      const focusIndex = captureSkeletonFocus(grid)
      entry.items = entry.items.concat(batch)
      batch.forEach(item => entry.seen.add(browseKey(item)))
      // 首屏骨架只是占位，真实卡片回来后要整体替换，不能追加在骨架后面
      if (firstPage) grid.innerHTML = ''
      grid.insertAdjacentHTML('beforeend', batch.map((item, index) => browseCard(item, start + index)).join(''))
      restoreSkeletonFocus(grid, focusIndex)
    }

    const onPartial = merged => {
      if (!fresh()) return
      for (const item of merged) {
        if (pageKeys.size >= HOME_GRID_LIMIT) break
        const key = browseKey(item)
        if (entry.seen.has(key) || pageKeys.has(key)) continue
        pageKeys.add(key)
        pending.push(item)
      }
      if (!pending.length || scheduled) return
      // 同一帧里几个源一起回来的合并成一次 DOM 写入，别一张一张往里塞
      scheduled = true
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flush)
      else queueMicrotask(flush)
    }

    try {
      const requestCategory = category.nativeType ? 'native' : category.id
      const data = await fetchBrowsePage(requestCategory, entry.page + 1, { onPartial, sourceId: homeSourceId || undefined, typeId: category.nativeType })
      // 已经离开这个页面（切 tab / 去「我的」再回来）：旧请求不能再改共享缓存，新页面会自己重拉
      if (!fresh()) return
      onPartial(data.items)
      flush()
      entry.page += 1
      entry.hasMore = !!data.hasMore
      if (!entry.items.length) renderGrid()
      entry.loading = false
      renderFoot()
      // 内容变长后重新观察，短页留在视口里也能继续触发下一页
      if (homeMoreObserver) {
        homeMoreObserver.unobserve(foot)
        homeMoreObserver.observe(foot)
      }
    } catch (error) {
      if (!fresh()) return
      entry.loading = false
      entry.hasMore = false
      // 首屏骨架不是真实内容；网络失败时换回空态，别让电视一直停在假海报上
      if (!entry.items.length) {
        const reason = error && error.message ? `：${String(error.message).slice(0, 40)}` : ''
        entry.error = `加载失败${reason}`
        renderGrid()
      }
      renderFoot()
    }
  }

  if (entry.items.length || entry.loading) {
    renderGrid()
    renderFoot()
    if (entry.hasMore && !entry.loading) loadNext()
  } else {
    grid.innerHTML = Array.from({ length: 12 }, (_, index) => `<span class="skeleton-poster" tabindex="0" data-skeleton="1" aria-disabled="true" aria-label="加载中" style="animation-delay:${index * 40}ms"></span>`).join('')
    foot.innerHTML = ''
    loadNext()
  }

  if (typeof IntersectionObserver !== 'undefined') {
    homeMoreObserver = new IntersectionObserver(entries => {
      if (entries.some(item => item.isIntersecting)) loadNext()
    }, { rootMargin: '400px 0px' })
    homeMoreObserver.observe(foot)
  }
}

// 排行 tab：取榜单第一页铺进同一个网格。完整榜单页已经删掉，这里就是榜单的入口。
function switchHomeBoard(boardId, myToken) {
  const category = categoryForBoard(boardId)
  const grid = document.getElementById('homeGrid')
  const foot = document.getElementById('homeGridFoot')
  if (!category || !grid || !foot) return

  setHomeTabActive('board', boardId)
  if (homeMoreObserver) {
    homeMoreObserver.disconnect()
    homeMoreObserver = null
  }
  const token = ++homeCategoryToken
  const fresh = () => token === homeCategoryToken && myToken === homeToken && grid.isConnected

  const renderItems = items => {
    const focusIndex = captureSkeletonFocus(grid)
    grid.innerHTML = items.length
      ? items.map((item, index) => boardCard(item, index)).join('')
      : '<div class="empty board-empty"><p>这个榜单暂时没有内容。</p></div>'
    foot.innerHTML = ''
    restoreSkeletonFocus(grid, focusIndex)
  }

  const boardCacheKey = homeCacheKey('board', boardId)
  const cached = homeBoardCache.get(boardCacheKey)
  if (cached) {
    renderItems(cached.items)
    return
  }

  grid.innerHTML = boardSkeleton(12)
  foot.innerHTML = ''

  ;(async () => {
    let items = []
    if (!shell.available) {
      if (!activeSourceGroup()) {
        try {
          const data = await getJSON('/api/board?board=' + encodeURIComponent(boardId) + '&page=1&size=60')
          items = Array.isArray(data.items) ? data.items : []
        } catch {}
      }
    }
    if (!items.length) {
      const data = await fetchBrowseFallback(category.id)
      items = localCardItems(data.items, 60)
    }
    if (!fresh()) return
    homeBoardCache.set(boardCacheKey, { items })
    renderItems(items)
  })().catch(error => {
    if (!fresh()) return
    grid.innerHTML = `<div class="empty board-empty"><p>${esc(error.message || '榜单加载失败')}</p></div>`
    foot.innerHTML = ''
  })
}

// 榜单、Banner 在电视上不能依赖 Worker：Worker 域名直连会被 DNS 污染。
// 本地片库接口已经能直连采集站，这里用首页分类的取数结果做兜底。
function fetchBrowseFallback(categoryId, page = 1, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 12000)
  return fetchBrowsePage(categoryId, page, { signal: controller.signal, sourceId: options.sourceId })
    .catch(() => ({ items: [] }))
    .then(data => {
      clearTimeout(timer)
      return data
    })
}

function localCardItems(items, limit) {
  const seen = new Set()
  const list = []
  for (const item of items || []) {
    if (!item || !item.name || !item.pic) continue
    const key = browseKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    list.push({
      title: item.name,
      cover: item.pic,
      backdrop: item.pic,
      year: item.year,
      genres: item.type,
      area: item.area,
      episodes: item.remarks,
      sourceId: item.sourceId,
      sourceName: item.sourceName,
      sourceUrl: item.sourceUrl,
      itemId: item.id
    })
    if (list.length >= limit) break
  }
  return list
}

async function loadHomeFeatured(myToken) {
  let picked = []
  const groupId = state.activeSourceGroupId
  const selectedSourceId = homeSourceId
  const fresh = () => myToken === homeToken && groupId === state.activeSourceGroupId && selectedSourceId === homeSourceId
  const scopedToGroup = !!activeSourceGroup() || !!homeSourceId
  // 首屏统一用精选清单（npm run tmdb:featured 生成，逐部到片源里验证过搜得到、取得到播放线路）。
  // 线上榜单只看热度，TMDB 综艺榜上的「美国好声音」这类采集站里没有的片也会占一张 banner。
  // 电视壳的清单随内置配置在启动时加载；手机壳与网页端按 /api/config 读取，
  // 这样手机首页也能拿到 TMDB 精选，而不是只剩片库兜底。
  const direct = tvMode && shell.available
  if (!scopedToGroup && !direct && !(state.config && Array.isArray(state.config.featured))) {
    try {
      const data = await getJSON('/api/config')
      if (data && Array.isArray(data.featured)) state.config = data
    } catch {}
  }
  if (!fresh()) return
  if (!scopedToGroup) picked = configFeatured(direct)

  // 清单拿不到（比如线上还是旧版 Worker、没有这个字段）才退回线上榜单
  if (!scopedToGroup && !picked.length && !direct) {
    try {
      const data = await getJSON('/api/discover')
       if (!fresh()) return
      if (data.provider === 'tmdb') {
        for (const section of data.sections || []) {
          for (const item of section.items || []) {
            if (!item || !item.backdrop || !item.title) continue
            if (picked.some(row => row.title === item.title)) continue
            picked.push(Object.assign({}, item, { imageDirect: true }))
            if (picked.length >= FEATURED_LIMIT) break
          }
          if (picked.length >= FEATURED_LIMIT) break
        }
      }
    } catch {}
  }
  if (!fresh()) return

  if (!picked.length) {
    const data = await fetchBrowseFallback('movie', 1, { sourceId: homeSourceId || undefined })
    if (!fresh()) return
    picked = localCardItems(data.items, FEATURED_LIMIT)
  }
  if (!picked.length) {
    hideFeatured(myToken)
    return
  }

  const featured = document.getElementById('homeFeatured')
  const track = document.getElementById('featuredTrack')
  if (!featured || !track || !track.isConnected) return
  // 标题、简介和缩略卡直接上屏，横图交给浏览器在后台加载（背景图加载完自然出现）：
  // 以前这里要 await 首图预加载，TMDB 横图走 /api/img 慢的时候要卡满 5 秒兜底超时，整块横幅一直停在骨架上

  track.style.setProperty('--featured-cols', String(picked.length))
  track.innerHTML = picked.map((item, index) => featuredCard(item, index)).join('')
  homeFeaturedItems = picked
  // 用赋值而不是 addEventListener：收起没片源的 banner 后会原地重铺，不能每次都再挂一个监听
  track.onclick = event => {
    const card = event.target.closest('[data-featured]')
    if (!card) return
    const index = Number(card.dataset.featured)
    const item = picked[index]
    if (!item) return
    if (tvMode) {
      // 电视端焦点移到哪张卡大图就已经切到哪张，OK 直接开播，不再「先选中再点一次」
      stopHomeAutoplay()
      selectFeatured(picked, index, myToken)
      openFeatured(item)
      return
    }
    if (index === homeActiveIndex) {
      stopHomeAutoplay()
      openFeatured(item)
      return
    }
    selectFeatured(picked, index, myToken)
    startHomeAutoplay(picked, myToken)
  }
  const scrim = document.getElementById('heroScrim')
  if (scrim) {
    scrim.onclick = () => document.getElementById('heroAction')?.click()
    scrim.onkeydown = event => {
      // 电视模式下遥控器的 OK 已经被 tv.js 统一转成 click（大图是 role=button），
      // 这里再点一次等于起播两回：第一回刚发出的搜索全被取消，又原样重发一轮
      if (tvMode) return
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      document.getElementById('heroAction')?.click()
    }
  }
  selectFeatured(picked, 0, myToken, false)
  featured.hidden = false
  featured.classList.remove('is-loading')
  document.body.classList.remove('home-no-hero')
  startHomeAutoplay(picked, myToken)
}

function openFeatured(item) {
  openTitle(item.title, item.year, {
    title: item.title,
    year: item.year,
    poster: item.cover,
    rate: item.rate,
    type: item.genres,
    area: item.area,
    sourceId: item.sourceId,
    sourceName: item.sourceName,
    sourceUrl: item.sourceUrl,
    itemId: item.itemId
  })
}

function featuredCard(item, index) {
  const art = item.backdrop || item.cover
  return `
    <button type="button" class="featured-card${index === 0 ? ' is-active' : ''}" role="tab" aria-selected="${index === 0}" data-featured="${index}" aria-label="${escAttr(item.title)}">
      <span class="featured-banner">
        ${art ? `<img src="${escAttr(featuredImage(item, art))}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : `<span>${esc(firstChar(item.title))}</span>`}
        <span class="featured-progress" aria-hidden="true"></span>
      </span>
    </button>
  `
}

function stopHomeAutoplay() {
  if (homeAutoplay) clearInterval(homeAutoplay)
  homeAutoplay = null
  document.getElementById('featuredTrack')?.classList.remove('is-autoplaying')
}

function startHomeAutoplay(items, myToken) {
  stopHomeAutoplay()
  const track = document.getElementById('featuredTrack')
  if (!track || items.length < 2 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  track.style.setProperty('--featured-interval', `${FEATURED_INTERVAL_MS}ms`)
  track.classList.add('is-autoplaying')
  homeAutoplay = setInterval(() => {
    if (myToken !== homeToken || !document.getElementById('homeFeatured')) {
      stopHomeAutoplay()
      return
    }
    if (document.hidden) return
    selectFeatured(items, (homeActiveIndex + 1) % items.length, myToken)
  }, FEATURED_INTERVAL_MS)
}

function setHeroArt(url, animate) {
  const front = document.getElementById(heroArtFront)
  const backId = heroArtFront === 'heroArt' ? 'heroArtAlt' : 'heroArt'
  const back = document.getElementById(backId)
  if (!front || !back) return

  const image = url ? `url(${JSON.stringify(url)})` : ''
  if (!animate) {
    front.style.backgroundImage = image
    front.classList.add('is-visible')
    back.style.backgroundImage = ''
    back.classList.remove('is-visible')
    return
  }

  back.style.backgroundImage = image
  back.classList.add('is-visible')
  front.classList.remove('is-visible')
  heroArtFront = backId
}

// 壳里的 /api/img 没命中缓存时先回占位图、后台下完再通知：大图是背景图不是 <img>，得自己再指一次
if (typeof window !== 'undefined') window.addEventListener('tvhub:image-ready', event => {
  const target = event.detail
  if (!target) return
  const front = document.getElementById(heroArtFront)
  if (!front) return
  const match = /^url\("?(.+?)"?\)$/.exec(front.style.backgroundImage || '')
  if (!match) return
  try {
    const url = new URL(match[1], location.href)
    if (url.pathname !== '/api/img' || url.searchParams.get('u') !== target) return
    url.searchParams.set('_', String(Date.now()))
    front.style.backgroundImage = `url(${JSON.stringify(url.pathname + url.search)})`
  } catch {}
})

function setHeroCopy(item, animate, myToken) {
  const copy = document.querySelector('.home-hero-copy')
  const title = document.getElementById('heroTitle')
  const meta = document.getElementById('heroMeta')
  const action = document.getElementById('heroAction')
  if (!copy || !title || !meta || !action) return

  // OK 放的必须是「当前选中的这一部」，所以立刻换，不等文案淡出走完：
  // 连着换卡再按 OK 时，慢半拍的按钮不能把要放的片带回上一部
  if (myToken === homeToken) action.onclick = () => openFeatured(item)
  const update = () => {
    if (myToken !== homeToken || !copy.isConnected) return
    title.textContent = item.title
    meta.textContent = [item.year, item.rate ? `★ ${item.rate.toFixed(1)}` : '', item.kind === 'tv' ? '剧集' : '电影']
      .filter(Boolean).join(' · ')
    copy.classList.remove('is-changing')
  }

  clearTimeout(homeCopyTimer)
  if (!animate) {
    update()
    return
  }
  copy.classList.add('is-changing')
  homeCopyTimer = setTimeout(update, 220)
}

function selectFeatured(items, activeIndex, myToken = homeToken, animate = true) {
  const item = items[activeIndex]
  if (!item) return
  if (activeIndex === homeActiveIndex && animate) return
  homeActiveIndex = activeIndex

  const art = item.backdrop || item.cover
  setHeroArt(art ? featuredImage(item, art) : '', animate)
  setHeroCopy(item, animate, myToken)

  const track = document.getElementById('featuredTrack')
  track?.querySelectorAll('.featured-card').forEach(card => {
    const active = card.dataset.featured === String(activeIndex)
    card.classList.toggle('is-active', active)
    card.setAttribute('aria-selected', String(active))
  })
  const activeCard = track?.querySelector(`[data-featured="${activeIndex}"]`)
  if (track && activeCard && track.scrollWidth > track.clientWidth) {
    const left = track.scrollLeft + activeCard.getBoundingClientRect().left - track.getBoundingClientRect().left
      - (track.clientWidth - activeCard.clientWidth) / 2
    track.scrollTo({ left, behavior: animate ? 'smooth' : 'auto' })
  }
}

/* ---------------- 榜单卡片 ---------------- */

function boardCard(item, index) {
  const referer = /^https:\/\/img\d*\.doubanio\.com\//i.test(item.cover || '') ? 'douban' : ''
  const cover = item.cover ? imageUrl(item.cover, referer) : ''
  const meta = [item.year, item.area || item.genres].filter(Boolean).join(' · ')
  const rank = Number(item.rank) || index + 1
  const tag = item.episodes || (item.kind === 'tv' ? '剧集' : '电影')
  return `
    <button type="button" class="shelf-card board-card" data-board-title="${escAttr(item.title)}" data-board-year="${escAttr(item.year || '')}" data-board-poster="${escAttr(item.cover || '')}" data-board-rate="${escAttr(item.rate || '')}" data-board-type="${escAttr(item.genres || '')}" data-board-area="${escAttr(item.area || '')}" data-board-remarks="${escAttr(item.episodes || '')}" data-board-source="${escAttr(item.sourceId || '')}" data-board-source-name="${escAttr(item.sourceName || '')}" data-board-source-url="${escAttr(item.sourceUrl || '')}" data-board-id="${escAttr(item.itemId || '')}" style="animation-delay:${Math.min((index % 20) * 30, 300)}ms" aria-label="在片源里找《${escAttr(item.title)}》">
      <span class="shelf-poster">
        <span class="shelf-fallback">${esc(firstChar(item.title))}</span>
        ${cover ? `<img src="${escAttr(cover)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
        <b class="shelf-rank">${rank}</b>
        ${item.rate ? `<b class="shelf-rate">${item.rate.toFixed(1)}</b>` : ''}
        <span class="shelf-tag">${esc(tag)}</span>
      </span>
      <span class="shelf-name">${esc(item.title)}</span>
      <span class="shelf-meta">${esc(meta || '年份未知')}</span>
    </button>
  `
}

function boardSkeleton(count) {
  return Array.from({ length: count }, (_, index) => (
    `<span class="skeleton-poster board-skeleton" tabindex="0" data-skeleton="1" aria-disabled="true" aria-label="加载中" style="animation-delay:${index * 40}ms"></span>`
  )).join('')
}

// 骨架也能被遥控器选中翻页：加载中不该把用户锁在上方，只能点「不能播」。
// 真实内容回来时把焦点接到同位置的卡片上，否则元素被替换后焦点会掉回顶部。
function captureSkeletonFocus(container) {
  const active = document.activeElement
  if (!active || !active.classList || !active.classList.contains('skeleton-poster')) return -1
  return Array.prototype.indexOf.call(container.children, active)
}

function restoreSkeletonFocus(container, index) {
  if (index < 0) return
  const active = document.activeElement
  // 加载期间用户可能把焦点移到 tab 或上方 hero 上了，这时别抢回来；
  // 只有焦点还停在骨架（或骨架被替换后掉到 body）才往真卡片上接。
  if (active && active !== document.body && !(active.classList && active.classList.contains('skeleton-poster'))) return
  const target = container.children[Math.min(index, container.children.length - 1)]
  if (target && target.focus) target.focus({ preventScroll: true })
}
