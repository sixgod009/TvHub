import test from 'node:test'
import assert from 'node:assert/strict'
import {
  esc,
  baseTitle,
  titlesMatch,
  episodeNumber,
  normalizeUrl,
  tvboxKey
} from '../public/lib/text.js'
import { buildGroups, groupTypes } from '../public/lib/group.js'
import { CATEGORIES, categoryById, categoryForBoard } from '../public/lib/categories.js'
import { resumeMeta } from '../public/lib/nav.js'
import { mediaKind, formatClock, resumeStubIndex, lineTestTargets, lineIsDirect, lineTestState, lineTestRank, markLineVerified } from '../public/lib/media.js'
import { state, applyWatchTarget, watchTimeFor } from '../public/lib/store.js'
import { fallbackQueryOf } from '../src/search-title.js'
import { rewriteManifest } from '../src/lib/manifest.js'
import { assertPublicUrl } from '../src/lib/url.js'
import { HttpError } from '../src/lib/errors.js'

test('前端文本工具：转义与片名归一化', () => {
  assert.equal(esc('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;')
  assert.equal(baseTitle(' 庆余年 第二季 [高清] '), '庆余年第二季')
  assert.equal(baseTitle('ＯＰＰＥＮＨＥＩＭＥＲ'), 'oppenheimer')
  assert.equal(baseTitle('沙丘·2'), '沙丘2')
  assert.ok(titlesMatch('沙丘2', '沙丘2 国语'))
  assert.ok(!titlesMatch('沙丘2', '沙丘3'))
})

test('分类与榜单：顶层 type 与榜单一一对应', () => {
  assert.deepEqual(CATEGORIES.map(item => item.id), ['movie', 'uhd', 'series', 'anime', 'variety', 'short'])
  assert.equal(categoryById('series').board, 'tvhot')
  assert.equal(categoryById('unknown').id, 'movie')
  assert.equal(categoryForBoard('top250').id, 'movie')
  assert.equal(categoryForBoard('tvhot').id, 'series')
  assert.equal(categoryForBoard('animation').id, 'anime')
  assert.equal(categoryForBoard('variety').id, 'variety')
  assert.equal(categoryForBoard('nope'), null)

  // 分类页已并进首页：六个分类都靠首页 tab，四个分类各有对应榜单
  assert.deepEqual(
    CATEGORIES.filter(item => item.board).map(item => item.boardLabel),
    ['Top 250', '热播剧', '番剧', '热门综艺']
  )
  assert.equal(categoryById('short').board, '')
  assert.equal(categoryById('uhd').title, '4K')
})

test('前端文本工具：集数、URL 判重', () => {
  assert.equal(episodeNumber('第12集'), 12)
  assert.equal(episodeNumber('EP03'), 3)
  assert.equal(episodeNumber('07'), 7)
  assert.equal(episodeNumber('番外'), null)
  assert.equal(normalizeUrl('HTTPS://Example.com/a//'), 'https://example.com/a')
  assert.equal(tvboxKey('https://example.com/a/'), 'example.com/a')
  assert.equal(groupTypes({ type: '科幻，剧情/动作' }).join('|'), '科幻|剧情|动作')
})

test('前端分组：同名同年合并且多源去重', () => {
  const source = (id, priority) => ({ id, name: id, priority })
  const entries = [
    { source: source('a', 1), item: { name: '沙丘2', year: '2024', episodes: 1, lines: 1, pic: '' } },
    { source: source('a', 1), item: { name: '沙丘2', year: '2024', episodes: 3, lines: 2, pic: 'https://img/x.jpg' } },
    { source: source('b', 2), item: { name: '沙丘2', year: '2024', episodes: 2, lines: 1, pic: '' } },
    { source: source('c', 3), item: { name: '沙丘', year: '2021', episodes: 1, lines: 1, pic: '' } }
  ]

  const groups = buildGroups(entries, '沙丘')
  assert.equal(groups.length, 2)
  assert.equal(groups[0].year, '2021')
  const dune2 = groups.find(group => group.year === '2024')
  assert.equal(dune2.title, '沙丘2')
  assert.equal(dune2.sources.length, 2)
  assert.equal(dune2.sources[0].item.episodes, 3)
  assert.equal(dune2.poster, 'https://img/x.jpg')
})

test('前端分组：没有精确结果时用关键词片段过滤', () => {
  const entries = [
    { source: { id: 'a', priority: 1 }, item: { name: '流浪地球2', year: '2023', episodes: 1, lines: 1, pic: '' } },
    { source: { id: 'b', priority: 2 }, item: { name: '完全无关的片', year: '2023', episodes: 1, lines: 1, pic: '' } }
  ]
  const groups = buildGroups(entries, '流浪地球')
  assert.equal(groups.length, 1)
  assert.equal(groups[0].title, '流浪地球2')
})

test('继续观看元信息保留上次线路与进度', () => {
  const meta = resumeMeta({
    title: '庆余年 第二季',
    year: '2024',
    sourceId: 'source-1',
    sourceName: '片源一',
    sourceUrl: 'https://example.com/api.php/provide/vod/',
    itemId: 42,
    lineName: '线路一',
    episodeName: '第5集',
    episodeUrl: 'https://example.com/05.m3u8',
    time: 318
  })
  assert.equal(meta.resume, true)
  assert.equal(meta.sourceId, 'source-1')
  assert.equal(meta.itemId, 42)
  assert.equal(meta.lineName, '线路一')
  assert.equal(meta.episodeName, '第5集')
  assert.equal(meta.episodeUrl, 'https://example.com/05.m3u8')
  assert.equal(meta.time, 318)
})

test('片名降级搜索', () => {
  assert.equal(fallbackQueryOf('庆余年 第二季 (2024)'), '庆余年')
  assert.equal(fallbackQueryOf('沙丘2'), '')
})

test('m3u8 改写：保留 HLS 变量，嵌套清单走代理', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,URI="{$audio}"',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    'seg1.ts'
  ].join('\n')
  const out = rewriteManifest(text, 'https://cdn.example.com/vod/a.m3u8', 'bfzy')
  assert.match(out, /URI="\{\$audio\}"/)
  assert.match(out, /URI="https:\/\/cdn\.example\.com\/vod\/key\.bin"/)
  assert.match(out, /https:\/\/cdn\.example\.com\/vod\/seg1\.ts/)
})

