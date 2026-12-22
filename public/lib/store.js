// 全局状态与 localStorage 读写。所有视图共享同一个 state 对象。
import { isRecord } from './text.js'
import { groupKey } from './group.js'

export { STORAGE, state, readJSON, readList, writeJSON, persistWatch, rememberKeyword, readSkip, normalizeSkipSeconds, persistSkip, findWatch }

// 收藏和观看记录都只存本机，写入失败（隐私模式/超额）时静默忽略。
export function persistFavorites() {
  writeJSON(STORAGE.favorites, state.favorites)
}

const STORAGE = {
  sources: 'tvhub:sources:v1',
  sourceGroups: 'tvhub:source-groups:v1',
  activeSourceGroup: 'tvhub:active-source-group:v1',
  favorites: 'tvhub:favorites:v1',
  watch: 'tvhub:watch:v1',
  history: 'tvhub:history:v1',
  skip: 'tvhub:skip:v1'
}

const state = {
  sources: [],
  sourceGroups: [],
  activeSourceGroupId: 'all',
  sourcesVersion: 0,
  sourcesError: '',
  config: null,
  searchConcurrency: 6,
  search: null,
  searchToken: 0,
  searchAbort: null,
  groupsAll: [],
  visibleGroups: [],
  filters: { type: '', year: '' },
  sort: 'relevance',
  episodeOrder: 'asc',
  pendingGroup: null,
  pendingMeta: null,
  group: null,
  detailMeta: null,
  detailQuery: null,
  detailAbort: null,
  detailSearchDone: false,
  lines: [],
  lineFailures: [],
  requestedSources: new Set(),
  linePending: new Set(),
  resumeApplied: false,
  resumePending: false,
  resumeRecord: null,
  linePicked: false,
  playIntent: false,
  autoPlayOnTest: false,
  lineIndex: 0,
  episodeIndex: 0,
  tests: {},
  testing: new Set(),
  lineTesting: false,
  testedCount: 0,
  testToken: 0,
  lineManual: false,
  lineToken: 0,
  routeToken: 0,
  favorites: [],
  watch: [],
  history: [],
  skip: { auto: true, points: {} },
  listScroll: 0,
  listScrollHash: '',
  currentRoute: '',
  // 电视端从卡片直接起播（没有渲染详情页）：线路放不了时在同一块舞台上换源或重试
  directPlay: false,
  player: { token: 0, hls: null, timer: null, playing: false, kind: '', bitrate: 0, closeEpisodePanel: null, tried: new Set(), failedLines: new Set(), lastSave: 0, outroDone: false, native: false, nativeUrl: '', nativeSession: '', nativeReady: false, nativeTime: 0, nativeDuration: 0 },
  // 设置页的批量删除是纯界面状态，不落盘
  bulkMode: false
}

function rememberKeyword(keyword) {
  const value = String(keyword || '').trim()
  if (!value) return
  state.history = [value, ...state.history.filter(item => item !== value)].slice(0, 8)
  writeJSON(STORAGE.history, state.history)
}

function readList(key, isValid) {
  const value = readJSON(key, [])
  if (!Array.isArray(value)) return []
  return isValid ? value.filter(isValid) : value
}

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key)
    return raw ? JSON.parse(raw) : fallback
  } catch {
    return fallback
  }
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {}
}

function persistWatch() {
  writeJSON(STORAGE.watch, state.watch.slice(0, 30))
}

// 观看记录按「片名|年份」索引，播放器、线路定位和详情遮罩共用。
function findWatch(group) {
  if (!group) return null
  const key = groupKey(group)
  return state.watch.find(record => record.key === key) || null
}

function readSkip() {
  const value = readJSON(STORAGE.skip, null)
  const points = {}
  if (isRecord(value) && isRecord(value.points)) {
    for (const [key, point] of Object.entries(value.points)) {
      if (!key || !isRecord(point)) continue
      const intro = normalizeSkipSeconds(point.intro)
      const outro = normalizeSkipSeconds(point.outro)
      if (!intro && !outro) continue
      points[key] = { intro, outro }
    }
  }
  return { auto: !isRecord(value) || value.auto !== false, points }
}

function normalizeSkipSeconds(value) {
  const number = Math.floor(Number(value) || 0)
  return number > 0 && number < 86400 ? number : 0
}

function persistSkip() {
  const entries = Object.entries(state.skip.points)
  if (entries.length > 200) state.skip.points = Object.fromEntries(entries.slice(-200))
  writeJSON(STORAGE.skip, state.skip)
}
