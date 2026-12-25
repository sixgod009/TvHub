// 电视端点卡片直通播放的全屏舞台层。
// 找片源、取线路、换源期间盖住底下的列表；全部失败时在同一层换成「重试 / 返回」。
// 列表页始终留在下面，所以退出播放器或按返回键时，焦点和滚动位置都还在原来那张卡片上。
import { pushTvLayer, popTvLayer, focusFirst, tvMode } from '../lib/tv.js'
import { esc, escAttr } from '../lib/text.js'

export { openTvStage, closeTvStage, dismissTvStageSoon }

// 原生播放页是另一个 Activity，起来要一小会儿；舞台要等它盖上来再撤，否则会闪一下列表
const DISMISS_DELAY_MS = 900

let box = null
let current = null
let dismissTimer = 0
let lastFocus = null

function openTvStage({ title = '', poster = '', note = '', onClose, onRetry } = {}) {
  clearTimeout(dismissTimer)
  dismissTimer = 0
  if (!box || !box.isConnected) {
    lastFocus = document.activeElement
    box = document.createElement('div')
    box.className = 'tv-direct-loading'
    box.setAttribute('data-tv-stage', '')
    document.body.appendChild(box)
    // 返回键先关这一层：取线路途中按返回是「不看了」，不该再退出应用
    pushTvLayer(closeByBack)
  }

  const stage = {}
  current = { stage, title, poster, onClose, onRetry, decision: false }
  stage.note = text => {
    if (!isCurrent(stage)) return
    current.decision = false
    renderLoading(String(text || ''))
  }
  stage.fail = options => {
    if (!isCurrent(stage)) return
    Object.assign(current, options || {})
    current.decision = true
    renderFail()
  }
  stage.close = () => {
    if (isCurrent(stage)) teardown()
  }
  renderLoading(String(note || ''))
  return stage
}

function isCurrent(stage) {
  return !!current && current.stage === stage
}

function closeTvStage() {
  if (current) teardown()
}

// 舞台外没有可聚焦的元素时（纯等待态）才延迟撤，失败态要留给用户处理
function dismissTvStageSoon(delay = DISMISS_DELAY_MS) {
  clearTimeout(dismissTimer)
  dismissTimer = setTimeout(() => {
    dismissTimer = 0
    if (current && !current.decision) teardown()
  }, delay)
}

function closeByBack() {
  if (!current) return false
  teardown()
  return true
}

function teardown() {
  clearTimeout(dismissTimer)
  dismissTimer = 0
  const { onClose } = current
  current = null
  popTvLayer(closeByBack)

  const focusWasInside = box.contains(document.activeElement)
  const target = lastFocus
  lastFocus = null
  box.remove()
  box = null
  if (onClose) onClose()

  // 等待态从没拿走过焦点，卡片还在原位；失败态的焦点在按钮上，按页面规则重新落焦
  if (!focusWasInside && target && target !== document.body && target.isConnected) {
    try {
      target.focus({ preventScroll: true })
    } catch {}
    return
  }
  focusFirst()
}

function stageBackdrop() {
  return current.poster
    ? `<img class="tv-direct-poster" src="${escAttr(current.poster)}" alt="" referrerpolicy="no-referrer">`
    : ''
}

function renderLoading(note) {
  box.classList.remove('is-decision')
  box.innerHTML = `
    ${stageBackdrop()}
    <div class="tv-direct-copy">
      <span class="spinner"></span>
      <p>${esc(note)}</p>
      ${tvMode ? '' : '<button type="button" class="btn btn-ghost stage-cancel" data-stage-cancel>取消播放</button>'}
    </div>
  `
  box.querySelector('[data-stage-cancel]')?.addEventListener('click', closeByBack)
}

function renderFail() {
  const { title, reason, detail } = current
  box.classList.add('is-decision')
  box.innerHTML = `
    ${stageBackdrop()}
    <div class="tv-direct-copy tv-stage-fail" role="dialog" aria-modal="true" aria-label="${escAttr(reason || '播放失败')}">
      ${title ? `<h2 class="tv-stage-title">${esc(title)}</h2>` : ''}
      <p class="tv-stage-reason">${esc(reason || '暂时放不了')}</p>
      ${detail ? `<p class="tv-stage-detail">${esc(detail)}</p>` : ''}
      <div class="tv-stage-actions">
        <button type="button" class="btn btn-primary" data-tv-autofocus data-stage-retry>重试</button>
        <button type="button" class="btn btn-ghost" data-stage-back>返回</button>
      </div>
    </div>
  `
  // 重试要先收掉这一层再开新的，否则旧层的 onClose 会把新会话一起取消
  box.querySelector('[data-stage-retry]').addEventListener('click', () => {
    const { onRetry } = current
    teardown()
    if (onRetry) onRetry()
  })
  box.querySelector('[data-stage-back]').addEventListener('click', () => teardown())
  focusFirst()
}
