import { SOURCES, SOURCES_VERSION, publicSources } from './sources.js'
import { DISCOVER_VERSION, loadBoard, loadDiscover } from './discover.js'
import { fallbackQueryOf } from './search-title.js'
import { HttpError } from './lib/errors.js'
import { cleanText, stripTags } from './lib/text.js'
import { assertPublicUrl, looksPlaylistUrl, normalizeRemoteUrl } from './lib/url.js'
import { fetchWithTimeout, readTextLimited, readBytesLimited, corsHeaders, json } from './lib/http.js'
import { collectSearchItems, normalizeListItem, parsePlayGroups } from './lib/maccms.js'
import { CACHE_BROWSE_TTL, browseCacheKey, browseSource, browseTtlOf, isBrowseCategory, sourceClasses } from './lib/browse.js'
import { rewriteManifest } from './lib/manifest.js'
import { CACHE_SCHEMA, cachedJson, cacheKeyOf, getCache } from './lib/cache.js'
import { hashText, resolveConfig } from './lib/config.js'
import { compareVersions, normalizeRelease, normalizeVersion, parseReleaseAtom } from './lib/release.js'

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1'
// 搜索要尽快出结果，等太久不如让这一源先失败；详情和图片可以多等一会儿。
const TIMEOUT_SEARCH_MS = 5000
const TIMEOUT_DETAIL_MS = 10000
const TIMEOUT_MANIFEST_MS = 8000
const TIMEOUT_IMG_MS = 10000
const TIMEOUT_CONFIG_MS = 12000
const MAX_UPSTREAM_BYTES = 3 * 1024 * 1024
const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
// 图片代理只放行位图：image/svg+xml 在原站同源打开时可以执行脚本，等于给站点开了一个 XSS 口子。
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/bmp'])
const IMAGE_TYPE_BY_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', bmp: 'image/bmp' }
const IMAGE_CSP = "default-src 'none'; sandbox"
const CACHE_SEARCH_TTL = 600
// 搜不到结果的源也会被重试：给空结果一个短缓存，避免冷门关键词每次都把 26 个上游打一遍。
const CACHE_SEARCH_EMPTY_TTL = 120
const CACHE_DETAIL_TTL = 1800
const CACHE_DISCOVER_TTL = 21600
const CACHE_IMG_TTL = 604800
const CACHE_PROBE_TTL = 120

// 页面 CSP：脚本全部来自本域；播放器需要直连第三方 m3u8/mp4，所以 connect/media 放行 http(s)。
// style 仍允许 inline，前端大量使用 style 属性（进度条、色相、动画延迟）。
const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' https: http: blob:",
  "connect-src 'self' https: http:",
  "frame-src https: http:",
  "worker-src 'self' blob:",
  "font-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'"
].join('; ')

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)

    if (url.pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders(request, env) })
      }
      try {
        return await handleApi(request, env, ctx || {}, url)
      } catch (error) {
        if (error instanceof HttpError) {
          return json({
            ok: false,
            error: error.message,
            ...(error.code ? { code: error.code } : {})
          }, error.status, request, env)
        }
        console.error('[tvhub] api error', url.pathname, error && error.message)
        return json({ ok: false, error: '服务暂时不可用', code: 'server_error' }, 500, request, env)
      }
    }

    if (env && env.ASSETS) {
      return withSecurityHeaders(await env.ASSETS.fetch(request), url)
    }
    return new Response('Not Found', { status: 404 })
  }
}