test('URL 公网校验', () => {
  assert.throws(() => assertPublicUrl('http://127.0.0.1/x'), HttpError)
  assert.throws(() => assertPublicUrl('http://[::1]/x'), HttpError)
  assert.throws(() => assertPublicUrl('https://user:pass@example.com/x'), HttpError)
  assert.throws(() => assertPublicUrl('file:///etc/passwd'), HttpError)
  assert.doesNotThrow(() => assertPublicUrl('https://example.com/api.php'))
})

test('线路类型判断：清单、直链与网页线路', () => {
  assert.equal(mediaKind('https://cdn.example.com/a.m3u8?token=1'), 'm3u8')
  assert.equal(mediaKind('https://cdn.example.com/a.MP4#t=3'), 'mp4')
  assert.equal(mediaKind('https://api.example.com/play?type=m3u8&id=1'), 'm3u8')
  assert.equal(mediaKind('https://v.qq.com/x/cover/abc.html'), 'frame')
  assert.equal(mediaKind(''), 'frame')
})

test('线路能不能直接播：只认首集是直链的，网页线路和空线路都不算', () => {
  const direct = { lineName: 'lzm3u8', episodes: [{ name: '第1集', url: 'https://cdn.example.com/01.m3u8' }] }
  const mp4 = { lineName: 'mp4', episodes: [{ name: '正片', url: 'https://cdn.example.com/a.mp4' }] }
  const web = { lineName: 'youku', episodes: [{ name: '第1期', url: 'https://v.youku.com/v_show/id_fake.html' }] }
  // 电视壳里没有 iframe：网页线路交过去只会停在等待层，取线路时要滤掉
  assert.equal(lineIsDirect(direct), true)
  assert.equal(lineIsDirect(mp4), true)
  assert.equal(lineIsDirect(web), false)
  assert.equal(lineIsDirect({ lineName: '空', episodes: [] }), false)
  assert.equal(lineIsDirect({ lineName: '无地址', episodes: [{ name: '第1集', url: '' }] }), false)
  assert.equal(lineIsDirect(null), false)
})

test('续播占位线路可以被完整线路按地址或名称替换', () => {
  const stub = { stub: true, sourceId: 's1', lineName: '上次线路', episodes: [{ name: '第2集', url: 'https://cdn.example.com/02.m3u8' }] }
  const byUrl = {
    sourceId: 's2',
    lineName: '完整线路',
    episodes: [
      { name: '第1集', url: 'https://cdn.example.com/01.m3u8' },
      { name: '第2集', url: 'https://cdn.example.com/02.m3u8' }
    ]
  }
  const byName = { sourceId: 's1', lineName: '上次线路', episodes: [{ name: '第1集', url: 'https://other.example.com/01.m3u8' }] }
  assert.equal(resumeStubIndex([stub], byUrl), 0)
  assert.equal(resumeStubIndex([stub], byName), 0)
  assert.equal(resumeStubIndex([{ ...stub, stub: false }], byName), -1)
})

