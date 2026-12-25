// TV 模式：1080p/4K 大屏布局 + 遥控器方向键焦点导航。
// 只在 ?tv=1 或壳注入 UA 标记时启用；普通网页不会加载任何焦点拦截逻辑。

export { tvMode, initTv, focusFirst, pushTvLayer, popTvLayer, groupStep }

const TV_UA = /TvHubTV|Android TV|Google TV|SmartTV|AFT[A-Z0-9]/i
// 长按方向键时系统的重复率大约 20~50ms 一次，这个间隔决定焦点真正走多快。
// 太小会一次跨好几格，太大会显得不跟手；110ms 约等于每秒 9 格。
const REPEAT_GAP_MS = 110
// 同一行的判定容差（px）；网格里卡片高度一致，12px 足够吸收小数误差。
const GROUP_ROW_EPS = 12
// 首次进入页面时优先落焦的元素（按优先级从高到低，不是 DOM 顺序）。
const PREFERRED = ['#playerOverlay', '.poster-card', '.shelf-card', '.resume-card', '.ep-btn', '.sp-row', '.player-actions .btn', '.detail-actions .btn']
const SELECTOR = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])'
const DIRECTIONS = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down'
}

const tvMode = detectTv()
const navDebug = detectNavDebug()

let focusTimer = 0
let observer = null
// 记住每个路由最后一次落焦的元素，返回列表时回到原来那张卡片。
const focusMemory = new Map()
// 返回键层级：详情抽屉、搜索输入层都按打开顺序入栈，物理返回键从后往前关。
const layers = []
// 可聚焦元素缓存：只在 DOM 结构/样式变化时重建，避免每次按键全量 getComputedStyle。
let poolCache = null
let poolDirty = true
// 长按节流：同一方向连续重复时按 REPEAT_GAP_MS 限速，换方向立即响应。
let lastMoveKey = ''
let lastMoveAt = 0
let debugLayer = null

function detectTv() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false
  if (window.__TVHUB_TV__ === true) return true
  try {
    const value = new URLSearchParams(location.search).get('tv')
    if (value === '1') return true
    if (value === '0') return false
  } catch {}
  return TV_UA.test(navigator.userAgent || '')
}

// ?navdebug=1 或 localStorage 置 tvhub:navdebug=1 时，把候选框/当前焦点/下一目标画出来。
function detectNavDebug() {
  if (typeof window === 'undefined') return false
  try {
    if (new URLSearchParams(location.search).get('navdebug') === '1') return true
    return localStorage.getItem('tvhub:navdebug') === '1'
  } catch {
    return false
  }
}

// 页面（详情抽屉、搜索输入层）把「我这一层能被返回键关掉」注册进来。
// 后注册的先响应，返回键永远先关最上面那一层。
function pushTvLayer(close) {
  if (typeof close !== 'function' || layers.includes(close)) return
  layers.push(close)
}

function popTvLayer(close) {
  const index = layers.indexOf(close)
  if (index >= 0) layers.splice(index, 1)
}

function initTv() {
  // 手机壳也需要处理系统返回键；只把遥控器导航限制在 TV 模式。
  window.__tvhubCloseLayer = closeTopLayer

  // 壳的物理返回键（Android）走这里：网页还能退一层就返回 true，壳据此不退出应用
  window.__tvhubBack = () => {
    if (window.__tvhubCloseLayer && window.__tvhubCloseLayer()) return true
    const hash = location.hash.replace(/^#/, '')
    if (!hash || hash === '/') return false
    const active = document.activeElement
    if (active && active !== document.body && active.blur) active.blur()
    if (history.length > 1) history.back()
    else location.hash = '#/'
    return true
  }

  if (!tvMode) return false
  document.documentElement.classList.add('tv')

  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('focusin', event => {
    const target = event.target
    if (!target || !target.focus) return
    // 首屏 hero 是整屏画面，横排贴底、大图在上；这里再按「底部留 64px」滚一次
    // 会白白把大图顶裁掉 28px。hero 内部的焦点不做自动滚动。
    if (!(target.closest && target.closest('.home-hero'))) ensureVisible(target)
    if (target.closest && target.closest('#app') && target.matches(SELECTOR)) {
      const route = location.hash
      focusMemory.set(route, elementKey(target))
      if (focusMemory.size > 30) focusMemory.delete(focusMemory.keys().next().value)
    }
  }, true)

  // 播放开始后把焦点交给 video，遥控器的播放/暂停和左右快进才有落点。
  document.addEventListener('play', event => {
    if (event.target && event.target.id === 'mediaVideo') focusEl(event.target)
  }, true)

  const app = document.getElementById('app')
  if (app && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => {
      // 卡片增删、显隐变化后候选池必须重建；单纯滚动或移动焦点不影响它。
      poolDirty = true
      const active = document.activeElement
      if (!active || active === document.body || active === document.documentElement || !active.isConnected) {
        scheduleFocus(150, false)
      }
    })
    observer.observe(app, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'class', 'style']
    })
  }

  window.addEventListener('hashchange', () => {
    poolDirty = true
    scheduleFocus(60)
  })
  window.addEventListener('resize', () => {
    poolDirty = true
  })
  if (navDebug) console.info('[nav] debug 已开启：绿=候选 黄=当前 红=目标')
  scheduleFocus(0)
  return true
}