// 静态资源统一补安全头；CSP 只对 HTML 生效，避免影响 js/css 的缓存行为。
function withSecurityHeaders(response, url) {
  const headers = new Headers(response.headers)
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Referrer-Policy', 'no-referrer')
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()')
  if (url.protocol === 'https:') headers.set('Strict-Transport-Security', 'max-age=31536000')
  if (String(headers.get('Content-Type') || '').toLowerCase().includes('text/html')) {
    headers.set('Content-Security-Policy', CSP_POLICY)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}

async function handleApi(request, env, ctx, url) {
  if (request.method !== 'GET') {
    throw new HttpError(405, '只支持 GET 请求')
  }

  switch (url.pathname) {
    case '/api/sources':
      return handleSources(request, env)
    case '/api/config':
      return handleConfig(request, env)
    case '/api/tvbox/config':
      return handleTvboxConfig(request, env, url)
    case '/api/tvbox/import':
      return handleTvboxImport(request, env, url)
    case '/api/tvbox/presets':
      return handleTvboxPresets(request, env, ctx)
    case '/api/tv/latest':
      return handleTvLatest(request, env, ctx, url)
    case '/api/search':
      return handleSearch(request, env, ctx, url)
    case '/api/detail':
      return handleDetail(request, env, ctx, url)
    case '/api/browse':
      return handleBrowse(request, env, ctx, url)
    case '/api/ping':
      return handlePing(request, env, url)
    case '/api/probe':
      return handleProbe(request, env, ctx, url)
    case '/api/m3u8':
      return handleManifest(request, env, ctx, url)
    case '/api/discover':
      return handleDiscover(request, env, ctx)
    case '/api/board':
      return handleBoard(request, env, ctx, url)
    case '/api/img':
      return handleImage(request, env, ctx, url)
    default:
      throw new HttpError(404, '接口不存在')
  }
}

function handleSources(request, env) {
  const headers = {
    'Cache-Control': 'public, max-age=300',
    ...corsHeaders(request, env)
  }
  return json({ ok: true, version: SOURCES_VERSION, sources: publicSources() }, 200, request, env, headers)
}

// 公开配置：空壳与 TV 网页模式共用的一份 JSON。站点只给 id，真实地址不出 Worker。
// 支持 KV 覆盖（TVHUB_CONFIG 绑定的 config 键），改完一分钟内全网生效；KV 不可用就回退默认。
async function handleConfig(request, env) {
  const { config, errors } = await resolveConfig(env)
  const body = JSON.stringify(config)
  const etag = '"cfg-' + hashText(body) + '"'
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=60',
    'ETag': etag,
    'Vary': 'Origin',
    'X-Content-Type-Options': 'nosniff',
    ...(errors.length ? { 'X-Config-Degraded': '1' } : {}),
    ...corsHeaders(request, env)
  }
  if (request.headers.get('If-None-Match') === etag) {
    return new Response(null, { status: 304, headers })
  }
  return new Response(body, { status: 200, headers })
}

// TVBox 订阅：把内置片源导出成 TVBox 能直接吃的 CMS 站点列表。
// 默认关闭，必须显式配置 TVBOX_PASSWORD；口令走 ?pwd=，避免接口变成公开片源清单。
async function handleTvboxConfig(request, env, url) {
  const password = String((env && env.TVBOX_PASSWORD) || '').trim()
  if (!password) {
    throw new HttpError(403, '未开启 TVBox 接口，请先配置 TVBOX_PASSWORD', 'tvbox_disabled')
  }

  const input = url.searchParams.get('pwd') || url.searchParams.get('password') || ''
  if (!safeEqual(input, password)) {
    throw new HttpError(401, '口令不正确', 'tvbox_unauthorized')
  }

  const sites = SOURCES.filter(source => source.enabled).map(source => ({
    key: source.id,
    name: source.name,
    api: source.url,
    type: 1,
    searchable: 1,
    quickSearch: 1,
    ext: ''
  }))

  return json({ sites, parses: [], lives: [], flags: [] }, 200, request, env, {
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex'
  })
}

