// 手机端冒烟：模拟手机壳（TvHubMobile UA + tv:false 的假 TvHubNative）与 390×844 视口，
// 用真实点击走一遍「首页 → 搜索 → 详情内联自动起播 → 横屏舞台 → 下一集 / 续播 → 返回」，
// 并验证网页线路被过滤、探测失败提示、移动端返回键与横竖屏不溢出。
//
// 接口全部现造、不依赖网络。用法：npm run smoke:mobile（CHROME_BIN 可指定浏览器）。
import { createServer } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const publicDir = join(fileURLToPath(import.meta.url), '..', '..', 'public')
const VIEWPORT = { width: 390, height: 844 }
// 与 MainActivity 给手机 WebView 追加的 UA 标记一致
const USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36 TvHubMobile/1.2.11'
const BACK_SCRIPT = '(function(){try{return !!(window.__tvhubBack&&window.__tvhubBack())}catch(e){return false}})()'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

// 现造一段 30 秒 WAV，当作直链测试媒体：Chromium 的 <video> 能解码它并给出可 seek 的 duration，
// 这样「下一集从头播 / 同集续播」可以在无外网的冒烟里真实走一遍 currentTime。
function makeWav(seconds = 30, rate = 8000) {
  const samples = seconds * rate
  const data = Buffer.alloc(samples)
  for (let i = 0; i < samples; i++) data[i] = 128 + ((i % 32) - 16)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate, 28)
  header.writeUInt16LE(1, 32)
  header.writeUInt16LE(8, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}
const MEDIA_WAV = makeWav()

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8'
}

/* ---------------- 现造的片库 ---------------- */

const SOURCE = { id: 'demo', name: '演示源' }
// 单接口模式：分类表 + 按源站类目 id 取片（cat=classes / latest / native），与壳内 LocalWeb 契约一致
const SOURCE_CLASSES = [
  { id: '1', name: '电影' },
  { id: '2', name: '连续剧' },
  { id: '5', name: '动作片' },
  { id: '13', name: '国产剧' }
]
const WEB_LINE = { name: 'youku', episodes: [{ name: '第1期', url: 'https://v.youku.com/v_show/id_fake.html' }] }
const episodes = (count, host, ext = 'm3u8') => Array.from({ length: count }, (_, index) => ({
  name: `第${index + 1}集`,
  url: `https://${host}/${index + 1}/index.${ext}`
}))
const CATALOG = {
  // 网页线路排前面也必须在手机原生壳里被滤掉，只留下直链；直链用 mp4，冒烟里用现造 WAV 真实起播
  direct: { name: '直链剧', year: '2026', type: '剧情', lines: [WEB_LINE, { name: 'lzm3u8', episodes: episodes(3, 'cdn.demo.example', 'mp4') }] },
  web: { name: '网页综艺', year: '2025', type: '综艺', lines: [WEB_LINE] },
  dead: { name: '失效剧', year: '2024', type: '剧情', lines: [{ name: 'deadm3u8', episodes: episodes(2, 'dead.demo.example') }] }
}
const FEATURED = Array.from({ length: 6 }, (_, index) => ({
  title: index === 0 ? CATALOG.direct.name : `备用精选${index + 1}`,
  year: index === 0 ? CATALOG.direct.year : String(2000 + index)
}))
const FILLERS = Array.from({ length: 6 }, (_, index) => ({
  id: `filler${index}`,
  name: `占位剧${index + 1}`,
  year: String(2000 - index),
  type: '剧情',
  remarks: '全3集',
  episodes: 3,
  lines: 1
}))

function listItem(id, item) {
  return {
    id,
    name: item.name,
    pic: '',
    year: item.year,
    area: '中国大陆',
    type: item.type || '',
    remarks: item.remarks || '',
    score: 0,
    lines: item.lines ? item.lines.length : 0,
    episodes: item.lines ? item.lines.reduce((count, line) => count + line.episodes.length, 0) : 0
  }
}

function apiReply(url) {
  const id = url.searchParams.get('id')
  const keyword = url.searchParams.get('wd') || ''
  switch (url.pathname) {
    case '/api/sources':
      return { body: { ok: true, version: 1, sources: [{ ...SOURCE, enabled: true, priority: 1 }] } }
    case '/api/config':
      return {
        body: {
          sites: [{ key: SOURCE.id, name: SOURCE.name, enabled: true, tv: true }],
          featured: FEATURED.map((item, index) => ({
            title: item.title,
            year: item.year,
            backdrop: `https://image.tmdb.org/t/p/w1280/smoke-${index}.jpg`,
            cover: `https://image.tmdb.org/t/p/w500/smoke-${index}.jpg`,
            rate: 8.1,
            kind: 'tv'
          })),
          rules: { concurrency: 6 }
        }
      }
    case '/api/search': {
      const hits = Object.keys(CATALOG).filter(key => CATALOG[key].name.includes(keyword))
      return { body: { ok: true, source: SOURCE, keyword, page: 1, total: hits.length, items: hits.map(key => listItem(key, CATALOG[key])) } }
    }
    case '/api/detail': {
      const item = CATALOG[id]
      if (!item) return { status: 404, body: { ok: false, error: '没有找到这部影片' } }
      return { body: { ok: true, source: SOURCE, item: listItem(id, item), lines: item.lines } }
    }
    case '/api/browse': {
      const cat = url.searchParams.get('cat') || 'movie'
      // 冒烟可指定让某个分类的下一次请求失败，用来验证失败后的缓存清理/自动重试
      if (failBrowseOnce && cat === failBrowseOnce) {
        failBrowseOnce = ''
        return { status: 500, body: { ok: false, error: '接口暂时不可用' } }
      }
      if (cat === 'classes') return { body: { ok: true, source: SOURCE, classes: SOURCE_CLASSES } }
      if (cat === 'native' && !SOURCE_CLASSES.some(item => item.id === url.searchParams.get('type'))) {
        return { status: 400, body: { ok: false, code: 'bad_category', error: '接口分类不存在' } }
      }
      if (!['movie', 'uhd', 'series', 'anime', 'variety', 'short', 'latest', 'native'].includes(cat)) {
        return { status: 400, body: { ok: false, code: 'bad_category', error: '未知的片库分类' } }
      }
      return {
        body: {
          ok: true,
          source: SOURCE,
          category: cat,
          page: 1,
          via: cat === 'latest' || cat === 'native' ? cat : 'class',
          items: ['direct', 'web', 'dead'].map(key => listItem(key, CATALOG[key])).concat(FILLERS),
          hasMore: false,
          updatedAt: '2026-12-05T00:00:00.000Z'
        }
      }
    }
    case '/api/img':
      return { image: true }
    case '/api/m3u8':
      return { playlist: true }
    case '/api/probe': {
      const target = url.searchParams.get('u') || ''
      if (target.includes('dead.demo.example')) {
        return { body: { ok: true, reachable: false, status: 403, ms: 80, error: 'HTTP 403', cached: false } }
      }
      return { body: { ok: true, reachable: true, status: 200, ms: 45, error: '', cached: false } }
    }
    default:
      return { status: 404, body: { ok: false, error: '冒烟里没有这个接口' } }
  }
}