function onKeyDown(event) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
  const active = document.activeElement
  const editing = isEditable(active)

  if (event.key === 'Escape' || (event.key === 'Backspace' && !editing)) {
    if (editing) {
      if (event.key === 'Escape') {
        // 输入框上先交给可关闭层（比如搜索输入层），没有层再收键盘
        if (window.__tvhubCloseLayer && window.__tvhubCloseLayer()) {
          event.preventDefault()
          return
        }
        event.preventDefault()
        active.blur()
      }
      return
    }
    handleBack(event)
    return
  }

  if (editing) {
    // 电视遥控器的 OK 键发的是 Enter，复选框/单选框需要手动触发一次点击。
    if (event.key === 'Enter' && active && active.tagName === 'INPUT' &&
      (active.type === 'checkbox' || active.type === 'radio')) {
      event.preventDefault()
      active.click()
    }
    return
  }

  // 复选框/单选框不算编辑态（见 isEditable），但 OK/空格仍要能切换
  if (active && active.tagName === 'INPUT' && (active.type === 'checkbox' || active.type === 'radio') &&
    (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault()
    active.click()
    return
  }

  if (!active || active === document.body || !active.isConnected) {
    const direction = DIRECTIONS[event.key]
    if (direction) {
      event.preventDefault()
      focusFirst()
    }
    return
  }

  // 全屏等待层（取线路、换源）盖着列表时，方向键和 OK 都不要落到被盖住的卡片上：
  // 焦点跑了，退出播放器后就回不到原来那张卡；再按一次 OK 还会重复起播
  if (!activeModal() && document.querySelector('[data-tv-stage]')) {
    if (DIRECTIONS[event.key] || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      return
    }
  }

  if (handlePlayerKey(event, active)) return

  // 骨架占位可以被遥控器选中翻页，但内容还没回来，确认键什么都不做
  if ((event.key === 'Enter' || event.key === ' ') && active.hasAttribute && active.hasAttribute('data-skeleton')) {
    event.preventDefault()
    return
  }

  // 遥控器 OK 键统一走 click，不依赖浏览器对按钮的默认激活（WebView 里并不总是可靠）。
  if (event.key === 'Enter' && active.matches('button, a[href], [role="button"], [role="link"]')) {
    event.preventDefault()
    active.click()
    return
  }

  // 只读输入框（电视顶栏搜索）没有编辑态：OK 键交给所在表单，弹出原生输入层
  if (event.key === 'Enter' && active.tagName === 'INPUT' && active.readOnly) {
    event.preventDefault()
    active.click()
    return
  }

  const direction = DIRECTIONS[event.key]
  if (direction) {
    event.preventDefault()
    if (shouldSkipRepeat(event, direction)) return
    moveFocus(direction, { instant: event.repeat })
    return
  }

  // div/li 上用 Enter 模拟点击；原生 button/a 交给浏览器，搜索页自己的键盘处理也不受影响。
  if ((event.key === 'Enter' || event.key === ' ') && isCustomButton(active)) {
    event.preventDefault()
    active.click()
  }
}