// TVBox 配置导入：服务端代取用户粘贴的配置地址，只挑 type=1（苹果 CMS）的站点。
// 放服务端取是为了绕开配置源普遍缺失的 CORS 头；type=3 的 spider 需要 JS 运行时，不支持。
async function handleTvboxImport(request, env, url) {
  const target = normalizeRemoteUrl(url.searchParams.get('url') || '')
  if (!target) throw new HttpError(400, '配置地址无效', 'bad_url')

  let response
  try {
    response = await fetchWithTimeout(target, {
      headers: {
        'User-Agent': UA,
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6'
      },
      redirect: 'follow'
    }, TIMEOUT_CONFIG_MS)
  } catch (error) {
    if (error && error.name === 'AbortError') throw new HttpError(504, '配置读取超时', 'timeout')
    throw new HttpError(502, '无法读取配置', 'network')
  }

  if (!response.ok) throw new HttpError(502, '配置地址返回 ' + response.status, 'upstream')
  assertPublicUrl(response.url || target)

  const text = await readTextLimited(response, MAX_UPSTREAM_BYTES)
  let data
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, '').trim())
  } catch {
    throw new HttpError(502, '配置不是有效的 JSON，检查一下地址是否填对', 'bad_payload')
  }
  if (!data || typeof data !== 'object') throw new HttpError(502, '配置格式不认识', 'bad_payload')

  const rawSites = Array.isArray(data.sites) ? data.sites : null
  if (!rawSites) {
    const multi = Array.isArray(data.urls) || Array.isArray(data.repos) || Array.isArray(data.rule)
    throw new HttpError(422, multi ? '这是多仓配置，请换成具体线路的配置地址' : '这个地址不像 TVBox 配置（缺少 sites 列表）', 'no_sites')
  }

  const seen = new Set()
  const sites = []
  for (const raw of rawSites) {
    if (!raw || Number(raw.type) !== 1) continue
    const api = normalizeRemoteUrl(raw.api)
    if (!api) continue
    let parsed
    try {
      parsed = new URL(api)
    } catch {
      continue
    }
    // 同一接口的 http/https 两种写法只保留一条
    const key = (parsed.hostname + parsed.pathname).replace(/\/+$/, '').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    sites.push({
      name: cleanText(stripTags(raw.name), 24) || parsed.hostname,
      api,
      host: parsed.hostname
    })
    if (sites.length >= 80) break
  }

  return json({
    ok: true,
    name: cleanText(data.name, 60),
    sites,
    ...(sites.length ? {} : { message: '这个配置里没有可导入的 CMS 站点（type=1）' })
  }, 200, request, env, { 'Cache-Control': 'no-store' })
}

// TVBox 接口预设：从导航站的 /api/sources 取一份接口清单，供片源页一键读取。
// 上游固定、接口无参数，避免变成任意地址代取入口；清单缓存 30 分钟。
const TVBOX_PRESETS_URL = 'https://tvbox.shenzjd.com/api/sources'
const CACHE_TVBOX_PRESETS_TTL = 1800

async function handleTvboxPresets(request, env, ctx) {
  const { value } = await cachedJson('tvbox/presets', CACHE_TVBOX_PRESETS_TTL, async () => {
    let response
    try {
      response = await fetchWithTimeout(TVBOX_PRESETS_URL, {
        headers: { 'User-Agent': UA, 'Accept': 'application/json' },
        redirect: 'follow'
      }, TIMEOUT_CONFIG_MS)
    } catch (error) {
      if (error && error.name === 'AbortError') throw new HttpError(504, '接口列表读取超时', 'timeout')
      throw new HttpError(502, '接口列表读取失败', 'network')
    }
    if (!response.ok) throw new HttpError(502, '接口列表返回 ' + response.status, 'upstream')

    const text = await readTextLimited(response, MAX_UPSTREAM_BYTES)
    let rows
    try {
      rows = JSON.parse(text.replace(/^\uFEFF/, '').trim())
    } catch {
      throw new HttpError(502, '接口列表格式异常', 'bad_payload')
    }
    if (!Array.isArray(rows)) throw new HttpError(502, '接口列表格式异常', 'bad_payload')

    const seen = new Set()
    const presets = []
    for (const row of rows) {
      if (!row || row.category !== 'api') continue
      const target = normalizeRemoteUrl(row.url)
      if (!target || seen.has(target)) continue
      seen.add(target)
      presets.push({
        name: cleanText(stripTags(String(row.name || '')), 24) || new URL(target).hostname,
        url: target,
        status: row.status === 'ok' ? 'ok' : 'unknown'
      })
      if (presets.length >= 80) break
    }
    presets.sort((a, b) => (a.status === b.status ? 0 : a.status === 'ok' ? -1 : 1))
    return { presets }
  }, ctx, result => (Array.isArray(result.presets) && result.presets.length > 0 ? CACHE_TVBOX_PRESETS_TTL : 0))

  return json({ ok: true, ...value }, 200, request, env, { 'Cache-Control': 'public, max-age=600' })
}

