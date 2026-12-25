// 入口：初始化本地数据、加载片源、路由分发和全局事件。
import { state, STORAGE, readList, readSkip } from './lib/store.js'
import { isRecord, safeDecode } from './lib/text.js'
import { loadSources } from './lib/source-list.js'
import { renderHome } from './views/home.js'
import { initTv, tvMode } from './lib/tv.js'
import { setDirectPlayHandler } from './lib/nav.js'
import { shell } from './lib/shell.js'
import { openTvStage, closeTvStage } from './views/tv-stage.js'

// 首页启动只加载它自己用得到的模块：详情/播放器、搜索、片库、设置这些按需再拉。
// 安卓 WebView 里每个模块都是一个单独的文件请求、还要逐个解析，首屏少拉十几万字节的 JS 起得更快。
const VIEW_LOADERS = {
  search: () => import('./views/search.js'),
  detail: () => import('./views/detail.js'),
  library: () => import('./views/library.js'),
  sources: () => import('./views/sources.js')
}
const viewModules = new Map()
const loadedViews = new Map()
let routeSeq = 0

// 返回值永远是 Promise：已加载过的也返回当初那个 Promise，不能一会儿返回 Promise 一会儿返回模块对象，
// 否则第二次点「我的」「设置」时调用方 .then 直接报错，页面停在原地不动。
function loadView(name) {
  const cached = viewModules.get(name)
  if (cached) return cached
  const task = VIEW_LOADERS[name]().then(mod => {
    loadedViews.set(name, mod)
    return mod
  })
  viewModules.set(name, task)
  return task
}

// 详情/播放器模块还没加载过，就既没有播放器要停、也没有进度要落盘
function activeDetail() {
  return loadedViews.get('detail') || null
}

function stopActivePlayer() {
  const mod = activeDetail()
  if (mod) mod.stopPlayer()
}

function flushProgress() {
  const mod = activeDetail()
  if (mod) mod.flushProgress()
}

function goSearch(keyword) {
  loadView('search').then(mod => mod.goSearch(keyword)).catch(() => {})
}

function openTvHeaderSearch(initial, onSubmit) {
  import('./lib/tv-search.js')
    .then(mod => mod.openTvSearch({ initial, onSubmit }))
    .catch(() => {})
}

// 电视端点卡片直连播放器；网页端保持原来的详情页流程。
let directPending = null
setDirectPlayHandler((title, year, meta) => {
  if (!tvMode || !shell.available || !title) return false
  const token = {}
  directPending = token
  // 详情模块是懒加载的：先同步盖上等待层。冷启动第一次按 OK 时模块还没下载完，
  // 如果不先盖住，紧接着按下的方向键/OK 会穿透到首页卡片，焦点也会丢在原卡片上。
  openTvStage({
    note: `正在打开《${title}》`,
    onClose: () => { if (directPending === token) directPending = null }
  })
  // 直连模块按需加载，加载完立刻由它接管舞台和取线路
  loadView('detail').then(mod => {
    if (directPending !== token) return
    directPending = null
    if (!mod.playDirect(title, year, meta)) closeTvStage()
  }).catch(() => {
    if (directPending !== token) return
    directPending = null
    closeTvStage()
  })
  return true
})

async function init() {
  initTv()
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual'
  state.favorites = readList(STORAGE.favorites, isRecord)
  state.watch = readList(STORAGE.watch, isRecord)
  state.history = readList(STORAGE.history, item => typeof item === 'string').slice(0, 8)
  state.skip = readSkip()
  bindGlobal()
  await loadSources()
  route()
  // 到这里首屏已经画出来。壳在等这一声：等不到就说明脚本没跑起来，它会给出提示
  shell.booted()
}

