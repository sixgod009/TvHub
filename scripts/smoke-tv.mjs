// 电视端冒烟：模拟电视壳（UA 标记 + 假的 TvHubNative），用遥控器按键把
// 「首屏 → 选卡片 → 直通起播」走一遍。
//
// 接口全部在这里现造，不依赖网络：片源挂了、清单过期都不该让这条回归变红。
// 覆盖的都是真机上修过不止一次的问题：焦点乱跳、OK 起播两回、
// 等待层盖着时按键漏到底下的卡片、网页线路在壳里一直转圈。
//
// 用法：npm run smoke:tv（CHROME_BIN 可指定浏览器）。
import { createServer } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const publicDir = join(fileURLToPath(import.meta.url), '..', '..', 'public')
// 电视壳真实的 CSS 视口：1080p 电视、dpr 2
const VIEWPORT = { width: 960, height: 540 }
// 与 MainActivity 给 WebView 加的 UA 标记一致：网页靠它进电视模式
const USER_AGENT = 'Mozilla/5.0 (Linux; Android 11; TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.120 Safari/537.36 TvHubTV/1.0'
// MainActivity.onBackPressed 用的那段脚本原样搬过来：返回 true 表示网页消费了这次返回
const BACK_SCRIPT = '(function(){try{return !!(window.__tvhubBack&&window.__tvhubBack())}catch(e){return false}})()'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-TARGETDURATION:10',
  '#EXT-X-MEDIA-SEQUENCE:0',
  '#EXT-X-PLAYLIST-TYPE:VOD',
  '#EXTINF:10.0,',
  'https://cdn.demo.example/seg0.ts',
  '#EXT-X-ENDLIST'
].join('\n')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8'
}

/* ---------------- 现造的片库 ---------------- */

const SOURCE = { id: 'demo', name: '演示源' }
const WEB_LINE = { name: 'youku', episodes: [{ name: '第1期', url: 'https://v.youku.com/v_show/id_fake.html' }] }
const episodes = (count, host) => Array.from({ length: count }, (_, index) => ({
  name: `第${index + 1}集`,
  url: `https://${host}/${index + 1}/index.m3u8`
}))
// 三部片对应三种线路形态。年份故意递减：首页网格按年份倒序铺，按下键进网格后顺序才是确定的
const CATALOG = {
  direct: { name: '直链剧', year: '2026', type: '剧情', lines: [{ name: 'lzm3u8', episodes: episodes(3, 'cdn.demo.example') }] },
  mixed: { name: '混合片', year: '2025', type: '电影', lines: [{ name: 'kcm3u8', episodes: episodes(2, 'cdn2.demo.example') }, WEB_LINE] },
  web: { name: '网页综艺', year: '2024', type: '综艺', lines: [WEB_LINE] },
  featured: { name: '精选一', year: '2026', type: '剧情', lines: [{ name: 'lzm3u8', episodes: episodes(1, 'cdn.demo.example') }] }
}
// 首屏清单固定 6 条；只有第一条会被点开，其余只要凑够版面
const FEATURED = Array.from({ length: 6 }, (_, index) => ({
  title: index === 0 ? CATALOG.featured.name : `备用精选${index + 1}`,
  year: index === 0 ? CATALOG.featured.year : String(2000 + index)
}))
const FILLERS = Array.from({ length: 9 }, (_, index) => ({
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

// 每个接口的现成回答。status 省略即 200，delay 用来模拟慢片源
function apiReply(url) {
  const id = url.searchParams.get('id')
  const keyword = url.searchParams.get('wd') || ''
  switch (url.pathname) {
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
      return {
        body: { ok: true, source: SOURCE, keyword, page: 1, total: hits.length, items: hits.map(key => listItem(key, CATALOG[key])) }
      }
    }
    case '/api/detail': {
      const item = CATALOG[id]
      if (!item) return { status: 404, body: { ok: false, error: '没有找到这部影片' } }
      return { body: { ok: true, source: SOURCE, item: listItem(id, item), lines: item.lines } }
    }
    case '/api/browse':
      return {
        body: {
          ok: true,
          source: SOURCE,
          category: url.searchParams.get('cat') || 'movie',
          page: 1,
          via: 'class',
          items: ['direct', 'mixed', 'web'].map(key => listItem(key, CATALOG[key])).concat(FILLERS),
          hasMore: false,
          updatedAt: '2026-12-05T00:00:00.000Z'
        }
      }
    case '/api/img':
      return { image: true }
    case '/api/m3u8':
      return { playlist: true }
    case '/api/probe':
      return { body: { ok: true, reachable: true, status: 200, ms: 60, error: '' } }
    default:
      return { status: 404, body: { ok: false, error: '冒烟里没有这个接口' } }
  }
}

function stubNetwork(context, base, { detailDelayMs = 0 } = {}) {
  return context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== base) {
      // 电视上剧照和清单都是外链：这里一律回一张图或一份清单，离线也能重复跑
      if (url.hostname === 'image.tmdb.org') {
        return route.fulfill({ status: 200, contentType: 'image/png', body: PNG })
      }
      if (/\.m3u8(?:$|[?#])/.test(url.pathname + url.search) || /[?&](type|format)=m3u8/.test(url.search)) {
        return route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: PLAYLIST })
      }
      return route.abort()
    }
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const reply = apiReply(url)
    if (url.pathname === '/api/detail' && detailDelayMs) {
      await new Promise(resolve => setTimeout(resolve, detailDelayMs))
    }
    if (reply.image) return route.fulfill({ status: 200, contentType: 'image/png', body: PNG })
    if (reply.playlist) return route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body: PLAYLIST })
    return route.fulfill({ status: reply.status || 200, contentType: 'application/json', body: JSON.stringify(reply.body) })
  })
}