// 电视壳更新检查：代理 GitHub Release，只暴露版本号、更新说明和 apk 直链。
// 仓库还没有发布过时返回空结果，客户端按「已是最新」处理，不当成错误。
const GITHUB_RELEASE_URL = 'https://api.github.com/repos/wu529778790/TvHub/releases/latest'
// 走不通 API 时的兜底：发布页的 atom 订阅由网页端提供，不吃 API 的匿名限流
const RELEASES_ATOM_URL = 'https://github.com/wu529778790/TvHub/releases.atom'
const RELEASE_DOWNLOAD_BASE = 'https://github.com/wu529778790/TvHub/releases/download/'
const CACHE_RELEASE_TTL = 600
// 还没有发布过的时候只缓存一分钟：刚发版后客户端能很快看到更新
const CACHE_RELEASE_EMPTY_TTL = 60
const TIMEOUT_RELEASE_MS = 8000

const EMPTY_RELEASE = { version: '', tag: '', name: '', publishedAt: '', notes: '', prerelease: false, htmlUrl: '', apk: null, source: 'none' }

// atom 里没有 apk 清单，按 CI 的固定命名（tvhub-<版本>-universal.apk）拼出来再探一下大小
async function loadReleaseFromAtom() {
  let response
  try {
    response = await fetchWithTimeout(RELEASES_ATOM_URL, {
      headers: { 'User-Agent': UA, 'Accept': 'application/atom+xml,application/xml;q=0.9,*/*;q=0.8' },
      redirect: 'follow'
    }, TIMEOUT_RELEASE_MS)
  } catch (error) {
    if (error && error.name === 'AbortError') throw new HttpError(504, '更新检查超时', 'timeout')
    throw new HttpError(502, '更新检查失败', 'network')
  }
  if (!response.ok) throw new HttpError(502, '更新检查返回 ' + response.status, 'upstream_' + response.status)

  const release = parseReleaseAtom(await readTextLimited(response, 256 * 1024))
  if (!release) return EMPTY_RELEASE

  const name = 'tvhub-' + release.version + '-universal.apk'
  const apkUrl = RELEASE_DOWNLOAD_BASE + encodeURIComponent(release.tag) + '/' + name
  let size = 0
  try {
    const head = await fetchWithTimeout(apkUrl, {
      method: 'HEAD',
      headers: { 'User-Agent': UA },
      redirect: 'follow'
    }, TIMEOUT_RELEASE_MS)
    // 标签建好了但产物还没传完：当成没有更新，别让客户端弹一个下不动的包
    if (head.status === 404) return EMPTY_RELEASE
    size = Number(head.headers.get('Content-Length')) || 0
  } catch {
    // 探大小失败不影响更新，只是下载进度条不精确
  }

  return {
    ...release,
    prerelease: false,
    apk: { name, url: apkUrl, size, updatedAt: release.publishedAt },
    source: 'github'
  }
}

async function handleTvLatest(request, env, ctx, url) {
  const current = normalizeVersion(url.searchParams.get('current') || '')
  // 匿名调 GitHub API 是按出口 IP 限流的，Worker 出口是共享 IP，基本都会吃到 403。
  // 配了 GITHUB_TOKEN 就走正常接口，没配就退回 atom 订阅。
  const token = String((env && env.GITHUB_TOKEN) || '').trim()
  const { value, cached } = await cachedJson('tv/release', CACHE_RELEASE_TTL, async () => {
    let response
    try {
      response = await fetchWithTimeout(GITHUB_RELEASE_URL, {
        // GitHub API 强制要求 UA
        headers: {
          'User-Agent': UA,
          'Accept': 'application/vnd.github+json',
          ...(token ? { 'Authorization': 'Bearer ' + token } : {})
        },
        redirect: 'follow'
      }, TIMEOUT_RELEASE_MS)
    } catch (error) {
      if (error && error.name === 'AbortError') throw new HttpError(504, '更新检查超时', 'timeout')
      throw new HttpError(502, '更新检查失败', 'network')
    }
    if (response.status === 403 || response.status === 429) return loadReleaseFromAtom()
    if (response.status === 404) return EMPTY_RELEASE
    if (!response.ok) throw new HttpError(502, '更新检查返回 ' + response.status, 'upstream_' + response.status)

    const text = await readTextLimited(response, 256 * 1024)
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      throw new HttpError(502, '发布信息格式异常', 'bad_payload')
    }
    return { ...normalizeRelease(payload), source: 'github' }
  }, ctx, value => (value && value.source === 'github' ? CACHE_RELEASE_TTL : CACHE_RELEASE_EMPTY_TTL))

  const latest = normalizeVersion(value.version)
  return json({
    ok: true,
    ...value,
    current,
    // 客户端可以不传 current：拿到版本号自己比。传了就顺手算好
    updateAvailable: !!(current && latest && compareVersions(latest, current) > 0),
    cached
  }, 200, request, env, { 'Cache-Control': 'public, max-age=300' })
}