function route() {
  const seq = ++routeSeq
  const raw = location.hash.replace(/^#/, '') || '/'
  const [pathPart, queryPart] = raw.split('?')
  const parts = pathPart.split('/').filter(Boolean).map(safeDecode)
  const view = parts[0] || 'home'
  const nav = view === 'library' ? 'library'
    : view === 'sources' ? 'sources'
    : 'home'

  // 顶部搜索框是全站唯一入口：搜索结果页回填当前关键词，其他页面清空
  const globalKeyword = document.getElementById('globalKeyword')
  if (globalKeyword) globalKeyword.value = view === 'search' ? parts[1] || '' : ''

  state.currentRoute = location.hash

  if (view !== 'detail') {
    state.pendingMeta = null
    if (state.detailAbort) {
      state.detailAbort.abort()
      state.detailAbort = null
    }
  }

  document.body.classList.toggle('is-detail', view === 'detail')
  document.body.classList.toggle('is-home', !parts.length)
  document.body.classList.remove('home-no-hero')
  document.body.classList.remove('drawer-open')

  document.querySelectorAll('.nav a, .header-icon').forEach(link => {
    link.classList.toggle('active', link.dataset.nav === nav)
  })

  const tab = view === 'search' ? 'search'
    : view === 'library' || view === 'sources' ? 'library'
    : 'home'
  document.querySelectorAll('.tabbar [data-tab]').forEach(item => {
    const active = item.dataset.tab === tab
    item.classList.toggle('active', active)
    if (active) item.setAttribute('aria-current', 'page')
    else item.removeAttribute('aria-current')
  })

  stopActivePlayer()

  const canRestore = view === 'search' || view === 'library'
  const restore = canRestore && state.listScrollHash === location.hash ? state.listScroll : null
  if (restore == null) window.scrollTo({ top: 0, behavior: 'instant' })

  // 异步加载的视图：加载期间又切了路由（seq 变了）就放弃渲染，避免旧页面盖掉新页面
  const renderLater = (name, render) => {
    loadView(name).then(mod => {
      if (seq !== routeSeq) return
      render(mod)
    }).catch(() => {})
  }

  if (!parts.length) return renderHome()
  if (view === 'search') {
    renderLater('search', mod => {
      mod.renderSearch(parts[1] || '')
      if (restore != null) {
        state.listScrollHash = ''
        requestAnimationFrame(() => window.scrollTo({ top: restore, behavior: 'instant' }))
      }
    })
    return
  }
  if (view === 'detail') {
    renderLater('detail', mod => mod.renderDetailRoute(parts[1] || '', new URLSearchParams(queryPart || '').get('year') || ''))
    return
  }
  // 分类页和榜单页都已经并进首页（分类 tab + 排行 tab），旧入口统一回首页
  if (view === 'browse' || view === 'discover' || view === 'board') {
    location.replace('#/')
    return
  }
  if (view === 'library') {
    renderLater('library', mod => {
      mod.renderLibrary()
      if (restore != null) {
        state.listScrollHash = ''
        requestAnimationFrame(() => window.scrollTo({ top: restore, behavior: 'instant' }))
      }
    })
    return
  }
  if (view === 'sources') {
    renderLater('sources', mod => mod.renderSources())
    return
  }
  return renderHome()
}

function bindGlobal() {
  window.addEventListener('hashchange', route)

  // 壳里的海报接口：缓存命中直接回真图；没命中先回一张透明占位图，后台下完后壳会调 __tvhubImageReady。
  // 收到通知把页面上用到这张原图的 <img> 带个时间戳参数重新指一次，这次直接命中壳内缓存出真图。
  window.__tvhubImageReady = target => {
    if (!target) return
    document.querySelectorAll('img[src*="/api/img"]').forEach(img => {
      try {
        const url = new URL(img.getAttribute('src'), location.href)
        if (url.searchParams.get('u') !== target) return
        url.searchParams.set('_', String(Date.now()))
        img.setAttribute('src', url.pathname + url.search)
      } catch {}
    })
    // 大图背景不是 <img>，交给首页模块自己判断要不要换
    window.dispatchEvent(new CustomEvent('tvhub:image-ready', { detail: target }))
  }

  // 海报加载失败时移除 img，露出模板里的首字占位。
  // 用文档级捕获监听代替内联 onerror，CSP 才能把 script-src 收到 'self'。
  document.addEventListener('error', event => {
    const target = event.target
    if (target && target.tagName === 'IMG') target.remove()
  }, true)

  const header = document.querySelector('.site-header')
  const onScroll = () => header && header.classList.toggle('is-scrolled', window.scrollY > 8)
  window.addEventListener('scroll', onScroll, { passive: true })
  onScroll()

  const globalForm = document.getElementById('globalSearch')
  const globalKeyword = document.getElementById('globalKeyword')
  // 手机上顶栏还要放设置齿轮，搜索框变窄，占位文案跟着收短，免得被截成半个词
  if (globalKeyword) {
    const syncPlaceholder = () => {
      const width = window.innerWidth
      globalKeyword.placeholder = width <= 380 ? '搜片名'
        : width <= 640 ? '片名或剧名'
        : '片名、剧名或演员'
    }
    syncPlaceholder()
    window.addEventListener('resize', syncPlaceholder)
  }
  if (globalForm) {
    // 电视没有物理键盘：顶栏搜索框只是入口，按 OK 交给壳的原生输入框
    const onSubmit = value => goSearch(value)
    const openTvHeaderSearchHere = () => {
      openTvHeaderSearch(globalKeyword ? globalKeyword.value : '', onSubmit)
    }
    globalForm.addEventListener('submit', event => {
      event.preventDefault()
      if (tvMode) {
        openTvHeaderSearchHere()
        return
      }
      goSearch(globalKeyword ? globalKeyword.value : '')
    })
    if (tvMode && globalKeyword) {
      // readonly 防止 WebView 自己抢着弹软键盘；真正的输入走原生对话框
      globalKeyword.setAttribute('readonly', 'readonly')
      globalKeyword.setAttribute('inputmode', 'none')
      globalForm.addEventListener('click', event => {
        event.preventDefault()
        openTvHeaderSearchHere()
      })
    }
  }

  const focusSearchInput = () => {
    window.scrollTo({ top: 0, behavior: 'smooth' })
    if (!globalKeyword) return
    globalKeyword.focus()
    globalKeyword.select()
  }

  const tabSearch = document.getElementById('tabSearch')
  if (tabSearch) {
    tabSearch.addEventListener('click', focusSearchInput)
  }

  window.addEventListener('pagehide', flushProgress)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushProgress()
  })
}

init()