// 网页靠能力检测认壳：有 play 方法就走直通播放。booted 是启动握手，壳在等这一声
function fakeShell() {
  window.__plays = []
  window.__booted = 0
  window.TvHubNative = {
    play(payload) {
      window.__plays.push(JSON.parse(payload))
    },
    stop() {},
    booted() {
      window.__booted += 1
    },
    getShellInfo() {
      return JSON.stringify({ name: 'TvHub', version: 'smoke', platform: 'android', sdk: 30, chromium: 83, player: 'exo', tv: true })
    },
    requestInput() {}
  }
}

/* ---------------- 工具 ---------------- */

const errors = []
// 失败时截一张图，方便看现场（TV_SMOKE_SHOT 指定路径）
let currentPage = null

function findChrome() {
  if (process.env.CHROME_BIN) {
    if (existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN
    throw new Error(`CHROME_BIN 指向的文件不存在：${process.env.CHROME_BIN}`)
  }
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    // GitHub Actions 的 ubuntu runner 自带 Chrome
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
  // 只送静态文件；/api/ 全部被 stubNetwork 半路接走，到不了这里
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

async function step(label, run) {
  const started = Date.now()
  await run()
  console.log(`✓ ${label}（${Date.now() - started}ms）`)
}

async function openTv(browser, base, options = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT, userAgent: USER_AGENT })
  await context.addInitScript(fakeShell)
  await stubNetwork(context, base, options)
  const page = await context.newPage()
  page.on('pageerror', error => errors.push('JS 异常：' + error.message))
  page.on('console', message => {
    if (message.type() !== 'error') return
    const text = message.text()
    // 被拦掉的外链（剧照、清单）会留下这类报错，不是脚本自己的问题
    if (/Failed to load resource|net::ERR_/.test(text)) return
    errors.push('console.error：' + text)
  })
  currentPage = page
  await page.goto(base + '/', { waitUntil: 'load' })
  // 启动握手 + 焦点自动落到首屏大图
  try {
    await page.waitForFunction(() => window.__booted === 1, null, { timeout: 15000 })
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'heroScrim', null, { timeout: 15000 })
  } catch (error) {
    // 没起来就把现场带出来：握手次数、焦点、首屏状态、已经收到的报错
    const scene = await page.evaluate(() => ({
      booted: window.__booted,
      id: document.activeElement ? document.activeElement.id : '',
      tag: document.activeElement ? document.activeElement.className : '',
      body: document.body.className,
      featuredHidden: !!(document.getElementById('homeFeatured') || {}).hidden,
      plays: window.__plays.length
    }))
    throw new Error(`电视首屏没有就绪：${JSON.stringify(scene)}${errors.length ? '\n' + errors.join('\n') : ''}`)
  }
  return { context, page }
}

// 焦点落在哪张卡 / 哪个区域
const FOCUS = () => {
  const element = document.activeElement
  const inside = selector => !!(element && element.closest && element.closest(selector))
  return {
    id: element ? element.id : '',
    browse: element ? element.getAttribute('data-browse-title') || '' : '',
    featured: element ? element.getAttribute('data-featured') || '' : '',
    stageBack: !!(element && element.hasAttribute && element.hasAttribute('data-stage-back')),
    header: inside('.site-header')
  }
}