function isEditable(element) {
  if (!element) return false
  const tag = element.tagName
  // 只读输入框在电视上只是入口（顶栏搜索），不能把方向键锁死在里面
  if (tag === 'INPUT') {
    if (element.readOnly) return false
    // 复选框/单选框/按钮型 input 不是文本编辑：方向键要能继续走，
    // 否则焦点落到开关上就再也出不来（下滑片头片尾的自动跳过开关就是这种）。
    const type = String(element.type || 'text').toLowerCase()
    if (type === 'checkbox' || type === 'radio' || type === 'button' ||
      type === 'submit' || type === 'reset' || type === 'range' ||
      type === 'file' || type === 'color') return false
    return true
  }
  return tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable
}

// 长按方向键：第一下立即响应，同一个方向继续按住时按 REPEAT_GAP_MS 限速；
// 中途换方向不受限，避免「松开左键马上按右键却没反应」。
function shouldSkipRepeat(event, direction) {
  const now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
  if (!event.repeat || direction !== lastMoveKey) {
    lastMoveKey = direction
    lastMoveAt = now
    return false
  }
  if (now - lastMoveAt < REPEAT_GAP_MS) return true
  lastMoveAt = now
  return false
}

function isCustomButton(element) {
  if (!element || !element.matches) return false
  if (element.matches('button, a[href], input, select, textarea, [data-group]')) return false
  return element.matches('[role="button"], [role="link"], [tabindex="0"]')
}

function handleBack(event) {
  if (window.__tvhubCloseLayer && window.__tvhubCloseLayer()) {
    event.preventDefault()
    return
  }
  const hash = location.hash.replace(/^#/, '')
  if (!hash || hash === '/') return
  event.preventDefault()
  history.back()
}

function handlePlayerKey(event, active) {
  const video = document.getElementById('mediaVideo')
  if (!video || video.hidden) return false
  const shell = document.getElementById('playerShell')
  const engaged = active === video || (shell && shell.contains(active))
  if (!engaged) return false

  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    const step = event.key === 'ArrowRight' ? 10 : -10
    try {
      video.currentTime = Math.max(0, (video.currentTime || 0) + step)
    } catch {}
    return true
  }
  if (event.key === ' ') {
    event.preventDefault()
    if (video.paused) video.play().catch(() => {})
    else video.pause()
    return true
  }
  return false
}

// 抽屉和直通播放的失败舞台是模态层：打开时方向键只在层内活动，不能跑到遮罩背后被盖住的卡片上。
function activeModal() {
  if (typeof document === 'undefined') return null
  const modals = document.querySelectorAll('.detail-drawer:not([hidden]), [data-tv-stage].is-decision')
  return modals.length ? modals[modals.length - 1] : null
}

function candidates(root) {
  const modal = root ? null : activeModal()
  const scope = root || modal || (typeof document !== 'undefined' && document.getElementById('app')) || document
  // 同一份 DOM 上反复按方向键时直接复用上次结果：这是长按不掉帧的关键。
  // 模态层随时会开关，不做跨次缓存。
  if (!root && !modal && !poolDirty && poolCache) return poolCache
  const list = []
  for (const element of scope.querySelectorAll(SELECTOR)) {
    if (element.disabled) continue
    if (element.getAttribute('aria-hidden') === 'true') continue
    if (element.closest('[hidden]')) continue
    // 明确标成不可聚焦的元素（比如左上角 logo）不要参与遥控器焦点
    if (element.getAttribute('tabindex') === '-1') continue
    // 0 尺寸基本等于 display:none 或被隐藏父级罩住，先廉价排除再去算样式
    if (!element.offsetWidth || !element.offsetHeight) continue
    // 海报角上的收藏星标是鼠标/触屏的快捷入口：电视上它太小、没有焦点样式，
    // 上下键落到上面会出现「画面没有任何焦点」的空按感。收藏走详情页按钮。
    // 片匣卡片角上的移除键同理，而且它压在卡片里，按右键会先落到 × 上。
    if (element.matches && (element.matches('.poster-card .fav-btn') || element.matches('.lib-remove'))) continue
    const style = getComputedStyle(element)
    if (style.visibility === 'hidden' || style.opacity === '0') continue
    list.push(element)
  }
  if (!root && !modal) {
    poolCache = list
    poolDirty = false
  }
  return list
}

