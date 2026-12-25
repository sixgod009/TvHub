// 媒体地址与线路展示的纯计算：类型判断、代理清单、测速文案、时间格式。
import { state } from './store.js'
import { shell } from './shell.js'

export {
  mediaKind,
  proxyManifestUrl,
  isInsecureLine,
  lineScore,
  lineTest,
  lineTestRank,
  resumeStubIndex,
  lineTestTargets,
  lineIsDirect,
  lineKey,
  lineTag,
  lineQualityLabel,
  lineCaption,
  lineTestState,
  markLineVerified,
  qualityLabelOf,
  hlsErrorText,
  formatClock,
  shortSourceName
}

function shortSourceName(name) {
  return String(name || '线路').replace(/资源$/, '') || '线路'
}

function mediaKind(url) {
  const value = String(url || '')
  const path = value.split(/[?#]/)[0].toLowerCase()
  if (/\.m3u8$/i.test(path) || /[?&](?:type|format)=m3u8/i.test(value)) return 'm3u8'
  if (/\.(?:mp4|webm|m4v|ogv|mov)$/i.test(path)) return 'mp4'
  return 'frame'
}

// 一条线路能不能不靠网页直接播：首集地址是 m3u8 / mp4 这类直链。
// 网页线路是站点的播放页，要放进 iframe 才放得了；电视壳里没有这一层。
function lineIsDirect(line) {
  const url = line && Array.isArray(line.episodes) && line.episodes[0] && line.episodes[0].url
  return !!url && mediaKind(url) !== 'frame'
}

// 续播先插的单集线路只是占位：真实线路回来后按地址优先、线路名兜底找到它并原位替换。
function resumeStubIndex(lines, incoming) {
  const urls = new Set((incoming.episodes || []).map(item => item && item.url).filter(Boolean))
  const byUrl = lines.findIndex(line => line.stub && (line.episodes || []).some(item => item && urls.has(item.url)))
  if (byUrl >= 0) return byUrl
  return lines.findIndex(line => line.stub && line.sourceId === incoming.sourceId && line.lineName === incoming.lineName)
}

function lineKey(line) {
  if (!line) return ''
  return line.sourceId + '|' + String(line.lineName || '') + '|' + String((line.episodes[0] && line.episodes[0].url) || '')
}

// 自动和手动测速都覆盖全部可试线路；播放后再靠并发控制给正片让路。
// 首页接口多的时候线路能到十几条，不再连「已经确定能播的」一起犹豫，
// 按播放器原来的排序（https/m3u8/集数/优先级）从高到低试，先测出能播的尽早起播。
function lineTestTargets(lines, options = {}) {
  const active = lines[options.activeIndex]
  const tested = options.tested || {}
  const testing = options.testing || new Set()
  // 排序要稳定：同分保持原顺序，避免每次刷新线路顺序乱跳
  const candidates = lines
    .map((line, index) => ({ line, index }))
    .sort((a, b) => (lineScore(b.line) - lineScore(a.line)) || (a.index - b.index))
    .map(item => item.line)
  if (active) candidates.unshift(active)

  const seen = new Set()
  const targets = []
  for (const line of candidates) {
    const url = line.episodes && line.episodes[0] && line.episodes[0].url
    if (!url || seen.has(url)) continue
    seen.add(url)
    if (mediaKind(url) === 'frame') continue
    if (Object.prototype.hasOwnProperty.call(tested, url) || testing.has(url)) continue
    targets.push({ line, url, sourceId: line.sourceId })
  }
  return targets
}

// 清单走同源代理补 Referer/跨域，分片地址会被改写成源站绝对地址后直连
function proxyManifestUrl(url, sourceId) {
  if (mediaKind(url) !== 'm3u8') return url
  const line = state.lines[state.lineIndex]
  const source = sourceId || (line && line.sourceId)
  const params = new URLSearchParams({ u: url })
  if (source) params.set('r', source)
  return location.origin + '/api/m3u8?' + params.toString()
}

function isInsecureLine(line) {
  if (typeof location === 'undefined' || location.protocol !== 'https:' || shell.available) return false
  const url = String((line.episodes[0] && line.episodes[0].url) || '')
  return mediaKind(url) !== 'frame' && /^http:/i.test(url)
}

function lineScore(line) {
  const url = String((line.episodes[0] && line.episodes[0].url) || '')
  const kind = mediaKind(url)
  let score = 0
  if (/^https:/i.test(url)) score += 4
  if (kind === 'm3u8') score += 6
  else if (kind === 'mp4') score += 5
  score += Math.min(line.episodes.length, 100) / 100
  score += (100 - Math.min(line.priority || 99, 99)) / 100
  // HTTPS 页面里 hls.js 拉 http 清单会被浏览器直接拦截，别让这类线路排在 https 网页线路前面
  if (isInsecureLine(line)) score -= 12
  return score
}

function lineTest(line) {
  const url = line.episodes[0] && line.episodes[0].url
  if (!url) return undefined
  return Object.prototype.hasOwnProperty.call(state.tests, url) ? state.tests[url] : undefined
}

// 试播通过的排前面，失败的最后；超时算「没测出来」，排在未测速之前、确定失败之后
function lineTestRank(line) {
  const test = lineTest(line)
  if (!test) return 50000
  if (!test.ok) return test.soft ? 40000 : 0
  return 100000 - Math.min(test.ms || 4000, 30000)
}

function qualityLabelOf(height) {
  const value = Number(height) || 0
  if (value >= 2160) return '4K'
  if (value >= 1440) return '2K'
  if (value >= 1080) return '1080p'
  if (value >= 720) return '720p'
  if (value >= 480) return '480p'
  return ''
}

function lineTestState(line) {
  const url = line.episodes[0] && line.episodes[0].url
  // 网页线路是 iframe，没法在本地试播，也不该显示成失败
  if (mediaKind(url) === 'frame') return { text: '网页', tone: '' }
  if (url && state.testing.has(url)) return { text: '试播中…', tone: 'busy' }
  const test = lineTest(line)
  if (!test) return { text: '未测速', tone: '' }
  if (!test.ok) {
    // 超时只是没测出来，点击照样能播，别写成「失败」吓走用户
    if (test.soft) return { text: '未确认', tone: 'warn', hint: `${test.reason || '试播超时'}，可直接点开试播` }
    return { text: test.reason || '无法播放', tone: 'bad' }
  }
  if (test.manual) {
    const quality = qualityLabelOf(test.height)
    return { text: (quality ? quality + ' · ' : '') + '可播放', tone: 'ok' }
  }
  const quality = qualityLabelOf(test.height)
  const text = (test.probeOnly ? '已响应 · ' : quality ? quality + ' · ' : '') + test.ms + 'ms'
  return { text, tone: test.ms < 1200 ? 'ok' : test.ms < 3000 ? 'warn' : 'bad' }
}

// 用户手动点开并真的出画面了：把之前的超时/失败结果改写成已验证，面板别再挂着红字
function markLineVerified(url, height) {
  if (!url) return
  const test = state.tests[url]
  if (test && test.ok) {
    if (height) test.height = Number(height) || test.height
    if (test.probeOnly) {
      test.probeOnly = false
      test.manual = true
    }
    return
  }
  state.tests[url] = { ok: true, ms: 0, height: Number(height) || 0, manual: true, at: Date.now() }
}

function lineQualityLabel(name) {
  const value = String(name || '').toLowerCase()
  if (value.includes('m3u8')) return 'm3u8'
  if (value.includes('mp4')) return 'mp4'
  if (value.includes('yun')) return '网页'
  return '线路'
}

// 同一个片源可能吐出好几条线路（例如爱蛋的 wjm3u8 / kcm3u8 / 1080zyk），
// 只显示片源名会全部撞成「爱蛋」，把线路自己的名字也带上才分得清。
function lineTag(line) {
  const name = String((line && line.lineName) || '').trim()
  if (!name) return ''
  if (/^线路\d*$/.test(name)) return ''
  if (/^(?:yun|youku|qq|iqiyi|mgtv)$/i.test(name)) return '网页'
  if (name === String(line.sourceName || '') || shortSourceName(name) === shortSourceName(line.sourceName)) return ''
  return name.slice(0, 12)
}

function lineCaption(line) {
  return lineTag(line) || lineQualityLabel(line && line.lineName)
}

function hlsErrorText(details) {
  const value = String(details || '')
  if (/manifestLoadTimeOut/i.test(value)) return '清单加载超时'
  if (/levelLoadTimeOut/i.test(value)) return '子清单加载超时'
  if (/fragLoadTimeOut/i.test(value)) return '分片加载超时'
  if (/manifestParsing|levelParsing/i.test(value)) return '清单格式异常'
  if (/manifestLoad/i.test(value)) return '清单加载失败'
  if (/levelLoad/i.test(value)) return '子清单加载失败'
  if (/keyLoad/i.test(value)) return '密钥加载失败'
  if (/fragLoad|fragParsing/i.test(value)) return '分片加载失败'
  if (/bufferAppend|buffer/i.test(value)) return '解码失败'
  return '无法播放'
}

function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  const head = hours ? `${hours}:${String(minutes).padStart(2, '0')}` : String(minutes)
  return `${head}:${String(rest).padStart(2, '0')}`
}