async function focusOn(page, key, value) {
  await page.waitForFunction(([target, expected]) => {
    const element = document.activeElement
    if (!element) return false
    if (target === 'id') return element.id === expected
    if (target === 'header') return !!element.closest('.site-header')
    if (target === 'track') return !!element.closest('.home-featured-track')
    if (target === 'stage-back') return element.hasAttribute('data-stage-back')
    return element.getAttribute(target) === expected
  }, [key, value], { timeout: 4000 })
}

// 一路按下，直到焦点落进 target。每一下都必须有反应：按了不动就是焦点回归
async function pressDownInto(page, target, maxPresses = 8) {
  const inside = `!!(document.activeElement && document.activeElement.closest && document.activeElement.closest(${JSON.stringify(target)}))`
  for (let press = 0; press < maxPresses; press++) {
    if (await page.evaluate(inside)) return
    const before = await page.evaluate(() => (document.activeElement ? document.activeElement.outerHTML.slice(0, 240) : ''))
    await page.keyboard.press('ArrowDown')
    await page.waitForFunction(
      previous => (document.activeElement ? document.activeElement.outerHTML.slice(0, 240) : '') !== previous,
      before,
      { timeout: 4000 }
    )
  }
  throw new Error(`按了 ${maxPresses} 次下键也没进 ${target}`)
}

const playCount = page => page.evaluate(() => window.__plays.length)
const lastPlay = page => page.evaluate(() => window.__plays[window.__plays.length - 1])
const stage = page => page.evaluate(() => {
  const element = document.querySelector('[data-tv-stage]')
  return element ? { decision: element.classList.contains('is-decision'), text: element.textContent.replace(/\s+/g, ' ').trim() } : null
})

// 模拟原生播放页回传（PlayerActivity.emit 的结构）
function shellEvent(page, event) {
  return page.evaluate(type => {
    const last = window.__plays[window.__plays.length - 1]
    window.__tvhubShellEvent({
      type: 'player',
      event: type,
      url: last.url,
      session: last.session,
      lineIndex: last.lineIndex,
      episodeIndex: last.episodeIndex,
      favorite: false,
      position: 42,
      duration: 600,
      playing: type !== 'closed'
    })
  }, event)
}

// 退出一部片：回传进度与 closed，等舞台层收掉
async function finishPlay(page) {
  await shellEvent(page, 'time')
  await shellEvent(page, 'closed')
  await page.waitForFunction(() => !document.querySelector('[data-tv-stage]'), null, { timeout: 5000 })
}