async function handleSearch(request, env, ctx, url) {
  const source = resolveSource(url, env)
  const keyword = cleanText(url.searchParams.get('wd'), 60)
  if (!keyword) throw new HttpError(400, '请输入搜索关键词')
  const page = clampInt(url.searchParams.get('page'), 1, 1, 20)

  const cacheKey = `search/${cacheKeyOf(source, { wd: keyword, page })}`
  const { value, cached } = await cachedJson(cacheKey, CACHE_SEARCH_TTL, async () => {
    const primary = await fetchMac(source, { ac: 'detail', wd: keyword, pg: page }, TIMEOUT_SEARCH_MS)
    let items = collectSearchItems(primary)
    let total = Number(primary.total) || items.length
    let fallbackQuery = ''

    // 片名里带年份/季数/清晰度时，采集站经常连一条都匹配不到。只在首页结果为空时
    // 退回主标题再搜一次；扩展搜索失败就保留原来的空结果，不影响正常响应。
    if (!items.length && page === 1) {
      const guess = fallbackQueryOf(keyword)
      if (guess) {
        try {
          const secondary = await fetchMac(source, { ac: 'detail', wd: guess, pg: 1 }, TIMEOUT_SEARCH_MS)
          const fallbackItems = collectSearchItems(secondary)
          if (fallbackItems.length) {
            items = fallbackItems
            total = Number(secondary.total) || fallbackItems.length
            fallbackQuery = guess
          }
        } catch {
          // 扩展搜索只是兜底，失败时不影响主结果
        }
      }
    }

    return {
      source: { id: source.id, name: source.name },
      keyword,
      page,
      total,
      items,
      ...(fallbackQuery ? { fallbackQuery } : {})
    }
  }, ctx, value => (value.items.length ? CACHE_SEARCH_TTL : CACHE_SEARCH_EMPTY_TTL))

  return json({ ok: true, ...value, cached }, 200, request, env, { 'Cache-Control': 'public, max-age=60' })
}

async function handleDetail(request, env, ctx, url) {
  const source = resolveSource(url, env)
  const id = cleanText(url.searchParams.get('id'), 40)
  if (!id) throw new HttpError(400, '缺少影片 ID')

  const cacheKey = `detail/${cacheKeyOf(source, { id })}`
  const { value, cached } = await cachedJson(cacheKey, CACHE_DETAIL_TTL, async () => {
    const raw = await fetchMac(source, { ac: 'detail', ids: id }, TIMEOUT_DETAIL_MS)
    const list = Array.isArray(raw.list) ? raw.list : []
    const first = list.find(item => item && String(item.vod_id) === String(id)) || list[0]
    const item = normalizeListItem(first)
    if (!item) throw new HttpError(404, '没有找到这部影片', 'not_found')
    return {
      source: { id: source.id, name: source.name },
      item,
      lines: parsePlayGroups(first)
    }
  }, ctx)

  return json({ ok: true, ...value, cached }, 200, request, env, { 'Cache-Control': 'public, max-age=300' })
}

// 片库：按分类从单个片源取一页内容。浏览器并发问多个源，再在前端合并，
// 这样每个请求只解析一个源的响应，不会把 28 个源塞进一个 Worker 请求里。
async function handleBrowse(request, env, ctx, url) {
  const source = resolveSource(url, env)
  const category = cleanText(url.searchParams.get('cat'), 20) || 'movie'
  if (category === 'classes') {
    const classes = await sourceClasses(source, ctx)
    return json({ ok: true, classes }, 200, request, env, { 'Cache-Control': 'public, max-age=300' })
  }
  if (!isBrowseCategory(category)) throw new HttpError(400, '未知的片库分类', 'bad_category')
  const typeId = cleanText(url.searchParams.get('type'), 80)
  const page = clampInt(url.searchParams.get('page'), 1, 1, 20)

  const { value, cached } = await cachedJson(
    browseCacheKey(source, category, page, typeId),
    CACHE_BROWSE_TTL,
    () => browseSource(source, category, page, ctx, typeId),
    ctx,
    browseTtlOf
  )

  return json({ ok: true, ...value, cached }, 200, request, env, { 'Cache-Control': 'public, max-age=120' })
}

