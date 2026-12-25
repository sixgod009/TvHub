// 站点 API 封装：搜索/详情请求、并发池、片源列表和图片地址。
import { state } from './store.js'
import { cacheRead, cacheWrite } from './cache.js'
import { activeSources } from './source-groups.js'

export const SEARCH_CONCURRENCY = 6
export { collectItemsProgressive, searchPath, detailPath, getJSON, runPool, enabledSources, posterSrc, imageUrl }

// 内容型接口的本地缓存时长：命中缓存立刻出画面、后台再悄悄刷新，所以有效期可以放长到一天，
// 隔天再打开首页也不用对着骨架等一轮网络；搜索/详情里的线路有时效，保持短一些
const CACHE_TTL = {
  browse: 24 * 60 * 60 * 1000,
  board: 24 * 60 * 60 * 1000,
  search: 2 * 60 * 60 * 1000,
  detail: 2 * 60 * 60 * 1000
}
// 同一 path 的并发请求只回源一次；命中缓存后的后台刷新也复用它避免重复打
const inflight = new Map()

async function collectItemsProgressive(keyword, options = {}) {
  const sources = activeSources(enabledSources())
  const items = []
  const errors = []
  let done = 0

  await runPool(sources, state.searchConcurrency || SEARCH_CONCURRENCY, async source => {
    const fresh = []
    try {
      const data = await getJSON(searchPath(source, keyword), { signal: options.signal })
      for (const item of data.items || []) {
        if (!item || !item.name) continue
        const entry = { source, item }
        items.push(entry)
        fresh.push(entry)
      }
    } catch (error) {
      if (error.name !== 'AbortError') errors.push({ source, message: error.message })
    } finally {
      done += 1
      if (options.onProgress) {
        options.onProgress({ done, total: sources.length, source, fresh, items, errors })
      }
    }
  })

  return { items, errors, total: sources.length }
}

function searchPath(source, keyword) {
  const params = new URLSearchParams()
  params.set('wd', keyword)
  params.set('page', '1')
  if (source.custom) params.set('url', source.url)
  else params.set('source', source.id)
  return '/api/search?' + params
}

function detailPath(entry) {
  const params = new URLSearchParams()
  params.set('id', entry.item.id)
  if (entry.source.custom) params.set('url', entry.source.url)
  else params.set('source', entry.source.id)
  return '/api/detail?' + params
}

async function getJSON(path, options = {}) {
  const ttl = cacheTtlOf(path)
  if (ttl && !options.force) {
    const hit = cacheRead(path, ttl)
    if (hit) {
      // 先给缓存让页面立刻出画面，数据在后台悄悄换成最新的，下次打开就是新的
      revalidate(path, ttl)
      return hit
    }
  }
  const data = await requestJSON(path, options)
  if (ttl) cacheWrite(path, data)
  return data
}

function cacheTtlOf(path) {
  const match = /^\/api\/(browse|board|search|detail)(\?|$)/.exec(path)
  return match ? CACHE_TTL[match[1]] : 0
}

// 带取消信号的请求各自独立（调用方可能随时 abort），其余按 path 合并
function requestJSON(path, options) {
  if (options.signal) return fetchJSON(path, options)
  const running = inflight.get(path)
  if (running) return running
  const task = fetchJSON(path, options)
  inflight.set(path, task)
  const done = () => {
    if (inflight.get(path) === task) inflight.delete(path)
  }
  task.then(done, done)
  return task
}

function revalidate(path, ttl) {
  if (inflight.has(path)) return
  requestJSON(path, {}).then(data => {
    if (data) cacheWrite(path, data)
  }).catch(() => {})
}

// 壳里的拦截回调是单线程串行的，不能在里面等上游：上游请求由壳丢到后台线程，先回一个
// code=pending 的响应，这里隔 retryAfterMs 再问一次，直到拿到真结果或报错。整个过程对调用方透明。
const PENDING_MAX_WAIT_MS = 16000

function abortError() {
  try {
    return new DOMException('已取消', 'AbortError')
  } catch {
    const error = new Error('已取消')
    error.name = 'AbortError'
    return error
  }
}

function waitRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError())
      return
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(abortError())
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function fetchJSON(path, options = {}) {
  const startedAt = Date.now()
  while (true) {
    const response = await fetch(path, {
      signal: options.signal,
      headers: { Accept: 'application/json' }
    })
    let data = null
    try {
      data = await response.json()
    } catch {
      data = null
    }
    if (data && data.ok === false && data.code === 'pending') {
      if (Date.now() - startedAt > PENDING_MAX_WAIT_MS) {
        const error = new Error('请求超时')
        error.status = 504
        error.code = 'timeout'
        throw error
      }
      const delay = Math.min(800, Math.max(120, Number(data.retryAfterMs) || 220))
      await waitRetry(delay, options.signal)
      continue
    }
    if (!response.ok || !data || data.ok === false) {
      const error = new Error((data && data.error) || `请求失败（${response.status}）`)
      error.status = response.status
      error.code = (data && data.code) || ''
      throw error
    }
    return data
  }
}

async function runPool(items, limit, task) {
  const queue = items.slice()
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift()
      await task(item)
    }
  })
  await Promise.all(workers)
}

function enabledSources() {
  return state.sources
    .filter(source => source.enabled !== false)
    .sort((a, b) => (a.priority || 99) - (b.priority || 99))
}

function posterSrc(group) {
  if (!group || !group.poster) return ''
  const entry = group.sources.find(item => item.item.pic === group.poster)
  return imageUrl(group.poster, entry ? entry.source.id : '')
}

function imageUrl(url, sourceId) {
  if (!url) return ''
  const params = new URLSearchParams({ u: url, v: '2' })
  if (sourceId) params.set('r', sourceId)
  return '/api/img?' + params
}
