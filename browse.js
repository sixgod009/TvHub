// 片库分类：按采集站的类目 id 取片，而不是从「最新列表」里按 type_name 猜。
// 苹果 CMS 的顶层类目（电影片/连续剧）经常没有直属内容，真正有片的是叶子类目
//（动作片、国产剧、大陆综艺…），所以这里只挑叶子类目；挑不到再退回最新列表过滤。
import { cachedJson, cacheKeyOf } from './cache.js'
import { fetchWithTimeout, readTextLimited } from './http.js'
import { assertPublicUrl } from './url.js'
import { normalizeListItem } from './maccms.js'
import { HttpError } from './errors.js'

export const BROWSE_VERSION = 3

export const BROWSE_CATEGORIES = [
  { id: 'movie', title: '电影', note: '动作、喜剧、科幻、悬疑' },
  { id: 'uhd', title: '4K', note: '2160P 与 4K 修复' },
  { id: 'series', title: '电视剧', note: '国产、欧美、日韩剧' },
  { id: 'anime', title: '动漫', note: '国漫、日漫、动画' },
  { id: 'variety', title: '综艺', note: '大陆、港台、日韩综艺' },
  { id: 'short', title: '短剧', note: '竖屏短剧与爽文短剧' }
]

const CATEGORY_IDS = new Set(BROWSE_CATEGORIES.map(item => item.id))
const PARENT_CLASSES = new Set([
  '电影', '电影片', '连续剧', '电视剧', '综艺', '综艺片',
  '动漫', '动漫片', '动画'
])
// 这些类目不是「片库」想展示的内容：成人向、纪录片、解说、专题。
const EXCLUDE_TYPE = /伦理|理论|情色|色情|限制级|三级|写真|福利|里番|成人|人妻|擦边|解说|纪录|专题/
// 4K 专区：只认明确的 4K / 2160P / UHD，不把「蓝光」算进来（蓝光也可能是 1080P）
const UHD_TYPE = /4K|2160P?|UHD/i

const CLASS_PRIORITY = {
  movie: ['动作', '喜剧', '科幻', '悬疑', '犯罪', '爱情', '恐怖', '剧情', '战争', '冒险', '奇幻', '灾难', '武侠'],
  uhd: ['4K', '2160', 'UHD'],
  series: ['国产', '欧美', '日本', '韩国', '香港', '台湾', '泰国', '海外'],
  anime: ['国产', '日本', '日韩', '欧美'],
  variety: ['大陆', '港台', '日韩', '欧美'],
  short: ['短剧']
}

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1'
const TIMEOUT_BROWSE_MS = 8000
const MAX_UPSTREAM_BYTES = 3 * 1024 * 1024
const CACHE_CLASSES_TTL = 21600
export const CACHE_BROWSE_TTL = 600
const CACHE_BROWSE_EMPTY_TTL = 120
const MAX_ITEMS = 40

export function isBrowseCategory(id) {
  return CATEGORY_IDS.has(String(id || '')) || id === 'latest' || id === 'native'
}

export function browseCategory(id) {
  return BROWSE_CATEGORIES.find(item => item.id === id) || null
}

// 片名类型 → 片库分类。动漫要先于「剧」判断，短剧/爽剧/漫剧归到短剧，纪录片/解说直接排除。
// 4K 判断必须放在最前面：「4K电影」同时含「电影」，否则会被并进 movie。
export function categoryOfType(typeName) {
  const name = String(typeName || '').trim()
  if (!name || EXCLUDE_TYPE.test(name)) return ''
  if (UHD_TYPE.test(name)) return 'uhd'
  return contentTypeOf(name)
}

// 4K 是「专区」而不是互斥分类：抽出来之后仍然保留在它原本的内容分类里，
// 避免新增一个只有单源的 tab 把原分类的内容抽空（4K电影 → 电影，4K剧集 → 剧集）。
export function matchesBrowseCategory(typeName, catId) {
  const name = String(typeName || '').trim()
  if (!name) return false
  const actual = categoryOfType(name)
  if (actual === catId) return true
  if (actual !== 'uhd') return false
  return contentTypeOf(name.replace(UHD_TYPE, '')) === catId
}

function contentTypeOf(name) {
  if (/动漫|动画/.test(name)) return 'anime'
  if (/短剧|爽剧|爽文|漫剧/.test(name)) return 'short'
  if (/综艺/.test(name)) return 'variety'
  if (/剧/.test(name)) return 'series'
  if (/电影|片$/.test(name)) return 'movie'
  return ''
}