async function handleDiscover(request, env, ctx) {
  const provider = env && (env.TMDB_TOKEN || env.TMDB_API_KEY) ? 'tmdb' : 'douban'
  const { value, cached } = await cachedJson(`discover/v${DISCOVER_VERSION}-${provider}`, CACHE_DISCOVER_TTL, () => loadDiscover(env), ctx, data => (data.sections.length > 0 ? CACHE_DISCOVER_TTL : 0))
  return json({ ok: true, ...value, cached }, 200, request, env, {
    'Cache-Control': 'public, max-age=600'
  })
}

async function handleBoard(request, env, ctx, url) {
  const boardId = cleanText(url.searchParams.get('board'), 40)
  if (!boardId) throw new HttpError(400, '缺少榜单参数')

  const page = clampInt(url.searchParams.get('page'), 1, 1, 50)
  const size = clampInt(url.searchParams.get('size'), 60, 12, 60)
  const provider = env && (env.TMDB_TOKEN || env.TMDB_API_KEY) ? 'tmdb' : 'douban'

  let result
  try {
    result = await cachedJson(
      `board/v${DISCOVER_VERSION}-${provider}/${boardId}/${page}-${size}`,
      CACHE_DISCOVER_TTL,
      () => loadBoard(env, boardId, { page, size }),
      ctx,
      data => (data && Array.isArray(data.items) && data.items.length > 0 ? CACHE_DISCOVER_TTL : 0)
    )
  } catch {
    throw new HttpError(502, '榜单暂时取不到')
  }

  const { value, cached } = result
  if (!value) throw new HttpError(404, '榜单不存在')
  return json({ ok: true, ...value, cached }, 200, request, env, {
    'Cache-Control': 'public, max-age=600'
  })
}

async function handlePing(request, env, url) {
  const source = resolveSource(url, env)
  const started = Date.now()
  try {
    const raw = await fetchMac(source, { ac: 'detail', wd: '测试', pg: 1 }, 6000)
    const list = Array.isArray(raw.list) ? raw.list : []
    return json({
      ok: true,
      ms: Date.now() - started,
      count: list.length
    }, 200, request, env, corsHeaders(request, env))
  } catch (error) {
    return json({
      ok: false,
      ms: Date.now() - started,
      error: error && error.message ? error.message : '连接失败'
    }, 200, request, env, corsHeaders(request, env))
  }
}