function focusFirst() {
  const pool = candidates()
  if (!pool.length) return false
  const remembered = focusMemory.get(location.hash)
  const target = (remembered && pool.find(element => elementKey(element) === remembered)) ||
    pool.find(element => element.hasAttribute('data-tv-autofocus')) ||
    PREFERRED.map(selector => pool.find(element => element.matches(selector))).find(Boolean) ||
    pool[0]
  focusEl(target)
  drawNavDebug(null, target)
  return true
}

// 元素的稳定标识：优先用 data-tv-key（比如「哪部片」），其次才是会随内容变化的 aria-label / 文本。
// 观看记录卡片重铺后集数文案会变，按片名 key 才能把焦点找回同一张卡。
function elementKey(element) {
  return element.getAttribute('data-tv-key') ||
    element.getAttribute('aria-label') ||
    element.textContent.replace(/\s+/g, ' ').trim().slice(0, 60)
}

function focusEl(element, options = {}) {
  if (!element) return
  const previous = document.activeElement
  try {
    element.focus({ preventScroll: true })
  } catch {
    element.focus()
  }
  // 首屏是一整屏海报：焦点一进这块区域就把画面送回顶部，展示完整大图。
  // 进到 hero 内部（大图 ↔ 底部横排）不再做 ensureVisible：
  // 横排本来就贴着 hero 底边，按「底部留 64px」算会白白往下滚 28px，把大图顶部裁掉。
  const hero = element.closest && element.closest('.home-hero')
  if (hero) {
    if (!(previous && previous.closest && previous.closest('.home-hero'))) window.scrollTo(0, 0)
    return
  }
  // 首屏 Banner 这类占满视口的焦点不再做 ensureVisible，否则会被底部留白判断拉走页面
  if (!element.hasAttribute || !element.hasAttribute('data-tv-no-scroll')) ensureVisible(element, options)
}

// 只滚到刚好露出即可：上下保持当前行，横向片单只滚一段的距离。
// 单次按键用平滑滚动；长按连发时改成 instant——否则每一下都打断上一段动画，
// 视觉上就是「卡住 → 猛跳」。
function ensureVisible(element, options = {}) {
  const safe = 88
  // 底部多留一截：海报下面的片名和年份也要留在屏幕上，别贴着电视边缘
  const bottomRoom = 64
  const rect = element.getBoundingClientRect()
  if (
    rect.top >= safe &&
    rect.bottom <= window.innerHeight - bottomRoom &&
    rect.left >= safe &&
    rect.right <= window.innerWidth - safe
  ) return
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const behavior = options.instant || reduced ? 'auto' : 'smooth'

  // 先滚内部滚动容器（横向片单、选集网格），容器内留白比整页小一点
  let node = element.parentElement
  while (node && node !== document.body) {
    const style = getComputedStyle(node)
    const box = node.getBoundingClientRect()
    if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) {
      const delta = rect.top < box.top + 12
        ? rect.top - (box.top + 12)
        : rect.bottom > box.bottom - 12 ? rect.bottom - (box.bottom - 12) : 0
      if (delta) node.scrollBy({ top: delta, behavior })
    }
    if (/(auto|scroll)/.test(style.overflowX) && node.scrollWidth > node.clientWidth) {
      const delta = rect.left < box.left + 12
        ? rect.left - (box.left + 12)
        : rect.right > box.right - 12 ? rect.right - (box.right - 12) : 0
      if (delta) node.scrollBy({ left: delta, behavior })
    }
    node = node.parentElement
  }

  // 再滚文档本身
  const deltaY = rect.top < safe
    ? rect.top - safe
    : rect.bottom > window.innerHeight - bottomRoom ? rect.bottom - (window.innerHeight - bottomRoom) : 0
  const deltaX = rect.left < safe
    ? rect.left - safe
    : rect.right > window.innerWidth - safe ? rect.right - (window.innerWidth - safe) : 0
  if (deltaY || deltaX) window.scrollBy({ top: deltaY, left: deltaX, behavior })
}