const apiCalls = []
// 非空时，下一次命中的片库分类请求返回 500（一次性），用于验证失败后返回首页能自动重试
let failBrowseOnce = ''

function stubNetwork(context, base) {
  return context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== base) {
      if (url.hostname === 'image.tmdb.org') {
        return route.fulfill({ status: 200, contentType: 'image/png', body: PNG })
      }
      if (url.hostname === 'cdn.demo.example') {
        return route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' },
          body: MEDIA_WAV
        })
      }
      return route.abort()
    }
    if (!url.pathname.startsWith('/api/')) return route.continue()
    apiCalls.push(url.pathname + url.search)
    const reply = apiReply(url)
    if (reply.image) return route.fulfill({ status: 200, contentType: 'image/png', body: PNG })
    if (reply.playlist) {
      const target = url.searchParams.get('u') || ''
      if (target.includes('dead.demo.example')) {
        return route.fulfill({ status: 403, contentType: 'text/plain; charset=utf-8', body: 'forbidden' })
      }
      return route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: '#EXTM3U\n' })
    }
    return route.fulfill({ status: reply.status || 200, contentType: 'application/json', body: JSON.stringify(reply.body) })
  })
}

function fakeShell() {
  window.__plays = []
  window.__stops = 0
  window.__booted = 0
  window.__landscape = []
  window.TvHubNative = {
    play(payload) {
      window.__plays.push(JSON.parse(payload))
    },
    stop() {
      window.__stops += 1
    },
    booted() {
      window.__booted += 1
    },
    landscapeStage(on) {
      window.__landscape.push(!!on)
    },
    getShellInfo() {
      return JSON.stringify({ name: 'TvHub', version: 'smoke', platform: 'android', sdk: 34, chromium: 126, player: 'exo', tv: false })
    },
    requestInput() {}
  }
}

/* ---------------- 工具 ---------------- */

const errors = []
let currentPage = null

function findChrome() {
  if (process.env.CHROME_BIN) {
    if (existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN
    throw new Error(`CHROME_BIN 指向的文件不存在：${process.env.CHROME_BIN}`)
  }
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ]
  const found = candidates.find(item => existsSync(item))
  if (found) return found
  throw new Error('找不到可用的 Chrome：请设置 CHROME_BIN')
}