async function handleProbe(request, env, ctx, url) {
  const target = normalizeRemoteUrl(url.searchParams.get('u') || '')
  if (!target) throw new HttpError(400, '地址无效')
  // 部分 CDN 校验 Referer，带上源站来源探测结果才更接近浏览器里的真实情况
  const referer = resolveSourceReferer(url.searchParams.get('r'))

  const looksMedia = /\.(?:m3u8|mp4|webm|flv|mkv|m4v)(?:$|[?#])/i.test(target) ||
    /[?&](?:type|format)=m3u8/i.test(target)
  if (!looksMedia) throw new HttpError(400, '只支持视频地址探测')

  const { value } = await cachedJson('probe/' + cacheKeyOf(target, { referer }), CACHE_PROBE_TTL, async () => {
    const started = Date.now()
    let reachable = false
    let status = 0
    let error = ''
    try {
      const response = await fetchWithTimeout(target, {
        headers: {
          'User-Agent': UA,
          'Accept': '*/*',
          'Range': 'bytes=0-1023',
          ...(referer ? { 'Referer': referer } : {})
        },
        redirect: 'follow'
      }, 5000)
      assertPublicUrl(response.url || target)
      status = response.status
      reachable = response.ok
      if (!reachable) error = 'HTTP ' + status
      try { await response.body?.cancel() } catch {}
    } catch (err) {
      if (err instanceof HttpError) throw err
      error = err && err.name === 'AbortError' ? '超时' : '连接失败'
    }
    return { reachable, status, ms: Date.now() - started, error }
  }, ctx, value => (value.reachable ? CACHE_PROBE_TTL : 0))

  return json({ ok: true, ...value }, 200, request, env)
}

// m3u8 清单代理：只取几 KB 的播放清单，把相对地址改写成源站绝对地址，
// 分片依然直连源站，不把 Worker 当视频 CDN。
async function handleManifest(request, env, ctx, url) {
  const target = normalizeRemoteUrl(url.searchParams.get('u') || '')
  if (!target) throw new HttpError(400, '播放清单地址无效')
  if (!looksPlaylistUrl(target)) throw new HttpError(400, '只支持 m3u8 播放清单')

  const referer = resolveSourceReferer(url.searchParams.get('r'))
  let response
  try {
    response = await fetchWithTimeout(target, {
      headers: {
        'User-Agent': UA,
        'Accept': '*/*',
        ...(referer ? { 'Referer': referer } : {})
      },
      redirect: 'follow'
    }, TIMEOUT_MANIFEST_MS)
  } catch (error) {
    if (error && error.name === 'AbortError') throw new HttpError(504, '播放清单响应超时', 'timeout')
    throw new HttpError(502, '无法连接播放清单', 'network')
  }

  if (!response.ok) throw new HttpError(502, '播放清单返回 ' + response.status, 'upstream')

  const finalUrl = response.url || target
  assertPublicUrl(finalUrl)

  const text = await readTextLimited(response, MAX_MANIFEST_BYTES)
  if (!text.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) {
    throw new HttpError(415, '该地址不是 m3u8 播放清单', 'not_playlist')
  }

  return new Response(rewriteManifest(text, finalUrl, url.searchParams.get('r')), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(request, env)
    }
  })
}

async function handleImage(request, env, ctx, url) {
  const raw = url.searchParams.get('u') || ''
  const target = normalizeRemoteUrl(raw)
  if (!target) throw new HttpError(400, '图片地址无效')

  const referer = resolveSourceReferer(url.searchParams.get('r')) || defaultImageReferer(target)
  const cacheKey = 'https://cache.tvhub.internal/' + CACHE_SCHEMA + '/img/' + cacheKeyOf(target, { referer })
  const cache = getCache()

  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) {
      const type = normalizeImageType(hit.headers.get('content-type'), target)
      // 旧缓存里可能存过 SVG，类型不合法就当没命中，重新回源（回源会直接 415）
      if (type) {
        const headers = new Headers(hit.headers)
        headers.set('Content-Type', type)
        headers.set('Cache-Control', `public, max-age=${CACHE_IMG_TTL}, immutable`)
        headers.set('X-Content-Type-Options', 'nosniff')
        headers.set('Content-Security-Policy', IMAGE_CSP)
        for (const [key, value] of Object.entries(corsHeaders(request, env))) headers.set(key, value)
        return new Response(hit.body, { status: 200, headers })
      }
    }
  }

  const response = await fetchImage(target, referer)
  if (cache && ctx.waitUntil) {
    ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}))
  }
  return response
}

function defaultImageReferer(target) {
  try {
    const host = new URL(target).hostname.toLowerCase()
    // 豆瓣图床校验 Referer，缺了会返回 418
    if (host === 'doubanio.com' || host.endsWith('.doubanio.com')) return 'https://movie.douban.com/'
  } catch {
    return ''
  }
  return ''
}

async function fetchImage(target, referer) {
  const tryFetch = async (withReferer) => {
    return fetchWithTimeout(target, {
      headers: {
        'User-Agent': UA,
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        ...(withReferer && referer ? { 'Referer': referer } : {})
      },
      redirect: 'follow'
    }, TIMEOUT_IMG_MS)
  }

  let response
  try {
    response = await tryFetch(true)
    if (!response.ok) response = await tryFetch(false)
  } catch {
    throw new HttpError(504, '图片加载超时')
  }

  if (!response.ok) throw new HttpError(502, '图片源返回 ' + response.status)

  const finalUrl = response.url || target
  assertPublicUrl(finalUrl)

  const contentType = normalizeImageType(response.headers.get('content-type'), finalUrl)
  if (!contentType) throw new HttpError(415, '该地址不是支持的图片格式')

  const body = await readBytesLimited(response, MAX_IMAGE_BYTES)
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': `public, max-age=${CACHE_IMG_TTL}, immutable`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': IMAGE_CSP
    }
  })
}