// 上下键按「行」跳：一行就是一组 top 相近的可聚焦元素。
// 一按就从当前行直接落到上一行/下一行，行内选横向最近的那个，
// 页面滚动交给 ensureVisible 的平滑滚动，不再要连按好几次。
function moveFocus(direction, options = {}) {
  const active = document.activeElement
  if (!active || active === document.body) {
    focusFirst()
    return
  }
  // 大图遮罩和底部精选横排是互相覆盖的两层，几何算法会把对方当成重叠过滤掉，
  // 这里显式串起来：横排按上回大图，大图按下进横排，方向键才不会在首屏卡死。
  if (direction === 'up' && active.closest && active.closest('.home-featured-track')) {
    const scrim = document.getElementById('heroScrim')
    if (scrim) {
      focusEl(scrim, options)
      return
    }
  }
  if (direction === 'down' && active.id === 'heroScrim') {
    // 落到轮播条当前正在展示的那张，而不是第一张：否则按下键会顺手把大图换掉
    const first = document.querySelector('.home-featured-track .featured-card.is-active') ||
      document.querySelector('.home-featured-track .featured-card')
    if (first) {
      focusEl(first, options)
      return
    }
  }
  // 顶栏固定在最上方、又被全屏遮罩盖住，几何算法够不到：
  // 首屏按上进顶栏搜索，顶栏按下回大图，遥控器才真的用得到搜索框和设置。
  if (direction === 'up' && active.id === 'heroScrim') {
    const target = document.querySelector('.site-header .header-search-form input')
    if (target) {
      focusEl(target, options)
      return
    }
  }
  if (direction === 'down' && active.closest && active.closest('.site-header')) {
    const scrim = document.getElementById('heroScrim')
    if (scrim) {
      focusEl(scrim, options)
      return
    }
  }
  // 顶栏元素不在页面焦点池里（池只扫 #app），左右在搜索框和图标之间显式串起来：
  // 搜索框 → 我的片匣 → 设置，反向同理。
  const headerInput = document.querySelector('.site-header .header-search-form input')
  const headerIcons = Array.from(document.querySelectorAll('.site-header .header-icon'))
    .filter(element => element.offsetWidth && element.offsetHeight)
  const iconIndex = headerIcons.indexOf(active)
  if (direction === 'right' && active === headerInput && headerIcons[0]) {
    focusEl(headerIcons[0], options)
    return
  }
  if (direction === 'right' && iconIndex >= 0 && headerIcons[iconIndex + 1]) {
    focusEl(headerIcons[iconIndex + 1], options)
    return
  }
  if (direction === 'left' && iconIndex > 0) {
    focusEl(headerIcons[iconIndex - 1], options)
    return
  }
  if (direction === 'left' && iconIndex === 0 && headerInput) {
    focusEl(headerInput, options)
    return
  }
  // 缓存命中的元素可能刚被移除（observer 还没跑），先剔掉脱离文档的
  const pool = candidates().filter(element => element.isConnected)
  if (!pool.length) return
  const from = active.getBoundingClientRect()

  // 声明了 [data-nav] 的容器内按索引走；没声明或已到容器边界时回落到几何算法
  const grouped = pickInGroup(active, from, pool, direction)
  if (grouped.handled) {
    if (grouped.target) {
      focusEl(grouped.target, options)
      drawNavDebug(active, grouped.target)
    }
    return
  }

  if (direction === 'up' || direction === 'down') {
    const target = pickRowNeighbor(from, pool, direction)
    if (target) {
      focusEl(target, options)
      drawNavDebug(active, target)
    }
    return
  }

  // 左右先在同行内找（行带取固定小容差，避免串到上方标题行的「查看全部」）；
  // 同行没有候选时（比如行尾）按距离全局兜底。
  const tolerance = 24
  const inRow = []
  for (const element of pool) {
    if (element === active) continue
    const rect = element.getBoundingClientRect()
    if (Math.abs(rect.top - from.top) <= tolerance) inRow.push({ element, rect })
  }
  const scan = inRow.length
    ? inRow
    : pool.filter(element => element !== active).map(element => ({ element, rect: element.getBoundingClientRect() }))
  const startX = from.left + from.width / 2
  let best = null
  let bestScore = Infinity
  for (const item of scan) {
    const dx = item.rect.left + item.rect.width / 2 - startX
    if (direction === 'left' ? dx > -4 : dx < 4) continue
    if (Math.abs(dx) < bestScore) {
      bestScore = Math.abs(dx)
      best = item.element
    }
  }
  if (best) {
    focusEl(best, options)
    drawNavDebug(active, best)
  }
}