function startStaticServer() {
  const server = createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
    const file = join(publicDir, pathname)
    const target = file.startsWith(publicDir) && existsSync(file) && statSync(file).isFile()
      ? file
      : join(publicDir, 'index.html')
    response.writeHead(200, {
      'Content-Type': MIME[extname(target)] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    })
    createReadStream(target).pipe(response)
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function check(condition, message) {
  if (!condition) errors.push(message)
}

async function step(label, run) {
  const started = Date.now()
  await run()
  console.log(`✓ ${label}（${Date.now() - started}ms）`)
}

const playCount = page => page.evaluate(() => window.__plays.length)
async function videoState(page) {
  return page.evaluate(async () => {
    const { state } = await import('/lib/store.js')
    const video = document.getElementById('mediaVideo')
    const line = state.lines[state.lineIndex]
    const rec = state.watch[0]
    return {
      plays: window.__plays.length,
      native: state.player.native,
      playing: state.player.playing,
      kind: state.player.kind,
      lineName: line ? line.lineName : '',
      episodeIndex: state.episodeIndex,
      episodeName: line && line.episodes[state.episodeIndex] ? line.episodes[state.episodeIndex].name : '',
      autoPlayOnTest: state.autoPlayOnTest,
      lineTesting: state.lineTesting,
      lines: state.lines.map(item => ({
        name: item.lineName,
        url: (item.episodes[0] && item.episodes[0].url) || '',
        episodes: item.episodes.length
      })),
      lineRows: document.querySelectorAll('#altSources .sp-line').length,
      lineState: document.querySelector('#altSources .sp-line-state')?.textContent || '',
      overlayHidden: !!document.getElementById('playerOverlay')?.classList.contains('is-hidden'),
      label: document.getElementById('overlayLabel')?.textContent || '',
      message: document.getElementById('playerMessage')?.textContent || '',
      stageHidden: document.getElementById('playerStage')?.hidden ?? true,
      stageText: document.getElementById('playerStageText')?.textContent || '',
      videoHidden: !video || video.hidden,
      videoSrc: video ? (video.currentSrc || video.src || '') : '',
      videoTime: video ? video.currentTime || 0 : 0,
      videoDuration: video ? video.duration || 0 : 0,
      videoPaused: video ? video.paused : true,
      videoReady: video ? video.readyState : 0,
      videoControls: video ? video.controls : false,
      landscapeBtnHidden: document.getElementById('playerLandscape')?.hidden ?? true,
      rotateExitHidden: document.getElementById('playerRotateExit')?.hidden ?? true,
      landscapeActive: !!document.getElementById('playerShell')?.classList.contains('is-landscape'),
      bodyLandscape: document.body.classList.contains('landscape-stage'),
      landscapeCalls: (window.__landscape || []).slice(),
      record: rec ? {
        episodeName: rec.episodeName,
        episodeIndex: rec.episodeIndex,
        lineName: rec.lineName,
        episodeUrl: rec.episodeUrl,
        time: rec.time || 0,
        duration: rec.duration || 0,
        progress: rec.progress || 0,
        episodeTime: rec.episodeTime || 0,
        episodeDuration: rec.episodeDuration || 0
      } : null
    }
  })
}

// 等详情页的内联播放器真的出画面（不是原生播放页，且已经越过指定秒数）。
// 注意 Playwright 的 waitForFunction 不会 await async 断言（Promise 一律当 truthy），这里只读 DOM
function waitInlinePlaying(page, urlPart, options = {}) {
  const minTime = options.minTime ?? 0.2
  const timeout = options.timeout || 15000
  return page.waitForFunction(({ urlPart, minTime }) => {
    const video = document.getElementById('mediaVideo')
    if (!video || video.hidden || video.paused || video.readyState < 2) return false
    if (urlPart && !String(video.currentSrc || video.src || '').includes(urlPart)) return false
    if (!document.getElementById('playerOverlay')?.classList.contains('is-hidden')) return false
    return (video.currentTime || 0) > minTime
  }, { urlPart, minTime }, { timeout })
}

// Playwright 的 waitForFunction 不能等 async 断言（import store / 读 state 必须用 Node 侧轮询）
async function waitUntil(page, predicate, arg, options = {}) {
  const timeout = options.timeout || 8000
  const interval = options.interval || 40
  const label = options.label || '条件'
  const started = Date.now()
  let lastError = null
  while (Date.now() - started <= timeout) {
    try {
      if (await page.evaluate(predicate, arg)) return
    } catch (error) {
      lastError = error
    }
    await page.waitForTimeout(interval)
  }
  throw new Error(`等待超时（${timeout}ms）：${label}${lastError ? ' · ' + lastError.message : ''}`)
}
async function shot(page, name) {
  const dir = process.env.MOBILE_SMOKE_SHOTS
  if (!dir) return
  await page.screenshot({ path: join(dir, name + '.png') }).catch(() => {})
}
const overflow = page => page.evaluate(() => ({
  scrollWidth: document.documentElement.scrollWidth,
  innerWidth: window.innerWidth,
  bodyScrollWidth: document.body.scrollWidth
}))

async function searchAndOpen(page, keyword) {
  await page.fill('#globalKeyword', keyword)
  await page.press('#globalKeyword', 'Enter')
  await page.waitForFunction(word => location.hash.startsWith('#/search/' + encodeURIComponent(word)), keyword, { timeout: 5000 })
  await page.waitForSelector('#resultGrid .poster-card', { timeout: 8000 })
  await page.click('#resultGrid .poster-card')
  await page.waitForFunction(() => location.hash.startsWith('#/detail/'), null, { timeout: 5000 })
}

async function goHome(page) {
  await page.click('.tabbar a[data-tab="home"]')
  await page.waitForFunction(() => location.hash === '#/' || location.hash === '', null, { timeout: 5000 })
  await page.waitForSelector('#homeGrid', { timeout: 8000 })
}

/* ---------------- 跑 ---------------- */

let server
let browser
try {
  server = await startStaticServer()
  const base = `http://127.0.0.1:${server.address().port}`
  browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--autoplay-policy=no-user-gesture-required']
  })
  const context = await browser.newContext({ viewport: VIEWPORT, userAgent: USER_AGENT, isMobile: true, hasTouch: true })
  await context.addInitScript(fakeShell)
  await stubNetwork(context, base)
  const page = await context.newPage()
  currentPage = page
  page.on('pageerror', error => errors.push('JS 异常：' + error.message))
  page.on('console', message => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (/Failed to load resource|net::ERR_/.test(text)) return
    errors.push('console.error：' + text)
  })

  await step('启动：手机模式、首屏精选与网格就绪、无横向溢出', async () => {
    await page.goto(base + '/', { waitUntil: 'load' })
    await page.waitForFunction(() => window.__booted === 1, null, { timeout: 15000 })
    await page.waitForFunction(() => document.querySelectorAll('.home-featured-track [data-featured]').length === 6, null, { timeout: 15000 })
    await page.waitForSelector('#homeGrid [data-browse-title]', { timeout: 15000 })
    const state = await page.evaluate(() => ({
      tv: document.documentElement.classList.contains('tv'),
      booted: window.__booted,
      searchVisible: !!document.getElementById('globalSearch')?.offsetParent,
      tabbarVisible: (() => {
        const el = document.querySelector('.tabbar')
        if (!el) return false
        const style = getComputedStyle(el)
        const rect = el.getBoundingClientRect()
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
      })()
    }))
    check(!state.tv, '手机 UA 被误判成了电视模式')
    check(state.booted === 1, `启动握手回了 ${state.booted} 次，应该恰好 1 次`)
    check(state.searchVisible, '手机首屏看不到搜索框')
    check(state.tabbarVisible, '手机首屏看不到底部导航')
    const size = await overflow(page)
    check(size.scrollWidth <= size.innerWidth + 1, `首页横向溢出：scrollWidth=${size.scrollWidth} innerWidth=${size.innerWidth}`)
    await shot(page, '1-home')
  })

  await step('搜索 → 详情：测速后在详情页内联自动起播，不进原生播放器', async () => {
    await searchAndOpen(page, '直链剧')
    await waitInlinePlaying(page, '/1/index.mp4', { minTime: 0.4 })
    await page.waitForFunction(() => {
      const row = document.querySelector('#altSources .sp-line-state')
      const text = row ? row.textContent.trim() : ''
      return /(?:ms|可播放)$/.test(text)
    }, null, { timeout: 8000 })
    const s = await videoState(page)
    check(s.plays === 0, `自动起播不应拉起原生播放器，实际调用 ${s.plays} 次`)
    check(!s.native, '手机壳内联播放时不应进入原生播放状态')
    check(s.playing && s.kind === 'mp4', `播放状态不对：playing=${s.playing} kind=${s.kind}`)
    check(s.autoPlayOnTest === false, '内联起播后 autoPlayOnTest 应清掉')
    check(s.lineTesting === false, '内联起播后 lineTesting 仍为 true')
    check(s.lines.length === 1 && s.lines[0].name === 'lzm3u8' && s.lines[0].url === 'https://cdn.demo.example/1/index.mp4', `网页线路没有被滤掉或线路不对：${JSON.stringify(s.lines)}`)
    check(s.lineRows === 1, `线路面板应只显示 1 条直链，实际 ${s.lineRows} 条`)
    check(s.overlayHidden, '内联起播后播放遮罩没有隐藏')
    check(!s.videoHidden && s.videoControls, '<video> 应该显示并带原生控件')
    check(s.videoSrc.includes('/1/index.mp4'), `内联播放地址不对：${s.videoSrc}`)
    check(!s.videoPaused && s.videoTime > 0.3, `视频没有真实播放：paused=${s.videoPaused} time=${s.videoTime}`)
    check(s.stageHidden === false && /^正在播放/.test(s.stageText), `状态条应显示正在播放：hidden=${s.stageHidden} text=${s.stageText}`)
    check(s.landscapeBtnHidden === false, '手机壳详情页应显示「横屏播放」按钮')
    check(s.rotateExitHidden && !s.landscapeActive && !s.bodyLandscape, '还没点横屏就进了横屏舞台')
    check(s.record && s.record.episodeName === '第1集' && s.record.lineName === 'lzm3u8', `观看记录不对：${JSON.stringify(s.record)}`)
    const size = await overflow(page)
    check(size.scrollWidth <= size.innerWidth + 1, `详情页横向溢出：scrollWidth=${size.scrollWidth} innerWidth=${size.innerWidth}`)
    await shot(page, '2-detail-playing')
  })

  await step('横屏播放：同一视频窗口原地转 90° 铺满屏幕，不重新加载；退出后继续播', async () => {
    await page.evaluate(() => {
      const video = document.getElementById('mediaVideo')
      window.__landscapeVideo = video
      window.__videoLoads = 0
      video.addEventListener('loadstart', () => { window.__videoLoads += 1 })
    })
    const before = await videoState(page)
    await page.click('#playerLandscape')
    await page.waitForFunction(() => {
      const stage = document.getElementById('playerShell')
      return !!stage && stage.classList.contains('is-landscape') &&
        document.body.classList.contains('landscape-stage') &&
        !!document.getElementById('landscapeExtra')
    }, null, { timeout: 5000 })
    await page.waitForTimeout(500)
    const inLand = await page.evaluate(async () => {
      const { state } = await import('/lib/store.js')
      const video = document.getElementById('mediaVideo')
      const stage = document.getElementById('playerShell')
      const rect = stage.getBoundingClientRect()
      return {
        sameVideo: video === window.__landscapeVideo,
        loads: window.__videoLoads,
        src: video.currentSrc || video.src || '',
        time: video.currentTime || 0,
        paused: video.paused,
        controls: video.controls,
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        rotateExitHidden: document.getElementById('playerRotateExit')?.hidden ?? true,
        landscapeBtnHidden: document.getElementById('playerLandscape')?.hidden ?? true,
        episodesHidden: document.getElementById('playerEpisodes')?.hidden ?? true,
        playBtnHidden: document.getElementById('landscapePlay')?.hidden ?? true,
        seekMax: Number(document.getElementById('landscapeSeek')?.max) || 0,
        calls: (window.__landscape || []).slice(),
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        playing: state.player.playing,
        native: state.player.native
      }
    })
    check(inLand.calls.length === 1 && inLand.calls[0] === true, `壳没有收到横屏通知：${JSON.stringify(inLand.calls)}`)
    check(inLand.sameVideo && inLand.loads === 0, `横屏不应换播放器或重新加载视频：same=${inLand.sameVideo} loads=${inLand.loads}`)
    check(inLand.src === before.videoSrc, `横屏后视频地址变了：${inLand.src}`)
    check(!inLand.paused && inLand.time > before.videoTime, `横屏后视频没有接着播：${before.videoTime} → ${inLand.time}`)
    check(inLand.controls === false, '横屏里应关闭 <video> 原生控件，改用舞台进度条')
    check(inLand.rotateExitHidden === false && inLand.landscapeBtnHidden && !inLand.episodesHidden && !inLand.playBtnHidden, '横屏舞台按钮显示状态不对')
    check(inLand.seekMax >= 25, `横屏进度条没有拿到视频时长：max=${inLand.seekMax}`)
    const { width: vw, height: vh } = VIEWPORT
    check(Math.abs(inLand.rect.left) <= 1.5 && Math.abs(inLand.rect.top) <= 1.5 &&
      Math.abs(inLand.rect.width - vw) <= 2 && Math.abs(inLand.rect.height - vh) <= 2,
      `横屏舞台没有铺满视口：${JSON.stringify(inLand.rect)}`)
    check(inLand.scrollWidth <= inLand.innerWidth + 1, `横屏舞台横向溢出：${inLand.scrollWidth}/${inLand.innerWidth}`)
    check(inLand.playing && !inLand.native, '横屏后播放状态不对')
    await shot(page, '3-landscape-stage')

    const beforeExit = await page.evaluate(() => {
      const video = document.getElementById('mediaVideo')
      return { time: video.currentTime || 0, src: video.currentSrc || video.src || '' }
    })
    await page.click('#playerRotateExit')
    await page.waitForFunction(() => {
      const stage = document.getElementById('playerShell')
      return !!stage && !stage.classList.contains('is-landscape') &&
        !document.body.classList.contains('landscape-stage') &&
        !document.getElementById('landscapeExtra')
    }, null, { timeout: 5000 })
    await page.waitForTimeout(400)
    const out = await page.evaluate(async () => {
      const { state } = await import('/lib/store.js')
      const video = document.getElementById('mediaVideo')
      return {
        sameVideo: video === window.__landscapeVideo,
        loads: window.__videoLoads,
        src: video.currentSrc || video.src || '',
        time: video.currentTime || 0,
        paused: video.paused,
        controls: video.controls,
        landscapeBtnHidden: document.getElementById('playerLandscape')?.hidden ?? true,
        rotateExitHidden: document.getElementById('playerRotateExit')?.hidden ?? true,
        episodesHidden: document.getElementById('playerEpisodes')?.hidden ?? true,
        calls: (window.__landscape || []).slice(),
        playing: state.player.playing
      }
    })
    check(out.calls.length === 2 && out.calls[1] === false, `退出横屏没有通知壳：${JSON.stringify(out.calls)}`)
    check(out.sameVideo && out.loads === 0 && out.src === beforeExit.src, `退出横屏不应重新加载视频：loads=${out.loads} src=${out.src}`)
    check(!out.paused && out.time > beforeExit.time, `退出横屏后视频没有接着播：${beforeExit.time} → ${out.time}`)
    check(out.controls === true, '退出横屏后应还原 <video> 原生控件')
    check(out.landscapeBtnHidden === false && out.rotateExitHidden && out.episodesHidden, '退出横屏后按钮显示状态不对')
    check(out.playing, '退出横屏后播放状态丢了')
  })

  await step('下一集从头播：第 1 集看到 12 秒后点下一集，第 2 集不继承上一集进度', async () => {
    await page.evaluate(() => {
      const video = document.getElementById('mediaVideo')
      try { video.currentTime = 12 } catch {}
    })
    await waitUntil(page, async () => {
      const { state } = await import('/lib/store.js')
      const video = document.getElementById('mediaVideo')
      const rec = state.watch[0]
      return !!rec && rec.episodeName === '第1集' &&
        rec.episodeUrl === 'https://cdn.demo.example/1/index.mp4' &&
        rec.episodeTime >= 11 && (video.currentTime || 0) >= 11
    }, null, { timeout: 6000, label: '第 1 集 12 秒进度落盘' })
    const before = await videoState(page)
    const localBefore = await page.evaluate(() => JSON.parse(localStorage.getItem('tvhub:watch:v1') || '[]')[0] || {})
    check(before.record.episodeTime >= 11 && localBefore.episodeTime >= 11, `第 1 集进度没有落盘：record=${JSON.stringify(before.record)} local=${JSON.stringify(localBefore)}`)

    // 点下一集的瞬间（同一任务里）读记录：旧秒数必须已清掉，不能挂到第 2 集地址上
    const switched = await page.evaluate(async () => {
      const { state } = await import('/lib/store.js')
      document.getElementById('nextEp').click()
      const rec = state.watch[0]
      const local = JSON.parse(localStorage.getItem('tvhub:watch:v1') || '[]')[0] || {}
      const pick = item => item ? {
        episodeName: item.episodeName,
        episodeUrl: item.episodeUrl,
        time: item.time || 0,
        progress: item.progress || 0,
        episodeTime: item.episodeTime || 0,
        episodeDuration: item.episodeDuration || 0
      } : null
      return { episodeIndex: state.episodeIndex, record: pick(rec), local: pick(local) }
    })
    check(switched.episodeIndex === 1, `点下一集后集数不对：${switched.episodeIndex}`)
    check(switched.record && switched.record.episodeName === '第2集' && switched.record.episodeUrl === 'https://cdn.demo.example/2/index.mp4', `第 2 集观看记录不对：${JSON.stringify(switched.record)}`)
    check(switched.record.time === 0 && switched.record.progress === 0 && switched.record.episodeTime === 0 && switched.record.episodeDuration === 0, `切到下一集后旧进度没有清零：${JSON.stringify(switched.record)}`)
    check(switched.local.episodeTime === 0 && switched.local.time === 0, `本地存储里第 2 集仍带着旧进度：${JSON.stringify(switched.local)}`)

    // 等第 2 集真正播起来：必须从头（远小于上一集停下的 12 秒）
    await waitUntil(page, async () => {
      const { state } = await import('/lib/store.js')
      const video = document.getElementById('mediaVideo')
      if (!state.player.playing || state.player.native) return false
      if (!video || video.hidden || video.paused || video.readyState < 3) return false
      if (!String(video.currentSrc || video.src || '').includes('/2/index.mp4')) return false
      return (video.currentTime || 0) > 0.4
    }, null, { timeout: 10000, label: '第 2 集从头起播' })
    await page.waitForTimeout(400)
    const next = await videoState(page)
    check(next.plays === 0 && !next.native, '切下一集不该拉起原生播放器')
    check(next.episodeIndex === 1 && next.episodeName === '第2集', `当前集数不对：${next.episodeIndex}/${next.episodeName}`)
    check(next.kind === 'mp4' && next.videoSrc.includes('/2/index.mp4'), `第 2 集播放地址不对：${next.videoSrc}`)
    check(!next.videoPaused && next.videoTime >= 0.4 && next.videoTime < 6, `下一集没有从头播：currentTime=${next.videoTime}（上一集停在 12 秒附近）`)
    check(next.overlayHidden && !next.videoHidden, '切下一集后播放窗口/遮罩状态不对')
    check(next.record && next.record.episodeName === '第2集' && next.record.episodeTime < 3 && next.record.time < 6, `第 2 集观看记录仍带着旧进度：${JSON.stringify(next.record)}`)
    await shot(page, '4-next-episode')
  })

  await step('上一集与选集：同样从头播目标集，不沿用当前集进度', async () => {
    // 先把第 2 集看到 8 秒，确保它已有非零进度
    await page.evaluate(() => {
      const video = document.getElementById('mediaVideo')
      try { video.currentTime = 8 } catch {}
    })
    await waitUntil(page, async () => {
      const { state } = await import('/lib/store.js')
      const video = document.getElementById('mediaVideo')
      const rec = state.watch[0]
      return !!rec && rec.episodeName === '第2集' && rec.episodeTime >= 7 && (video.currentTime || 0) >= 7.5
    }, null, { timeout: 6000, label: '第 2 集 8 秒进度落盘' })

    // 点上一集：回到第 1 集从头播
    await page.click('#prevEp')
    await waitInlinePlaying(page, '/1/index.mp4', { minTime: 0.4, timeout: 10000 })
    await page.waitForTimeout(300)
    const prev = await videoState(page)
    check(prev.plays === 0 && !prev.native, '点上一集不该拉起原生播放器')
    check(prev.episodeIndex === 0 && prev.episodeName === '第1集', `上一集集数不对：${prev.episodeIndex}/${prev.episodeName}`)
    check(prev.kind === 'mp4' && prev.videoSrc.includes('/1/index.mp4'), `上一集播放地址不对：${prev.videoSrc}`)
    check(!prev.videoPaused && prev.videoTime >= 0.4 && prev.videoTime < 6, `上一集没有从头播：currentTime=${prev.videoTime}`)
    check(prev.record && prev.record.episodeName === '第1集' && prev.record.episodeTime < 3 && prev.record.time < 6, `上一集观看记录仍带着旧进度：${JSON.stringify(prev.record)}`)

    // 第 1 集看到 6 秒后从选集按钮点第 2 集：也要从头播
    await page.evaluate(() => {
      const video = document.getElementById('mediaVideo')
      try { video.currentTime = 6 } catch {}
    })
    await waitUntil(page, async () => {
      const { state } = await import('/lib/store.js')
      const video = document.getElementById('mediaVideo')
      const rec = state.watch[0]
      return !!rec && rec.episodeName === '第1集' && rec.episodeTime >= 5 && (video.currentTime || 0) >= 5.5
    }, null, { timeout: 6000, label: '第 1 集 6 秒进度落盘' })
    await page.click('#episodeGrid [data-ep="1"]')
    await waitInlinePlaying(page, '/2/index.mp4', { minTime: 0.4, timeout: 10000 })
    await page.waitForTimeout(300)
    const picked = await videoState(page)
    check(picked.plays === 0 && !picked.native, '选集不该拉起原生播放器')
    check(picked.episodeIndex === 1 && picked.episodeName === '第2集', `选集集数不对：${picked.episodeIndex}/${picked.episodeName}`)
    check(picked.kind === 'mp4' && picked.videoSrc.includes('/2/index.mp4'), `选集播放地址不对：${picked.videoSrc}`)
    check(!picked.videoPaused && picked.videoTime >= 0.4 && picked.videoTime < 6, `从选集切集没有从头播：currentTime=${picked.videoTime}`)
    check(picked.record && picked.record.episodeName === '第2集' && picked.record.episodeTime < 3 && picked.record.time < 6, `选集后观看记录仍带着旧进度：${JSON.stringify(picked.record)}`)
  })

  await step('真正续播：第 2 集看到 10 秒后退出，从首页「继续观看」回来仍从该位置续播', async () => {
    await page.evaluate(() => {
      const video = document.getElementById('mediaVideo')
      try { video.currentTime = 10 } catch {}
    })
    await waitUntil(page, async () => {
      const { state } = await import('/lib/store.js')
      const video = document.getElementById('mediaVideo')
      const rec = state.watch[0]
      return !!rec && rec.episodeName === '第2集' && rec.episodeTime >= 9 && (video.currentTime || 0) >= 9.5
    }, null, { timeout: 6000, label: '第 2 集 10 秒进度落盘' })
    const saved = await videoState(page)
    check(saved.record.episodeTime >= 9, `第 2 集看到 10 秒没有记下来：${JSON.stringify(saved.record)}`)

    // 返回键：详情返回搜索，再回首页
    const consumed = await page.evaluate(BACK_SCRIPT)
    check(consumed === true, '详情页按返回键没有交给网页处理')
    await page.waitForFunction(() => location.hash.startsWith('#/search/'), null, { timeout: 5000 })
    await goHome(page)
    await page.waitForSelector('#homeResume .resume-card', { timeout: 8000 })
    const atHome = await page.evaluate(BACK_SCRIPT)
    check(atHome === false, '首页按返回键不应被网页吞掉（应进入壳的再按一次退出）')
    const resume = await page.evaluate(() => {
      const card = document.querySelector('#homeResume .resume-card')
      return {
        cards: document.querySelectorAll('#homeResume .resume-card').length,
        text: document.getElementById('homeResume')?.textContent || '',
        label: card?.getAttribute('aria-label') || ''
      }
    })
    check(resume.cards > 0, '回到首页后「继续观看」没有出现')
    check(/第2集/.test(resume.text) || /第2集/.test(resume.label), `继续观看卡片没有显示第 2 集：${resume.text.slice(0, 80)}`)

    // 手机壳里从「继续观看」进来直接在详情页窗口续播，同样不拉起原生播放页
    const resumeBefore = await playCount(page)
    await page.click('#homeResume .resume-card')
    await page.waitForFunction(() => location.hash.startsWith('#/detail/'), null, { timeout: 5000 })
    await waitInlinePlaying(page, '/2/index.mp4', { minTime: 8.5, timeout: 12000 })
    const resumed = await videoState(page)
    check(resumed.plays === resumeBefore && !resumed.native, '继续观看回详情不该拉起原生播放器')
    check(resumed.playing && !resumed.videoPaused, '继续观看回详情没有自动续播')
    check(resumed.videoSrc.includes('/2/index.mp4'), `续播地址不对：${resumed.videoSrc}`)
    check(resumed.videoTime >= 8.5 && resumed.videoTime < 27, `续播没有回到上次位置：currentTime=${resumed.videoTime}`)
    check(resumed.overlayHidden && !resumed.videoHidden, '续播开始后遮罩/视频显示状态不对')
    check(resumed.record && resumed.record.episodeName === '第2集' && resumed.record.episodeTime >= 8, `续播后观看记录不对：${JSON.stringify(resumed.record)}`)

    // 补齐完整线路（单集占位 → 3 集）后，正在播的这一集不能被打断或跳回片头
    await waitUntil(page, async () => {
      const { state } = await import('/lib/store.js')
      return state.lines.length === 1 && state.lines[0].episodes.length === 3
    }, null, { timeout: 8000, label: '续播线路补齐 3 集' })
    const merged = await videoState(page)
    check(merged.playing && merged.episodeIndex === 1 && merged.videoSrc.includes('/2/index.mp4'), `补齐线路后续播被打断：${JSON.stringify({ playing: merged.playing, ep: merged.episodeIndex, src: merged.videoSrc })}`)
    check(merged.videoTime >= resumed.videoTime - 0.5, `补齐线路后播放进度回退：${resumed.videoTime} → ${merged.videoTime}`)
    await shot(page, '5-resume')

    const resumeBack = await page.evaluate(BACK_SCRIPT)
    check(resumeBack === true, '续播详情页按返回键没有交给网页处理')
    await page.waitForFunction(() => location.hash === '#/' || location.hash === '', null, { timeout: 5000 })
    await page.waitForSelector('#homeGrid', { timeout: 8000 })
  })

  await step('单接口分类：选单个接口加载分类/最新，失败一次后切「我的」再回首页能恢复不空白', async () => {
    // 第一次拉「推荐 / 最新」故意失败：验证失败缓存不会把返回首页后的网格永远卡在空白/骨架上
    failBrowseOnce = 'latest'
    await page.selectOption('#homeSourceMode', 'demo')
    await page.waitForSelector('#homeTabs [data-category="native:5"]', { timeout: 8000 })
    await page.waitForSelector('#homeGrid .empty', { timeout: 8000 })

    await page.click('.tabbar a[data-tab="library"]')
    await page.waitForFunction(() => location.hash === '#/library', null, { timeout: 5000 })
    await page.waitForSelector('.library', { timeout: 5000 })
    await page.click('.tabbar a[data-tab="home"]')
    await page.waitForFunction(() => location.hash === '#/' || location.hash === '', null, { timeout: 5000 })
    await page.waitForSelector('#homeTabs [data-category="native:5"]', { timeout: 8000 })
    await page.waitForSelector('#homeGrid [data-browse-title]', { timeout: 8000 })

    const single = await page.evaluate(() => ({
      tabs: [...document.querySelectorAll('#homeTabs [data-category]')].map(tab => tab.textContent.trim()),
      cards: document.querySelectorAll('#homeGrid [data-browse-title]').length
    }))
    check(single.tabs.includes('推荐 / 最新') && single.tabs.includes('动作片'), `单接口分类没渲染：${single.tabs.join('、')}`)
    check(single.cards > 0, '单接口「推荐 / 最新」失败过一次后没有自动重试出卡片')
    check(apiCalls.some(call => call.includes('/api/browse?') && call.includes('cat=classes') && call.includes('source=demo')), '没有请求单接口分类')
    check(apiCalls.filter(call => call.includes('cat=latest') && call.includes('source=demo')).length >= 2, '失败后没有重新请求单接口最新列表')

    await page.click('#homeTabs [data-category="native:5"]')
    await page.waitForFunction(() => {
      const tab = document.querySelector('#homeTabs [data-category="native:5"]')
      const cards = document.querySelectorAll('#homeGrid [data-browse-title]').length
      return tab && tab.classList.contains('is-active') && cards > 0
    }, null, { timeout: 8000 })
    check(apiCalls.some(call => call.includes('cat=native') && call.includes('type=5') && call.includes('source=demo')), '没有按源站类目 id 请求 native 分类')

    await page.click('.tabbar a[data-tab="library"]')
    await page.waitForFunction(() => location.hash === '#/library', null, { timeout: 5000 })
    await page.waitForSelector('.library', { timeout: 5000 })
    await page.click('.tabbar a[data-tab="home"]')
    await page.waitForFunction(() => location.hash === '#/' || location.hash === '', null, { timeout: 5000 })
    await page.waitForSelector('#homeTabs [data-category="native:5"]', { timeout: 8000 })
    await page.waitForSelector('#homeGrid [data-browse-title]', { timeout: 8000 })
    const back = await page.evaluate(() => ({
      cards: document.querySelectorAll('#homeGrid [data-browse-title]').length,
      tabs: [...document.querySelectorAll('#homeTabs [data-category]')].map(tab => tab.textContent.trim()),
      mode: document.getElementById('homeSourceMode')?.value || '',
      toast: document.getElementById('toast')?.textContent || ''
    }))
    check(back.mode === 'demo', `返回首页后单接口选择丢了：${back.mode}`)
    check(back.tabs.includes('动作片'), `返回首页后单接口分类丢失：${back.tabs.join('、')}`)
    check(back.cards > 0, '从「我的」返回首页后片库网格是空的（黑屏）')
    check(!back.toast.includes('读取接口分类失败'), `返回首页后仍提示读取分类失败：${back.toast}`)
    await shot(page, '2-single-source')

    // 还原为按分组汇总，后面的步骤保持和默认首页一致
    await page.selectOption('#homeSourceMode', '')
    await page.waitForSelector('#homeTabs [data-category="movie"]', { timeout: 8000 })
    await page.waitForSelector('#homeGrid [data-browse-title]', { timeout: 8000 })
  })

  await step('只有网页线路的片子：不显示可点线路，给出明确原因且不调原生播放', async () => {
    const before = await playCount(page)
    await searchAndOpen(page, '网页综艺')
    await page.waitForFunction(() => document.querySelector('#altSources .sp-source-row'), null, { timeout: 8000 })
    await page.waitForFunction(() => (document.getElementById('spNote')?.textContent || '').includes('没有可播线路'), null, { timeout: 5000 })
    await page.waitForFunction(() => (document.getElementById('playerStageText')?.textContent || '') === '没有可播放线路', null, { timeout: 5000 })
    await page.waitForFunction(() => (document.getElementById('overlayLabel')?.textContent || '') === '暂无可播线路', null, { timeout: 5000 })
    const scene = await page.evaluate(async () => {
      const { state } = await import('/lib/store.js')
      return {
        lines: state.lines.length,
        rows: document.querySelectorAll('#altSources .sp-line').length,
        text: document.getElementById('altSources')?.textContent || '',
        message: document.getElementById('playerMessage')?.textContent || '',
        overlayHidden: document.getElementById('playerOverlay').classList.contains('is-hidden'),
        stage: document.getElementById('playerStageText')?.textContent || '',
        label: document.getElementById('overlayLabel')?.textContent || ''
      }
    })
    check(scene.lines === 0 && scene.rows === 0, `网页线路不该出现在原生壳的线路列表：lines=${scene.lines} rows=${scene.rows}`)
    check(scene.text.includes('网页播放页'), `失败原因没有说明是网页播放页：${scene.text.replace(/\s+/g, ' ').slice(0, 160)}`)
    check(scene.message.includes('没有取到播放地址'), `播放区没有提示没有播放地址：${scene.message}`)
    check(scene.stage === '没有可播放线路', `状态条没有退出寻找状态：${scene.stage}`)
    check(scene.label === '暂无可播线路', `遮罩还停在准备中：${scene.label}`)
    check(!scene.overlayHidden, '没有可播线路时遮罩应保持显示')
    await shot(page, '3-webonly')
    await page.waitForTimeout(300)
    check((await playCount(page)) === before, '只有网页线路却调用了原生播放器')
    check((await page.evaluate(BACK_SCRIPT)) === true, '网页线路详情页按返回键无效')
    await page.waitForFunction(() => location.hash.startsWith('#/search/'), null, { timeout: 5000 })
  })

  await step('探测失败：线路标出失败原因、不自动起播，手动点线路仍会尝试播放', async () => {
    const before = await playCount(page)
    await searchAndOpen(page, '失效剧')
    await page.waitForFunction(() => (document.querySelector('#altSources .sp-line-state')?.textContent || '') === '清单加载失败', null, { timeout: 15000 })
    await page.waitForFunction(() => (document.getElementById('playerMessage')?.textContent || '').includes('线路都没通过试播'), null, { timeout: 5000 })
    // 遮罩文案有 900ms 防抖，等它从「正在试播线路…」落回「开始播放」
    await page.waitForFunction(() => (document.getElementById('overlayLabel')?.textContent || '') === '开始播放', null, { timeout: 5000 })
    const failed = await page.evaluate(async () => {
      const { state } = await import('/lib/store.js')
      return {
        state: document.querySelector('#altSources .sp-line-state')?.textContent || '',
        overlayHidden: document.getElementById('playerOverlay').classList.contains('is-hidden'),
        label: document.getElementById('overlayLabel')?.textContent || '',
        playing: state.player.playing,
        native: state.player.native,
        videoHidden: document.getElementById('mediaVideo')?.hidden ?? true
      }
    })
    check(failed.state === '清单加载失败', `线路状态不对：${failed.state}`)
    check(!failed.overlayHidden, '探测失败后遮罩应保持显示')
    check(failed.label === '开始播放', `探测失败后遮罩文案不对：${failed.label}`)
    check(!failed.playing && !failed.native && failed.videoHidden, '探测失败后不应自动起播')
    check((await playCount(page)) === before, '探测失败的线路不该拉起原生播放器')
    await shot(page, '4-dead')

    // 手动点这条死线路：不走原生，在详情页窗口里尝试播放，失败后给出换源提示
    const m3u8Before = apiCalls.filter(call => call.includes('/api/m3u8?')).length
    await page.click('#altSources .sp-line')
    await waitUntil(page, async () => {
      const { state } = await import('/lib/store.js')
      const text = document.getElementById('playerMessage')?.textContent || ''
      return !state.player.playing && text.includes('所有线路都试过了')
    }, null, { timeout: 12000, label: '手动点失败线路后给出换源提示' })
    const dead = await page.evaluate(async () => {
      const { state } = await import('/lib/store.js')
      return {
        plays: window.__plays.length,
        native: state.player.native,
        kind: state.player.kind,
        url: (state.lines[0]?.episodes[0]?.url) || '',
        message: document.getElementById('playerMessage')?.textContent || ''
      }
    })
    check(dead.plays === before && !dead.native, '手动点失败线路不该拉起原生播放器')
    check(dead.kind === 'm3u8' && dead.url.includes('dead.demo.example'), `手动点线路后应尝试内联播放该地址：kind=${dead.kind} url=${dead.url}`)
    check(apiCalls.filter(call => call.includes('/api/m3u8?')).length > m3u8Before, '手动点 HLS 线路后没有实际发起内联播放请求')
    check(dead.message.includes('所有线路都试过了'), `手动点失败线路后没有给出换源提示：${dead.message}`)
  })

  await step('横屏视口：首页与详情在 844×390 下不横向溢出，重进详情仍按记录内联续播', async () => {
    await page.setViewportSize({ width: 844, height: 390 })
    await page.evaluate(() => { location.hash = '#/' })
    await page.waitForSelector('#homeGrid', { timeout: 8000 })
    const home = await overflow(page)
    check(home.scrollWidth <= home.innerWidth + 1, `横屏首页横向溢出：scrollWidth=${home.scrollWidth} innerWidth=${home.innerWidth}`)
    const before = await playCount(page)
    await searchAndOpen(page, '直链剧')
    await waitInlinePlaying(page, '/2/index.mp4', { minTime: 8.5, timeout: 15000 })
    const s = await videoState(page)
    check(s.plays === before && !s.native, '844×390 下重进详情仍拉起了原生播放器')
    check(s.playing && s.episodeIndex === 1 && s.episodeName === '第2集', `横屏视口重进详情没有按记录续播第 2 集：${s.episodeIndex}/${s.episodeName}`)
    check(s.videoTime >= 8.5, `横屏视口重进详情续播位置不对：${s.videoTime}`)
    check(s.landscapeBtnHidden === false && s.rotateExitHidden, '横屏视口下详情按钮状态不对')
    const detail = await overflow(page)
    check(detail.scrollWidth <= detail.innerWidth + 1, `横屏详情页横向溢出：scrollWidth=${detail.scrollWidth} innerWidth=${detail.innerWidth}`)
    await shot(page, '6-landscape-viewport')
  })

  await context.close()

  console.log('')
  if (errors.length) {
    console.error(`✗ 发现 ${errors.length} 个手机端问题：`)
    for (const error of errors) console.error('  - ' + error)
    process.exitCode = 1
  } else {
    console.log('手机端冒烟通过：首页/搜索/详情内联自动起播/横屏舞台/下一集从头/续播/返回/网页线路/探测失败/横屏视口都符合预期')
  }
} catch (error) {
  console.error('✗ 手机端冒烟失败：' + (error && error.message ? error.message : error))
  for (const line of errors) console.error('  - ' + line)
  if (currentPage) {
    const scene = await currentPage.evaluate(async () => {
      let state = null
      try {
        state = (await import('/lib/store.js')).state
      } catch {}
      const active = document.activeElement
      return {
        hash: location.hash,
        plays: window.__plays ? window.__plays.length : null,
        lines: state ? state.lines.length : null,
        tests: state ? Object.values(state.tests).map(test => `${test.ok ? 'ok' : 'fail'}:${test.reason || test.ms}`).join(',') : null,
        testing: state ? [...state.testing].length : null,
        lineState: document.querySelector('#altSources .sp-line-state')?.textContent || '',
        label: document.getElementById('overlayLabel')?.textContent || '',
        note: document.getElementById('overlayNote')?.textContent || '',
        spNote: document.getElementById('spNote')?.textContent || '',
        native: state ? state.player.native : null,
        playing: state ? state.player.playing : null,
        playingKind: state ? state.player.kind : null,
        episodeIndex: state ? state.episodeIndex : null,
        autoPlayOnTest: state ? state.autoPlayOnTest : null,
        videoTime: document.getElementById('mediaVideo')?.currentTime ?? null,
        videoHidden: document.getElementById('mediaVideo')?.hidden ?? null,
        videoSrc: document.getElementById('mediaVideo')?.currentSrc || document.getElementById('mediaVideo')?.src || '',
        landscape: document.getElementById('playerShell')?.classList.contains('is-landscape') ?? null,
        focus: active ? (active.id || active.tagName) : null,
        message: document.getElementById('playerMessage')?.textContent || ''
      }
    }).catch(() => null)
    console.error('  现场：' + JSON.stringify(scene))
  }
  if (process.env.MOBILE_SMOKE_SHOT && currentPage) {
    await currentPage.screenshot({ path: process.env.MOBILE_SMOKE_SHOT }).catch(() => {})
    console.error('现场截图：' + process.env.MOBILE_SMOKE_SHOT)
  }
  process.exitCode = 1
} finally {
  try { await browser?.close() } catch {}
  if (server) {
    server.close()
    await new Promise(resolve => setTimeout(resolve, 200))
  }
}