const isWebLine = line => line.episodes.some(item => !/\.(?:m3u8|mp4)(?:$|[?#])/i.test(item.url))

/* ---------------- 跑 ---------------- */

let server
let browser
try {
  server = await startStaticServer()
  const base = `http://127.0.0.1:${server.address().port}`
  browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking']
  })

  const { context, page } = await openTv(browser, base)

  await step('启动：电视模式 + 网页回「已启动」+ 焦点落在首屏大图', async () => {
    const [state, focus] = await Promise.all([
      page.evaluate(() => ({
        tv: document.documentElement.classList.contains('tv'),
        cards: document.querySelectorAll('.home-featured-track [data-featured]').length,
        booted: window.__booted,
        // 两个原生 select 在电视上会把遥控器焦点困住，必须隐藏
        sourceBarHidden: getComputedStyle(document.getElementById('homeSourceBar')).display === 'none'
      })),
      page.evaluate(FOCUS)
    ])
    if (!state.tv) errors.push('没有进入电视模式（html 上没有 tv 类）')
    if (state.booted !== 1) errors.push(`启动握手回了 ${state.booted} 次，应该恰好 1 次`)
    if (focus.id !== 'heroScrim') errors.push(`启动后焦点不在首屏大图上，而在：${JSON.stringify(focus)}`)
    if (state.cards !== FEATURED.length) errors.push(`首屏精选是 ${state.cards} 张，应该是 ${FEATURED.length} 张`)
    if (!state.sourceBarHidden) errors.push('电视端首页还显示着接口下拉（会困住遥控器焦点）')
  })

  await step('遥控器：大图、精选条、顶栏之间来回', async () => {
    await page.keyboard.press('ArrowDown')
    await focusOn(page, 'data-featured', '0')
    await page.keyboard.press('ArrowRight')
    await focusOn(page, 'data-featured', '1')
    // 焦点移到哪张卡，大图就切到哪张（文案有 220ms 的淡出，等它换完）
    await page.waitForFunction(title => document.getElementById('heroTitle').textContent === title, FEATURED[1].title, { timeout: 3000 })
    await page.keyboard.press('ArrowLeft')
    await focusOn(page, 'data-featured', '0')
    await page.keyboard.press('ArrowUp')
    await focusOn(page, 'id', 'heroScrim')
    // 顶栏固定在最上方、又被全屏大图盖住，几何算法够不到，只能靠显式接线
    await page.keyboard.press('ArrowUp')
    await focusOn(page, 'header', '')
    await page.keyboard.press('ArrowDown')
    await focusOn(page, 'id', 'heroScrim')
  })

  await step('首屏按 OK：只起播一次，等待层不漏键', async () => {
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await page.keyboard.press('ArrowDown')
    await page.waitForFunction(() => window.__plays.length === 1, null, { timeout: 12000 })
    // 舞台层要 900ms 后才撤：这段时间里多按的键如果穿透，这里就会多出一次起播
    await page.waitForTimeout(700)
    if (await playCount(page) !== 1) errors.push(`首屏 OK 起播了 ${await playCount(page)} 次，应该恰好 1 次`)
    const payload = await lastPlay(page)
    if (payload.name !== CATALOG.featured.name) errors.push(`起播的片名是「${payload.name}」，应该是「${CATALOG.featured.name}」`)
    if (!Array.isArray(payload.lines) || payload.lines.length !== 1) errors.push('只有片名的卡片应该全源找片后带回 1 条线路')
    if (typeof payload.session !== 'string' || !payload.session) errors.push('起播数据没带 session，播放页的事件无法对应')
    // 等待层盖着：刚按的那下「下」不许把焦点挪到被盖住的精选卡上
    const focus = await page.evaluate(FOCUS)
    if (focus.featured) errors.push(`等待层盖着时焦点跑到了第 ${focus.featured} 张精选卡上`)
    await finishPlay(page)
    await focusOn(page, 'id', 'heroScrim')
  })

  await step('网格：一路按下进分类行和海报网格', async () => {
    await pressDownInto(page, '#homeTabs')
    await pressDownInto(page, '#homeGrid')
    await focusOn(page, 'data-browse-title', CATALOG.direct.name)
    await page.keyboard.press('ArrowRight')
    await focusOn(page, 'data-browse-title', CATALOG.mixed.name)
    await page.keyboard.press('ArrowRight')
    await focusOn(page, 'data-browse-title', CATALOG.web.name)
  })

  await step('只有网页线路的片子：给出失败态，而不是一直转圈', async () => {
    const before = await playCount(page)
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => {
      const element = document.querySelector('[data-tv-stage]')
      return !!element && element.classList.contains('is-decision')
    }, null, { timeout: 8000 })
    const failed = await stage(page)
    if (!failed.text.includes('网页')) errors.push(`失败原因没有说明是网页线路：${failed.text}`)
    if (await playCount(page) !== before) errors.push('网页线路不该起播原生播放器，却调用了 play')
    // 失败态里方向键在「重试 / 返回」间移动
    await page.keyboard.press('ArrowRight')
    await focusOn(page, 'stage-back', '')
    // 返回键关掉这一层，焦点回到刚才那张卡
    if ((await page.evaluate(BACK_SCRIPT)) !== true) errors.push('返回键没有被舞台层消费')
    await page.waitForFunction(() => !document.querySelector('[data-tv-stage]'), null, { timeout: 4000 })
    await focusOn(page, 'data-browse-title', CATALOG.web.name)
  })

  await step('混合线路：只把直链交给播放器', async () => {
    await page.keyboard.press('ArrowLeft')
    await focusOn(page, 'data-browse-title', CATALOG.mixed.name)
    await page.keyboard.press('Enter')
    await page.waitForFunction(count => window.__plays.length === count, 2, { timeout: 8000 })
    const payload = await lastPlay(page)
    // 壳只认「线路 + 集」两层结构（见 nativeLines），线路名在 name 上
    const lineNames = payload.lines.map(line => line.name)
    if (payload.lines.length !== 1 || lineNames[0] !== 'kcm3u8') {
      errors.push(`混合片应该只带回 kcm3u8 一条线路，实际：${JSON.stringify(lineNames)}`)
    }
    if (payload.lines.some(isWebLine)) errors.push('交给播放器的线路里有网页线路')
  })

  await step('漏网的网页线路：交给换源，不停在等待层', async () => {
    await page.evaluate(async () => {
      const { state } = await import('/lib/store.js')
      const player = await import('/views/player.js')
      // 正常流程到不了这里（取线路时已经滤掉）；硬塞一条进去，验证兜底
      state.lines.push({
        sourceId: 'demo',
        sourceName: '演示源',
        lineName: 'youku',
        episodes: [{ name: '第1期', url: 'https://v.youku.com/v_show/id_fake.html' }]
      })
      player.playEpisode(state.lines.length - 1, 0, {})
    })
    await page.waitForFunction(() => window.__plays.length === 3, null, { timeout: 12000 })
    const payload = await lastPlay(page)
    if (payload.lines.some(isWebLine)) errors.push('兜底换源后交给播放器的线路里仍有网页线路')
    await finishPlay(page)
  })

  await context.close()

  // 慢片源：取线路要 700ms，这段时间等待层盖着
  const slow = await openTv(browser, base, { detailDelayMs: 700 })
  const slowPage = slow.page

  await step('等待取线路时：连按 OK 不起播两回，返回键直接取消', async () => {
    await pressDownInto(slowPage, '#homeTabs')
    await pressDownInto(slowPage, '#homeGrid')
    await focusOn(slowPage, 'data-browse-title', CATALOG.direct.name)
    await slowPage.keyboard.press('Enter')
    await slowPage.waitForFunction(() => !!document.querySelector('[data-tv-stage]'), null, { timeout: 3000 })
    await slowPage.keyboard.press('Enter')
    await slowPage.keyboard.press('ArrowDown')
    // 等待层是模态层：焦点不许漏到被盖住的卡片上
    const focus = await slowPage.evaluate(FOCUS)
    if (focus.browse && focus.browse !== CATALOG.direct.name) errors.push(`等待层盖着时焦点跑到了「${focus.browse}」上`)
    if ((await slowPage.evaluate(BACK_SCRIPT)) !== true) errors.push('返回键没有被舞台层消费')
    await slowPage.waitForFunction(() => !document.querySelector('[data-tv-stage]'), null, { timeout: 4000 })
    // 被取消的请求回来后也不许起播
    await slowPage.waitForTimeout(1200)
    if (await playCount(slowPage) !== 0) errors.push(`取消后仍然起播了 ${await playCount(slowPage)} 次`)
    await focusOn(slowPage, 'data-browse-title', CATALOG.direct.name)
    // 再按一次 OK 正常起播
    await slowPage.keyboard.press('Enter')
    await slowPage.waitForFunction(() => window.__plays.length === 1, null, { timeout: 8000 })
  })

  await slow.context.close()

  console.log('')
  if (errors.length) {
    console.error(`✗ 发现 ${errors.length} 个电视端问题：`)
    for (const error of errors) console.error('  - ' + error)
    process.exitCode = 1
  } else {
    console.log('电视端冒烟通过：首屏、遥控器焦点、直通起播与失败态都符合预期')
  }
} catch (error) {
  console.error('✗ 电视端冒烟失败：' + (error && error.message ? error.message : error))
  for (const line of errors) console.error('  - ' + line)
  if (currentPage) {
    // 现场数据：起播了几次、舞台层在不在、焦点在哪
    const scene = await currentPage.evaluate(async () => {
      const { state } = await import('/lib/store.js')
      const stage = document.querySelector('[data-tv-stage]')
      const element = document.activeElement
      return {
        plays: window.__plays ? window.__plays.length : null,
        stage: stage ? stage.textContent.replace(/\s+/g, ' ').trim().slice(0, 60) : null,
        focus: element ? (element.getAttribute('data-featured') || element.getAttribute('data-browse-title') || element.id || element.tagName) : null,
        lines: state.lines.length,
        tests: Object.values(state.tests).map(test => `${test.ok ? 'ok' : 'fail'}:${test.reason || test.ms}`).join(','),
        native: state.player.native
      }
    }).catch(() => null)
    console.error('  现场：' + JSON.stringify(scene))
  }
  if (process.env.TV_SMOKE_SHOT && currentPage) {
    await currentPage.screenshot({ path: process.env.TV_SMOKE_SHOT }).catch(() => {})
    console.error('现场截图：' + process.env.TV_SMOKE_SHOT)
  }
  process.exitCode = 1
} finally {
  try { await browser?.close() } catch {}
  if (server) {
    server.close()
    await new Promise(resolve => setTimeout(resolve, 200))
  }
}
