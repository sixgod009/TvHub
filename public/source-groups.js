// 用户自定义接口组：组成员按 source id 保存，当前选组跨刷新保留。
import { state, STORAGE, readJSON, writeJSON } from './store.js'

export {
  activeSourceGroup,
  activeSourceGroupId,
  activeSourceGroupName,
  activeSources,
  recordInActiveGroup,
  setActiveSourceGroup,
  persistSourceGroups
}

const ALL_GROUP_ID = 'all'

loadSourceGroups()

function loadSourceGroups() {
  const raw = readJSON(STORAGE.sourceGroups, [])
  state.sourceGroups = Array.isArray(raw)
    ? raw.filter(group => group && typeof group === 'object').map((group, index) => ({
      id: String(group.id || `group-${index + 1}`),
      name: String(group.name || '').trim().slice(0, 24),
      sourceIds: [...new Set((Array.isArray(group.sourceIds) ? group.sourceIds : []).map(String).filter(Boolean))]
    })).filter(group => group.name && group.id !== ALL_GROUP_ID)
    : []
  const storedId = readJSON(STORAGE.activeSourceGroup, ALL_GROUP_ID)
  state.activeSourceGroupId = state.sourceGroups.some(group => group.id === storedId) ? storedId : ALL_GROUP_ID
}

function persistSourceGroups() {
  writeJSON(STORAGE.sourceGroups, state.sourceGroups)
  if (!state.sourceGroups.some(group => group.id === state.activeSourceGroupId)) {
    state.activeSourceGroupId = ALL_GROUP_ID
  }
  writeJSON(STORAGE.activeSourceGroup, state.activeSourceGroupId)
}

function activeSourceGroup() {
  return state.sourceGroups.find(group => group.id === state.activeSourceGroupId) || null
}

function activeSourceGroupName() {
  const group = activeSourceGroup()
  return group ? group.name : '全部已启用接口'
}

function activeSourceGroupId() {
  const group = activeSourceGroup()
  return group ? group.id : ALL_GROUP_ID
}

function activeSources(sources = state.sources) {
  const group = activeSourceGroup()
  const enabled = sources.filter(source => source.enabled !== false)
  return group ? enabled.filter(source => group.sourceIds.includes(String(source.id))) : enabled
}

function setActiveSourceGroup(id) {
  const value = String(id || ALL_GROUP_ID)
  state.activeSourceGroupId = value === ALL_GROUP_ID || state.sourceGroups.some(group => group.id === value)
    ? value
    : ALL_GROUP_ID
  writeJSON(STORAGE.activeSourceGroup, state.activeSourceGroupId)
  return state.activeSourceGroupId
}

// 观看记录跟着分组走：没选分组时全显示；选了分组只显示来自该组接口的记录。
// 旧记录没有 groupIds 字段，按当时记录的接口 id 现算一次，不会因为升级就全部消失。
function recordInActiveGroup(record) {
  const group = activeSourceGroup()
  if (!record || !group) return !!record
  const ids = Array.isArray(record.groupIds) && record.groupIds.length
    ? record.groupIds.map(String)
    : (record.sourceId ? [String(record.sourceId)] : [])
  if (ids.includes(group.id)) return true
  if (record.sourceId && group.sourceIds.includes(String(record.sourceId))) return true
  return ids.some(id => group.sourceIds.includes(id))
}
