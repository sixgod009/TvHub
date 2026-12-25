// 片库取数与卡片：首页分类 tab 的翻页、合并、海报卡渲染。
// 分类页已经并进首页，这里只留首页要用的部分。
import { baseTitle, esc, escAttr, firstChar } from './text.js'
import { enabledSources, getJSON, imageUrl, runPool } from './api.js'
import { activeSources } from './source-groups.js'
import { openTitle } from './nav.js'

const PAGE_SOURCES = 8
// 首页第一页要并发问 8 个源：并发数跟源数持平，谁先回来谁先上屏，别让排在后面的源干等
const CONCURRENCY = 8

// 首页分类 tab 翻页复用：单页取数 + 合并 + hasMore，口径与片库 loadNext 一致。
// onPartial：每个源回来就回调一次已合并的结果。缓存命中的源是瞬间返回的，
// 先把这部分铺到屏幕上，别让一个慢源把整页拖住。
async function fetchBrowsePage(category, page, options = {}) {
  const allowed = activeSources(enabledSources())
  const sources = options.sourceId ? allowed.filter(source => source.id === options.sourceId) : allowed.slice(0, PAGE_SOURCES)
  const collected = []
  let anyMore = false
  let answered = 0
  let failure = null
  await runPool(sources, CONCURRENCY, async source => {
    try {
      const data = await getJSON(browsePath(source, category, page, options.typeId), { signal: options.signal })
      answered += 1
      if (data.hasMore) anyMore = true
      for (const item of data.items || []) {
        collected.push({ ...item, sourceId: source.id, sourceName: source.name, sourceUrl: source.url || '' })
      }
    } catch (error) {
      if (!failure) failure = error
    }
    if (options.onPartial) {
      try {
        options.onPartial(mergeItems(collected, new Set(), category !== 'latest'), anyMore)
      } catch {}
    }
  })
  // 单接口模式只有一个源，它挂了就没有任何内容可显示：把原因抛给首页，别让页面只剩一句「暂时没有内容」
  if (options.sourceId && !answered && failure) throw failure
  return { items: mergeItems(collected, new Set(), category !== 'latest'), hasMore: anyMore }
}

function openBrowseCard(card) {
  if (!card || !card.dataset.browseTitle) return
  openTitle(card.dataset.browseTitle, card.dataset.browseYear, {
    title: card.dataset.browseTitle,
    year: card.dataset.browseYear,
    poster: card.dataset.browsePoster,
    type: card.dataset.browseType,
    area: card.dataset.browseArea,
    remarks: card.dataset.browseRemarks,
    sourceId: card.dataset.browseSource,
    sourceName: card.dataset.browseSourceName,
    sourceUrl: card.dataset.browseSourceUrl,
    itemId: card.dataset.browseId
  })
}

function browsePath(source, category, page, typeId = '') {
  const params = new URLSearchParams({ cat: category, page: String(page) })
  if (typeId) params.set('type', typeId)
  if (source.custom) params.set('url', source.url)
  else params.set('source', source.id)
  return '/api/browse?' + params
}

async function fetchSourceClasses(source) {
  const data = await getJSON(browsePath(source, 'classes', 1))
  return Array.isArray(data.classes) ? data.classes : []
}

function mergeItems(items, seen, sort = true) {
  const byKey = new Map()
  for (const item of items) {
    if (!item || !item.name) continue
    const key = mergeKey(item)
    if (seen.has(key)) continue
    const hit = byKey.get(key)
    if (!hit || betterItem(item, hit)) byKey.set(key, item)
  }
  const list = [...byKey.values()]
  if (sort) list.sort((a, b) => (b.year || '').localeCompare(a.year || '') || String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'))
  list.forEach(item => seen.add(mergeKey(item)))
  return list
}

// 有的源把年份写进片名（「奥德赛2026」），和另一条「奥德赛」+ 年份 2026 会并成两张卡。
// 合并时用归一化标题，展示时只剥掉与年份一致的尾部数字，保留原片名的大小写和空格。
function displayTitle(item) {
  const raw = String(item.name || '').trim()
  const year = String(item.year || '')
  if (!year || !raw.endsWith(year) || raw.length <= year.length) return raw
  return raw.slice(0, -year.length).replace(/[\s·:：\-—_]+$/, '') || raw
}

function mergeTitle(item) {
  let title = baseTitle(item.name) || String(item.name || '')
  const year = String(item.year || '')
  if (year && title.endsWith(year) && title.length > year.length) title = title.slice(0, -year.length)
  return (title.replace(/(?:19|20)\d{2}$/, '') || title)
}

function mergeKey(item) {
  return mergeTitle(item) + '|' + String(item.year || '')
}

// 外部（首页渐进渲染）也要按同一口径去重：片名带年份的变体必须算同一条
function browseKey(item) {
  return mergeKey(item)
}

function betterItem(next, current) {
  if ((next.episodes || 0) !== (current.episodes || 0)) return (next.episodes || 0) > (current.episodes || 0)
  return (next.lines || 0) > (current.lines || 0)
}

function browseCard(item, index) {
  const title = displayTitle(item)
  const cover = item.pic ? imageUrl(item.pic, item.sourceId) : ''
  const meta = [item.year, item.area || item.type].filter(Boolean).join(' · ')
  const tag = item.remarks || (item.episodes > 1 ? `${item.episodes} 集` : '')
  return `
    <button type="button" class="shelf-card board-card" data-browse-title="${escAttr(title)}" data-browse-year="${escAttr(item.year || '')}" data-browse-poster="${escAttr(item.pic || '')}" data-browse-type="${escAttr(item.type || '')}" data-browse-area="${escAttr(item.area || '')}" data-browse-remarks="${escAttr(item.remarks || '')}" data-browse-source="${escAttr(item.sourceId || '')}" data-browse-source-name="${escAttr(item.sourceName || '')}" data-browse-source-url="${escAttr(item.sourceUrl || '')}" data-browse-id="${escAttr(item.id || '')}" style="animation-delay:${Math.min((index % 20) * 30, 300)}ms" aria-label="播放《${escAttr(title)}》">
      <span class="shelf-poster">
        <span class="shelf-fallback">${esc(firstChar(title))}</span>
        ${cover ? `<img src="${escAttr(cover)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
        ${tag ? `<span class="shelf-tag">${esc(tag)}</span>` : ''}
      </span>
      <span class="shelf-name">${esc(title)}</span>
      <span class="shelf-meta">${esc(meta || item.sourceName || '年份未知')}</span>
    </button>
  `
}

export { fetchBrowsePage, fetchSourceClasses, browseCard, browseKey, openBrowseCard }