// 容器内按索引走一格（纯函数，方便直接单测）。
// kind: row（横向一行）| column（纵向一列）| grid（行列网格）
// 返回 { handled, index }：
//   handled=true  index>=0  落到容器内的这一格
//   handled=true  index=-1  到边界，停住（不跨容器）
//   handled=false           这个方向不归容器管，交给跨容器的几何逻辑
function groupStep({ kind, cols, index, count, direction }) {
  const total = Number(count) || 0
  if (index < 0 || index >= total) return { handled: false, index: -1 }

  if (kind === 'row') {
    if (direction !== 'left' && direction !== 'right') return { handled: false, index: -1 }
    const next = index + (direction === 'right' ? 1 : -1)
    return { handled: true, index: next >= 0 && next < total ? next : -1 }
  }

  if (kind === 'column') {
    // 列到顶/到底交给跨容器逻辑：线路列表下方通常还有选集或其它区块
    if (direction !== 'up' && direction !== 'down') return { handled: false, index: -1 }
    const next = index + (direction === 'down' ? 1 : -1)
    return next >= 0 && next < total ? { handled: true, index: next } : { handled: false, index: -1 }
  }

  // grid：左右是行内主方向，到头停住；上下按列数跳行，跳出去交给跨容器逻辑
  if (direction === 'left' || direction === 'right') {
    const next = index + (direction === 'right' ? 1 : -1)
    return { handled: true, index: next >= 0 && next < total ? next : -1 }
  }
  const step = Math.max(1, Number(cols) || 1)
  const next = index + (direction === 'down' ? step : -step)
  return next >= 0 && next < total ? { handled: true, index: next } : { handled: false, index: -1 }
}

// 元素归属最近的 [data-nav] 容器；容器内按 DOM 顺序当索引，不再靠 top 差值猜行。
function pickInGroup(active, from, pool, direction) {
  const groupEl = active.closest && active.closest('[data-nav]')
  if (!groupEl) return { handled: false, target: null }
  const kind = String(groupEl.getAttribute('data-nav') || '').toLowerCase()
  if (kind !== 'row' && kind !== 'column' && kind !== 'grid') return { handled: false, target: null }

  const items = []
  for (const element of pool) {
    if (element.closest('[data-nav]') === groupEl) items.push(element)
  }
  const index = items.indexOf(active)
  if (index < 0) return { handled: false, target: null }

  const step = groupStep({
    kind,
    cols: groupCols(groupEl, items),
    index,
    count: items.length,
    direction
  })
  if (!step.handled) return { handled: false, target: null }
  if (step.index < 0) return { handled: true, target: null }

  const next = items[step.index]
  // 网格或横向一行如果跨到了下一行，视觉上就是「行尾」，停住而不是跳到行首
  if ((kind === 'grid' || kind === 'row') && (direction === 'left' || direction === 'right')) {
    const rect = next.getBoundingClientRect()
    if (Math.abs(rect.top - from.top) > GROUP_ROW_EPS) return { handled: true, target: null }
  }
  return { handled: true, target: next }
}

// 列数优先读 data-cols；没写就按首行可见元素数量推断（resume-grid 会隐藏多余卡片）
function groupCols(groupEl, items) {
  const declared = Number(groupEl.getAttribute('data-cols'))
  if (declared > 0) return declared
  if (!items.length) return 1
  const first = items[0].getBoundingClientRect()
  let cols = 1
  for (let index = 1; index < items.length; index++) {
    if (Math.abs(items[index].getBoundingClientRect().top - first.top) > GROUP_ROW_EPS) break
    cols += 1
  }
  return cols
}

// 判定候选是否基本叠在当前元素的纵向范围内：轮播条嵌在全屏 banner 底部、
// 顶栏叠在 banner 上，这类嵌套布局只看 top 差值会误判，用重叠比例排除掉，
// 保证从 banner 一按「下」就落到下面的第一行内容，分类 tab 也能正常切到。
function mostlyOverlaps(from, rect) {
  const overlap = Math.min(from.bottom, rect.bottom) - Math.max(from.top, rect.top)
  if (overlap <= 0) return false
  return overlap >= Math.min(from.height, rect.height) * 0.6
}