// 一段片库查询：直接拿 source + 分类 + 页码，合并最多两个叶子类目的结果。
export async function browseSource(source, catId, page, ctx, typeId = '') {
  if (catId === 'latest' || catId === 'native') {
    if (catId === 'native') {
      const classes = await sourceClasses(source, ctx)
      if (!classes.some(item => item.id === typeId && !EXCLUDE_TYPE.test(item.name))) {
        throw new HttpError(400, '接口分类不存在', 'bad_category')
      }
    }
    const data = await requestCms(source, { ac: 'videolist', pg: page, ...(catId === 'native' ? { t: typeId } : {}) })
    const raw = (Array.isArray(data.list) ? data.list : []).filter(item => !EXCLUDE_TYPE.test(String(item && item.type_name || '')))
    const items = dedupeItems(raw)
    const pagecount = Number(data.pagecount) || 0
    return { source: { id: source.id, name: source.name }, category: catId, page, via: catId,
      items, hasMore: pagecount ? page < pagecount : raw.length >= 15, updatedAt: new Date().toISOString() }
  }
  const classes = await sourceClasses(source, ctx).catch(() => [])
  const picked = pickClasses(classes, catId, 6)
  let raw = []
  let pagecount = 0
  let via = 'class'

  // 有些源的「短剧」「爽文短剧」是空类目，真正的片在「漫剧」「反转爽剧」里。
  // 一批两个类目，空了就换下一批，最多试 6 个，避免把整张类目表都请求一遍。
  for (let index = 0; index < picked.length && !raw.length; index += 2) {
    const batch = picked.slice(index, index + 2)
    const results = await Promise.allSettled(
      batch.map(item => requestCms(source, { ac: 'videolist', t: item.id, pg: page }))
    )
    let batchRaw = []
    results.forEach(result => {
      if (result.status !== 'fulfilled') return
      if (Array.isArray(result.value.list)) batchRaw = batchRaw.concat(result.value.list)
      pagecount = Math.max(pagecount, Number(result.value.pagecount) || 0)
    })
    batchRaw = filterByCategory(batchRaw, catId)
    if (batchRaw.length) raw = batchRaw
  }

  // 类目不全或该类目在源站没有直属内容时，退回最新列表再过滤一遍。
  if (!raw.length) {
    via = 'latest'
    const data = await requestCms(source, { ac: 'videolist', pg: page })
    if (Array.isArray(data.list)) raw = data.list
    pagecount = Math.max(pagecount, Number(data.pagecount) || 0)
    raw = filterByCategory(raw, catId)
  }

  const items = dedupeItems(raw)
  return {
    source: { id: source.id, name: source.name },
    category: catId,
    page,
    via,
    items,
    hasMore: pagecount ? page < pagecount : items.length >= 15,
    updatedAt: new Date().toISOString()
  }
}

export function browseCacheKey(source, catId, page, typeId = '') {
  return 'browse/v' + BROWSE_VERSION + '/' + catId + '/' + page + '/' +
    cacheKeyOf(source, { cat: catId, page, typeId })
}

export function browseTtlOf(value) {
  return value && value.items && value.items.length ? CACHE_BROWSE_TTL : CACHE_BROWSE_EMPTY_TTL
}

export async function sourceClasses(source, ctx) {
  const key = 'browse/classes/v' + BROWSE_VERSION + '/' + cacheKeyOf(source, { kind: 'class' })
  const { value } = await cachedJson(key, CACHE_CLASSES_TTL, async () => {
    const data = await requestCms(source, { ac: 'list', pg: 1 })
    const list = Array.isArray(data.class) ? data.class : Array.isArray(data.classes) ? data.classes : []
    return list
      .map(item => ({
        id: String(item.type_id || item.tid || item.id || '').trim(),
        name: String(item.type_name || item.name || '').trim()
      }))
      .filter(item => item.id && item.name && !EXCLUDE_TYPE.test(item.name))
  }, ctx)
  return Array.isArray(value) ? value : []
}

function pickClasses(classes, catId, limit = 2) {
  const keywords = CLASS_PRIORITY[catId] || []
  const rankOf = name => {
    const hit = keywords.findIndex(keyword => name.indexOf(keyword) >= 0)
    return hit < 0 ? keywords.length + 1 : hit
  }
  return classes
    .filter(item => item.id && !PARENT_CLASSES.has(item.name) && matchesBrowseCategory(item.name, catId))
    .sort((a, b) => rankOf(a.name) - rankOf(b.name))
    .slice(0, limit)
}

function filterByCategory(list, catId) {
  return (Array.isArray(list) ? list : []).filter(item => matchesBrowseCategory(item && item.type_name, catId))
}

function dedupeItems(list) {
  const seen = new Set()
  const items = []
  for (const raw of list) {
    const item = normalizeListItem(raw)
    if (!item) continue
    if (seen.has(item.id)) continue
    seen.add(item.id)
    items.push(item)
    if (items.length >= MAX_ITEMS) break
  }
  return items
}

async function requestCms(source, params) {
  const target = new URL(source.url)
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue
    target.searchParams.set(key, String(value))
  }

  let response
  try {
    response = await fetchWithTimeout(target.toString(), {
      headers: {
        'User-Agent': UA,
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
        'Referer': target.origin + '/'
      },
      redirect: 'follow'
    }, TIMEOUT_BROWSE_MS)
  } catch (error) {
    if (error && error.name === 'AbortError') throw new HttpError(504, '片源响应超时', 'timeout')
    throw new HttpError(502, '无法连接片源', 'network')
  }

  if (!response.ok) throw new HttpError(502, '片源返回 ' + response.status, 'upstream')
  assertPublicUrl(response.url || target.toString())

  const text = await readTextLimited(response, MAX_UPSTREAM_BYTES)
  let data
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, '').trim())
  } catch {
    throw new HttpError(502, '片源数据格式异常', 'bad_payload')
  }
  if (!data || typeof data !== 'object') throw new HttpError(502, '片源数据格式异常', 'bad_payload')
  return data
}