test('测速覆盖全部可试线路并跳过已测线路', () => {
  const lines = [
    ...Array.from({ length: 10 }, (_, index) => ({
      sourceId: 's' + index,
      lineName: '线路' + index,
      episodes: [{ name: '第1集', url: `https://cdn.example.com/${index}.m3u8` }]
    })),
    { sourceId: 's9', lineName: '网页', episodes: [{ name: '第1集', url: 'https://v.example.com/play' }] }
  ]
  const targets = lineTestTargets(lines, { activeIndex: 0 })
  assert.equal(targets.length, 10)
  assert.ok(targets.every(item => item.url.includes('.m3u8')))

  const skipTested = lineTestTargets(lines, {
    activeIndex: 0,
    tested: { [lines[0].episodes[0].url]: { ok: true } }
  })
  assert.equal(skipTested.length, 9)
})

test('试播超时不算死线路，点开播放后改判可播放', () => {
  const line = { episodes: [{ name: '第1集', url: 'https://cdn.example.com/a.m3u8' }] }
  const url = line.episodes[0].url
  const untested = { episodes: [{ name: '第1集', url: 'https://cdn.example.com/b.m3u8' }] }
  state.tests = {}

  state.tests[url] = { ok: false, soft: true, reason: '试播超时', ms: 12000 }
  const soft = lineTestState(line)
  assert.equal(soft.text, '未确认')
  assert.equal(soft.tone, 'warn')
  assert.ok(soft.hint.includes('试播超时'))

  state.tests[url] = { ok: false, reason: '分片加载失败', ms: 900 }
  assert.equal(lineTestState(line).tone, 'bad')
  assert.equal(lineTestState(line).text, '分片加载失败')
  assert.ok(lineTestRank(line) === 0)

  state.tests[url] = { ok: false, soft: true, reason: '试播超时', ms: 12000 }
  assert.ok(lineTestRank(untested) > lineTestRank(line))
  assert.ok(lineTestRank(line) > 0)

  markLineVerified(url, 720)
  assert.equal(lineTestState(line).text, '720p · 可播放')
  assert.equal(lineTestState(line).tone, 'ok')

  markLineVerified(url, 1080)
  assert.equal(lineTestState(line).text, '1080p · 可播放')

  state.tests = {}
})

test('下一集不继承上一集进度，同一集同一线路仍可续播', () => {
  const saved = {
    title: '测试剧',
    episodeName: '第1集',
    lineName: 'lzm3u8',
    episodeUrl: 'https://cdn.example.com/1/index.m3u8',
    time: 42,
    duration: 600,
    progress: 0.07,
    episodeTime: 42,
    episodeDuration: 600,
    episodeTimeAt: 111
  }

  // 同一集、同一线路、同一地址重新进入：保留进度，续播照常生效
  const again = applyWatchTarget(saved, { ...saved, updatedAt: 222 })
  assert.equal(again.time, 42)
  assert.equal(again.episodeTime, 42)
  assert.equal(watchTimeFor(again, 'https://cdn.example.com/1/index.m3u8'), 42)

  // 下一集地址和集名都变了：旧记录里的 42 秒不能挂到新地址上
  const next = applyWatchTarget(saved, {
    ...saved,
    episodeName: '第2集',
    episodeUrl: 'https://cdn.example.com/2/index.m3u8',
    updatedAt: 333
  })
  assert.equal(next.time, 0)
  assert.equal(next.duration, 0)
  assert.equal(next.progress, 0)
  assert.equal(next.episodeTime, 0)
  assert.equal(next.episodeDuration, 0)
  assert.equal(next.episodeTimeAt, 0)
  assert.equal(watchTimeFor(next, 'https://cdn.example.com/2/index.m3u8'), 0)

  // 同一集手动换线路：地址变了，也不沿用旧地址的秒数
  const otherLine = applyWatchTarget(saved, {
    ...saved,
    lineName: '其他线路',
    episodeUrl: 'https://cdn.example.com/1/other.m3u8'
  })
  assert.equal(otherLine.episodeTime, 0)
  assert.equal(watchTimeFor(otherLine, 'https://cdn.example.com/1/other.m3u8'), 0)
  assert.equal(watchTimeFor(otherLine, 'https://cdn.example.com/1/index.m3u8'), 0)
})

test('时间格式：一小时以内不显示小时位', () => {
  assert.equal(formatClock(0), '0:00')
  assert.equal(formatClock(75), '1:15')
  assert.equal(formatClock(3725), '1:02:05')
  assert.equal(formatClock(-3), '0:00')
})