function pickRowNeighbor(from, pool, direction) {
  const edge = 8
  const rowEps = 24
  const qualified = []
  for (const element of pool) {
    const rect = element.getBoundingClientRect()
    if (direction === 'down') {
      if (rect.top <= from.top + edge) continue
    } else {
      if (rect.top >= from.top - edge) continue
    }
    if (mostlyOverlaps(from, rect)) continue
    qualified.push({ element, rect })
  }
  if (!qualified.length) return null

  // 按 top 聚成行，按远近排序
  const rows = []
  for (const item of qualified.slice().sort((a, b) => a.rect.top - b.rect.top)) {
    const row = rows.find(entry => Math.abs(entry.top - item.rect.top) <= rowEps)
    if (row) {
      row.items.push(item)
      row.top = Math.min(row.top, item.rect.top)
    } else {
      rows.push({ top: item.rect.top, items: [item] })
    }
  }
  rows.sort((a, b) => direction === 'down' ? a.top - b.top : b.top - a.top)

  // 顶栏悬浮固定，上移时它总在视口最上方，会抢走本该落到内容行（如轮播条）的焦点：
  // 若最近的行是顶栏、且更远处还有贴近视口顶部的内容行，优先内容行；
  // 顶栏仍可从轮播条继续按上来到达。
  if (direction === 'up' && rows.length > 1) {
    const nearest = rows[0]
    const next = rows[1]
    if (nearest.items.every(item => item.element.closest('.site-header')) &&
      next && next.top < 130) {
      rows.shift()
    }
  }

  // 下键跳过「只放得下小链接的行」（比如片单标题行的「查看全部」），直接落内容行；
  // 上键不跳，这些链接仍然可以从下方的行按上来到达。
  // 搜索页的类型/年份 chips 只有 30px 出头，阈值太高会被整行跳过，
  // 从顶栏按下就落到海报上（还会先滚动），所以留到 28px。
  const MIN_ROW_HEIGHT = 28
  let row = rows[0]
  if (direction === 'down') {
    row = rows.find(entry => entry.items.some(item => item.rect.height >= MIN_ROW_HEIGHT)) || rows[0]
  }

  const startX = from.left + from.width / 2
  let best = null
  let bestDx = Infinity
  for (const item of row.items) {
    const dx = Math.abs(item.rect.left + item.rect.width / 2 - startX)
    if (dx < bestDx) {
      bestDx = dx
      best = item.element
    }
  }
  return best
}

function scheduleFocus(delay, reset = true) {
  if (!reset && focusTimer) return
  clearTimeout(focusTimer)
  focusTimer = setTimeout(() => {
    focusTimer = 0
    const active = document.activeElement
    if (!active || active === document.body || active === document.documentElement || !active.isConnected) focusFirst()
  }, delay)
}

// 从最后打开的层开始关，任一层返回 true 就说明这次返回被消费掉了。
function closeTopLayer() {
  for (let index = layers.length - 1; index >= 0; index--) {
    try {
      if (layers[index]()) return true
    } catch {}
  }
  return false
}

// 只在 ?navdebug=1 时生效：画出候选（绿）、当前焦点（黄）、下一目标（红）。
// 调试某个版式为什么「上下乱跳」时，比看代码快得多。
function drawNavDebug(from, to) {
  if (!navDebug || typeof document === 'undefined') return
  if (!debugLayer) {
    debugLayer = document.createElement('div')
    debugLayer.id = 'navDebugLayer'
    debugLayer.setAttribute('aria-hidden', 'true')
    debugLayer.style.cssText =
      'position:fixed;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:2147483647'
    document.body.appendChild(debugLayer)
  }
  const html = (poolCache || []).map(element => debugBox(element, 'cand')).join('') +
    debugBox(from, 'from') + debugBox(to, 'to')
  requestAnimationFrame(() => {
    if (debugLayer) debugLayer.innerHTML = html
  })
  if (from && to) {
    console.debug('[nav]', elementKey(from), '→', elementKey(to))
  }
}

function debugBox(element, kind) {
  if (!element || !element.isConnected) return ''
  const rect = element.getBoundingClientRect()
  const color = kind === 'from'
    ? 'rgba(255,209,102,.95)'
    : kind === 'to' ? 'rgba(255,92,92,.95)' : 'rgba(74,222,128,.35)'
  const width = kind === 'cand' ? 1 : 2
  return `<i style="position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;border:${width}px solid ${color};box-sizing:border-box;pointer-events:none"></i>`
}