// 只认位图 MIME；octet-stream 时按扩展名兜底，SVG 一律不通过。
function normalizeImageType(raw, url) {
  const type = String(raw || '').split(';')[0].trim().toLowerCase()
  if (IMAGE_TYPES.has(type)) return type
  if (type !== 'application/octet-stream') return ''
  const match = /\.(jpe?g|png|webp|gif|avif|bmp)(?:$|[?#])/i.exec(String(url || ''))
  return match ? IMAGE_TYPE_BY_EXT[match[1].toLowerCase()] : ''
}

// 自定义片源的域名白名单：可选，不配置表示不限制（默认）。
// 配置后只放行清单里的域名，逗号分隔、子域名自动命中；设为 * 等同于不限制。
// 内置片源走 source=id 分支，不经过这里。
function allowedSourceHosts(env) {
  const list = String((env && env.ALLOWED_SOURCE_HOSTS) || '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean)
  return list.includes('*') ? [] : list
}

function resolveSource(url, env) {
  const id = cleanText(url.searchParams.get('source'), 40)
  if (id) {
    const source = SOURCES.find(item => item.id === id)
    if (!source) throw new HttpError(404, '片源不存在')
    return source
  }

  const raw = url.searchParams.get('url') || ''
  if (!raw) throw new HttpError(400, '缺少片源参数')

  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new HttpError(400, '片源地址无效')
  }
  assertPublicUrl(parsed.toString())

  const allowed = allowedSourceHosts(env)
  if (allowed.length) {
    const host = parsed.hostname.toLowerCase()
    const pass = allowed.some(item => host === item || host.endsWith('.' + item))
    if (!pass) throw new HttpError(403, '该域名不在允许列表中')
  }

  if (!looksLikeMacCms(parsed)) {
    throw new HttpError(400, '仅支持苹果 CMS V10 采集接口地址')
  }

  return { id: 'custom', name: '自定义片源', url: parsed.toString(), priority: 99 }
}

function looksLikeMacCms(url) {
  const path = url.pathname.toLowerCase()
  return path.endsWith('.php') || path.endsWith('/') || /(?:api|vod|provide)/.test(path)
}

async function fetchMac(source, params, timeoutMs) {
  const target = new URL(source.url)
  for (const [key, value] of Object.entries(params)) {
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
      redirect: 'follow',
      cf: { cacheTtl: 180, cacheEverything: true }
    }, timeoutMs)
  } catch (error) {
    if (error && error.name === 'AbortError') throw new HttpError(504, '片源响应超时', 'timeout')
    throw new HttpError(502, '无法连接片源', 'network')
  }

  if (!response.ok) throw new HttpError(502, '片源返回 ' + response.status, 'upstream')
  // 采集站可能 302 到别处，最终地址也要过一遍公网校验
  assertPublicUrl(response.url || target.toString())

  const text = await readTextLimited(response, MAX_UPSTREAM_BYTES)
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new HttpError(502, '片源数据格式异常', 'bad_payload')
  }
  if (!data || typeof data !== 'object') throw new HttpError(502, '片源数据格式异常', 'bad_payload')
  return data
}

function resolveSourceReferer(sourceId) {
  if (!sourceId) return ''
  if (sourceId === 'douban') return 'https://movie.douban.com/'
  const source = SOURCES.find(item => item.id === sourceId)
  if (!source) return ''
  try {
    return new URL(source.url).origin + '/'
  } catch {
    return ''
  }
}

function clampInt(value, fallback, min, max) {
  const number = Number.parseInt(value, 10)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

// 口令比较不做长度短路，避免通过响应时间猜出正确前缀。
function safeEqual(left, right) {
  const a = String(left || '')
  const b = String(right || '')
  const max = Math.max(a.length, b.length)
  let diff = a.length ^ b.length
  for (let index = 0; index < max; index += 1) {
    const x = index < a.length ? a.charCodeAt(index) : 0
    const y = index < b.length ? b.charCodeAt(index) : 0
    diff |= x ^ y
  }
  return diff === 0
}
