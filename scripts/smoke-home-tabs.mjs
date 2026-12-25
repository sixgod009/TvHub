// 首页分类栏回归：使用本地网页和模拟接口，不依赖真实片源。CHROME_BIN 可指定 Chromium 路径。
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const publicDir = fileURLToPath(new URL('../public/', import.meta.url))
const classes = Array.from({ length: 30 }, (_, i) => ({ id: String(i + 1), name: `测试分类${i + 1}` }))
const sources = ['long', 'short'].map(id => ({ id, name: id, enabled: true }))
const browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' })

try {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, hasTouch: true, reducedMotion: 'reduce' })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const { origin, pathname, searchParams } = new URL(route.request().url())
    if (origin !== 'https://tvhub.test') return route.abort()
    if (!pathname.startsWith('/api/')) {
      return route.fulfill({ path: join(publicDir, pathname === '/' ? 'index.html' : pathname) })
    }
    if (pathname === '/api/sources') return route.fulfill({ json: { ok: true, sources } })
    const source = searchParams.get('source')
    const cat = searchParams.get('cat')
    if (cat === 'classes') return route.fulfill({ json: { ok: true, classes: source === 'long' ? classes : classes.slice(0, 2) } })
    const name = [source, cat, searchParams.get('type')].join('-')
    return route.fulfill({ json: { ok: true, items: [{ id: '1', name }], hasMore: false } })
  })

  await page.goto('https://tvhub.test/')
  const tabs = page.locator('#homeTabs')
  const next = page.locator('#homeTabsNext')
  const prev = page.locator('#homeTabsPrev')
  await page.selectOption('#homeSourceMode', 'long')
  await page.waitForSelector('#homeGrid [data-browse-title="long-latest-"]')
  assert.equal(await tabs.getByRole('tab').count(), 31)
  assert.ok(await prev.isDisabled() && await next.isEnabled())

  // 从按钮上拖动，松开后仍应选中「推荐 / 最新」。
  const box = await tabs.boundingBox()
  const y = box.y + box.height / 2
  await page.mouse.move(box.x + 500, y)
  await page.mouse.down()
  await page.mouse.move(box.x + 200, y, { steps: 8 })
  await page.mouse.up()
  const dragged = await tabs.evaluate(el => el.scrollLeft)
  assert.ok(dragged > 250, '鼠标拖动没有带动分类栏')
  await page.mouse.wheel(0, 240)
  await page.waitForFunction(left => document.getElementById('homeTabs').scrollLeft > left, dragged)
  assert.equal(await tabs.locator('.is-active').getAttribute('data-category'), 'latest')

  for (let i = 0; i < 6; i++) {
    if (await tabs.evaluate(el => el.scrollLeft + el.clientWidth >= el.scrollWidth - 1)) break
    await next.click()
  }
  await page.waitForSelector('#homeTabsNext:disabled')
  // 先检查末项完整可见，防止 Playwright 点击时自动滚动掩盖问题。
  assert.ok(await tabs.evaluate(el => el.lastElementChild.getBoundingClientRect().right <= el.getBoundingClientRect().right + 1))
  await tabs.locator('[data-category="native:30"]').click()
  await page.waitForSelector('#homeGrid [data-browse-title="long-native-30"]')
  await prev.click()
  await page.waitForSelector('#homeTabsNext:enabled')
  await page.selectOption('#homeSourceMode', 'short')
  await page.waitForSelector('#homeGrid [data-browse-title="short-latest-"]')
  assert.ok(await prev.isHidden() && await next.isHidden())
  assert.equal(await tabs.evaluate(el => el.scrollLeft), 0)

  // 窄屏用浏览器的触摸输入，确保横滑不会点开另一分类或拖动整个页面。
  await page.setViewportSize({ width: 390, height: 844 })
  await page.selectOption('#homeSourceMode', 'long')
  await page.waitForSelector('#homeGrid [data-browse-title="long-latest-"]')
  const mobile = await tabs.boundingBox()
  const session = await page.context().newCDPSession(page)
  const touch = (type, x) => session.send('Input.dispatchTouchEvent', {
    type, touchPoints: x == null ? [] : [{ x: mobile.x + x, y: mobile.y + mobile.height / 2 }]
  })
  // selectOption 直接修改下拉框，不像手指点击那样会先停下惯性滚动。
  await tabs.evaluate(el => el.addEventListener('scrollend', () => { window.swipeEnded = true }, { once: true }))
  await touch('touchStart', 255)
  for (let x = 225; x >= 15; x -= 30) await touch('touchMove', x)
  await touch('touchEnd')
  await page.waitForFunction(() => window.swipeEnded && document.getElementById('homeTabs').scrollLeft > 100)
  assert.equal(await tabs.locator('.is-active').getAttribute('data-category'), 'latest')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.selectOption('#homeSourceMode', '')
  await page.waitForSelector('#homeTabs [data-category="movie"].is-active')
  assert.equal(await tabs.evaluate(el => el.scrollLeft), 0)
  assert.deepEqual(errors, [])
  console.log('首页分类栏通过：30 个分类、拖动、滚轮、双向翻页、末项取数、切换接口与触屏横滑')
} finally {
  await browser.close()
}
