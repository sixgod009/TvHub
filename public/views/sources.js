// 片源管理：启停、排序、测速、自定义片源与 TVBox 导入。
import { state, STORAGE, persistSkip } from '../lib/store.js'
import { app, setTitle, showToast } from '../lib/ui.js'
import { cssEscape, esc, escAttr, normalizeUrl, tvboxKey } from '../lib/text.js'
import { enabledSources, getJSON } from '../lib/api.js'
import { loadSources, persistSources } from '../lib/source-list.js'
import { activeSourceGroupName, persistSourceGroups, setActiveSourceGroup } from '../lib/source-groups.js'

export { renderSources }

/* ---------------- sources ---------------- */

// 电视端开关：隐藏的 checkbox 不能聚焦，真正可聚焦的是外层 label。
// 但 label 被激活时浏览器会把焦点转给 checkbox，焦点就落到一个看不见的元素上；
// 这里在点击后把焦点还给 label，并同步 aria-checked。
if (typeof document !== 'undefined') {
  document.addEventListener('click', event => {
    const label = event.target && event.target.closest && event.target.closest('.switch')
    if (!label) return
    const input = label.querySelector('input')
    if (!input) return
    requestAnimationFrame(() => {
      label.setAttribute('aria-checked', String(!!input.checked))
      if (document.documentElement.classList.contains('tv') && document.activeElement === input) {
        try {
          label.focus({ preventScroll: true })
        } catch {}
      }
    })
  })
}

function renderSources() {
  setTitle('设置')
  const enabled = enabledSources()
  const sorted = state.sources.slice().sort((a, b) => (a.priority || 99) - (b.priority || 99))
  const skipCount = Object.keys(state.skip.points).length

  app.innerHTML = `
    <section class="sources-page">
      <div class="page-head">
        <h1>设置</h1>
        <a class="gh-link" href="https://github.com/wu529778790/TvHub" target="_blank" rel="noopener noreferrer" aria-label="在 GitHub 上查看 TvHub 源码">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 .5C5.73.5.5 5.73.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.53-1.34-1.29-1.7-1.29-1.7-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.23-1.28-5.23-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11 11 0 0 1 5.79 0c2.21-1.49 3.18-1.18 3.18-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.42-2.69 5.39-5.25 5.68.41.36.78 1.06.78 2.14 0 1.55-.01 2.8-.01 3.18 0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.73 18.27.5 12 .5z"/></svg>
          <span>GitHub</span>
        </a>
      </div>

      <section class="preference-panel" aria-labelledby="playPreferenceTitle">
        <h2 id="playPreferenceTitle">播放偏好</h2>
        <div class="source-row preference-row">
          <label class="switch" role="switch" tabindex="0" aria-checked="${state.skip.auto !== false}" aria-label="自动跳过片头片尾">
            <input type="checkbox" id="settingsSkipAuto"${state.skip.auto !== false ? ' checked' : ''}>
            <span></span>
          </label>
          <div class="source-main">
            <strong>自动跳过片头片尾</strong>
            <p id="skipPointCount">已记录 ${skipCount} 部影片的片头或片尾</p>
          </div>
          <div class="source-actions">
            <button type="button" id="clearSkipPoints"${skipCount ? '' : ' disabled'}>清除标记</button>
          </div>
        </div>
      </section>

      <section class="source-groups-panel" aria-labelledby="sourceGroupsTitle">
        <div class="settings-section-head"><h2 id="sourceGroupsTitle">常用接口分组</h2></div>
        <p class="source-groups-help">把已添加的接口组成不同分组，在首页选择分组后，搜索和首页片库只会请求该组中已启用的接口。</p>
        <div class="source-group-list" id="sourceGroupList">${renderSourceGroups()}</div>
        <form class="source-group-form" id="sourceGroupForm">
          <input id="sourceGroupName" type="text" placeholder="分组名称，例如：动漫源" maxlength="24" required>
          <label class="source-group-select-all"><input id="sourceGroupSelectAll" type="checkbox"> 全选接口</label>
          <div class="source-group-options" id="sourceGroupOptions">${renderSourceGroupOptions()}</div>
          <div class="source-group-actions">
            <button type="submit" id="saveSourceGroup">添加分组</button>
            <button type="button" class="btn btn-small" id="cancelSourceGroupEdit" hidden>取消编辑</button>
          </div>
        </form>
      </section>

      <div class="settings-section-head">
        <h2>片源管理</h2>
      </div>

      <div class="source-toolbar">
        <span>已启用 <b>${enabled.length}</b> / ${state.sources.length} 个片源 · 搜索时并发请求 ${state.searchConcurrency || 6} 个</span>
        <div class="source-toolbar-actions">
          <button type="button" class="btn btn-small btn-ghost" id="exportSources">导出接口</button>
          <button type="button" class="btn btn-small btn-ghost" id="importSources">导入接口</button>
          <button type="button" class="btn btn-small btn-ghost" id="bulkToggle">批量选择</button>
          <button type="button" class="btn btn-small btn-ghost" id="bulkAll" hidden>全选</button>
          <button type="button" class="btn btn-small btn-danger" id="bulkDelete" hidden>删除所选</button>
          <button type="button" class="btn btn-small" id="resetSources">恢复默认</button>
          <a class="btn btn-small" href="#/">去搜索</a>
        </div>
      </div>

      <input type="file" id="importSourceFile" accept=".json,application/json,text/plain" hidden>

      <div class="source-io-tip" id="sourceIoTip">
        <strong>导入排列规则</strong>
        <ol>
          <li>支持本页「导出接口」生成的 JSON，也认 TVBox 数组、<code>{sites:[…]}</code>、<code>{items:[…]}</code>、<code>{sources:[…]}</code> 这几种写法。</li>
          <li>导入的接口按文件里的 <code>priority</code> 从小到大排；没写 priority 的按它在文件中的出现顺序，接在现有接口后面。</li>
          <li>和现有接口地址重复的会跳过，不会覆盖本地已有的启用状态与顺序。</li>
          <li><code>enabled:false</code> 的接口照样导入，但默认关闭；导入后可以用上移/下移再手动调。</li>
        </ol>
      </div>

      <form class="add-source" id="addSourceForm">
        <input id="newSourceName" type="text" placeholder="名称，例如 我的片源" maxlength="24">
        <input id="newSourceUrl" type="url" placeholder="接口地址，例如 https://example.com/api.php/provide/vod/" required>
        <button type="submit">添加片源</button>
        <p class="source-tip">接口需要支持 ?ac=detail&wd=关键词 搜索和 ?ac=detail&ids=ID 取详情。只接受 http/https 地址。</p>
      </form>

      <form class="tvbox-import" id="tvboxImportForm">
        <div class="tvbox-head">
          <strong>从 TVBox 配置导入</strong>
        </div>
        <div class="tvbox-input">
          <input id="tvboxConfigUrl" type="url" placeholder="配置地址，例如 https://example.com/tvbox.json" required>
          <button type="submit">读取配置</button>
        </div>
        <div class="tvbox-presets" id="tvboxPresets" hidden></div>
        <div class="tvbox-result" id="tvboxResult" hidden></div>
      </form>

      ${state.sources.length ? `
        <div class="source-list is-scroll">
          ${sorted.map((source, index) => sourceRow(source, index, sorted.length)).join('')}
        </div>
      ` : `
        <div class="empty">
          <h2>${state.sourcesError ? '片源列表加载失败' : '还没有片源'}</h2>
          <p>${esc(state.sourcesError || '可以手动添加一个采集接口。')}</p>
          <button type="button" class="btn btn-small" id="retrySources">重新加载</button>
        </div>
      `}
    </section>
  `

  document.getElementById('resetSources')?.addEventListener('click', async () => {
    if (!confirm('恢复默认会丢弃自定义片源和启用状态，确定吗？')) return
    localStorage.removeItem(STORAGE.sources)
    state.sourceGroups = []
    setActiveSourceGroup('all')
    persistSourceGroups()
    await loadSources()
    renderSources()
    showToast('已恢复默认片源')
  })

  document.getElementById('retrySources')?.addEventListener('click', async () => {
    await loadSources()
    renderSources()
    showToast(state.sourcesError || '已重新加载')
  })

  let editingGroupId = ''
  const groupForm = document.getElementById('sourceGroupForm')
  const selectAll = document.getElementById('sourceGroupSelectAll')
  const syncSelectAll = () => {
    const inputs = [...groupForm.querySelectorAll('input[data-group-source]')]
    const checked = inputs.filter(input => input.checked).length
    selectAll.checked = inputs.length > 0 && checked === inputs.length
    selectAll.indeterminate = checked > 0 && checked < inputs.length
    selectAll.disabled = !inputs.length
  }
  selectAll.addEventListener('change', () => {
    groupForm.querySelectorAll('input[data-group-source]').forEach(input => { input.checked = selectAll.checked })
    syncSelectAll()
  })
  groupForm.addEventListener('change', syncSelectAll)
  syncSelectAll()
  groupForm?.addEventListener('submit', event => {
    event.preventDefault()
    const name = document.getElementById('sourceGroupName').value.trim().slice(0, 24)
    const sourceIds = [...groupForm.querySelectorAll('input[data-group-source]:checked')].map(input => input.dataset.groupSource)
    if (!name) return
    if (!sourceIds.length) {
      showToast('至少选择一个接口')
      return
    }
    const duplicate = state.sourceGroups.some(group => group.id !== editingGroupId && group.name.toLocaleLowerCase() === name.toLocaleLowerCase())
    if (duplicate) {
      showToast('这个分组名称已经存在')
      return
    }
    if (editingGroupId) {
      const group = state.sourceGroups.find(item => item.id === editingGroupId)
      if (group) Object.assign(group, { name, sourceIds })
    } else {
      state.sourceGroups.push({ id: 'group-' + Date.now(), name, sourceIds })
    }
    persistSourceGroups()
    renderSources()
    showToast(editingGroupId ? '分组已更新' : '分组已添加')
  })

  document.getElementById('cancelSourceGroupEdit')?.addEventListener('click', () => renderSources())
  document.getElementById('sourceGroupList')?.addEventListener('click', event => {
    const edit = event.target.closest('[data-edit-group]')
    if (edit) {
      const group = state.sourceGroups.find(item => item.id === edit.dataset.editGroup)
      if (!group) return
      editingGroupId = group.id
      document.getElementById('sourceGroupName').value = group.name
      groupForm.querySelectorAll('input[data-group-source]').forEach(input => { input.checked = group.sourceIds.includes(input.dataset.groupSource) })
      syncSelectAll()
      document.getElementById('saveSourceGroup').textContent = '保存分组'
      document.getElementById('cancelSourceGroupEdit').hidden = false
      document.getElementById('sourceGroupName').focus()
      return
    }
    const remove = event.target.closest('[data-delete-group]')
    if (remove) {
      const group = state.sourceGroups.find(item => item.id === remove.dataset.deleteGroup)
      if (!group || !confirm(`删除接口分组「${group.name}」？`)) return
      state.sourceGroups = state.sourceGroups.filter(item => item.id !== group.id)
      persistSourceGroups()
      renderSources()
      showToast('接口分组已删除')
    }
  })

  document.getElementById('sourceGroupList')?.addEventListener('change', event => {
    const input = event.target.closest('[data-use-group]')
    if (!input) return
    setActiveSourceGroup(input.value)
    renderSources()
    showToast(`当前接口组：${activeSourceGroupName()}`)
  })

  document.getElementById('settingsSkipAuto')?.addEventListener('change', event => {
    state.skip.auto = !!event.target.checked
    persistSkip()
    showToast(state.skip.auto ? '已开启自动跳过' : '已关闭自动跳过')
  })

  document.getElementById('clearSkipPoints')?.addEventListener('click', event => {
    const count = Object.keys(state.skip.points).length
    if (!count) return
    if (!confirm(`清除全部 ${count} 部影片的片头片尾标记？收藏和观看记录不会受影响。`)) return
    state.skip.points = {}
    persistSkip()
    const countText = document.getElementById('skipPointCount')
    if (countText) countText.textContent = '已记录 0 部影片的片头或片尾'
    event.currentTarget.disabled = true
    showToast('已清除片头片尾标记')
  })

  const list = document.querySelector('.source-list')
  if (list) {
    document.getElementById('bulkToggle')?.addEventListener('click', () => setBulkMode(!state.bulkMode))
    document.getElementById('bulkAll')?.addEventListener('click', () => {
      const picks = [...document.querySelectorAll('[data-pick]')]
      const allOn = picks.length > 0 && picks.every(input => input.checked)
      picks.forEach(input => { input.checked = !allOn })
      updateBulkBar()
    })
    document.getElementById('bulkDelete')?.addEventListener('click', () => {
      const ids = [...document.querySelectorAll('[data-pick]:checked')].map(input => input.dataset.pick)
      if (!ids.length) return
      const names = ids
        .map(id => state.sources.find(item => item.id === id))
        .filter(Boolean)
        .map(item => item.name)
      const preview = names.slice(0, 5).join('、') + (names.length > 5 ? ` 等 ${names.length} 个` : '')
      if (!confirm(`确定删除这 ${ids.length} 个接口？\n${preview}\n\n分组里引用它们的成员会一起移除。`)) return
      state.sources = state.sources.filter(item => !ids.includes(item.id))
      state.sourceGroups.forEach(group => {
        group.sourceIds = group.sourceIds.filter(id => !ids.includes(id))
      })
      persistSources()
      persistSourceGroups()
      setBulkMode(false)
      renderSources()
      showToast(`已删除 ${ids.length} 个接口`)
    })
    document.getElementById('exportSources')?.addEventListener('click', exportSources)
    document.getElementById('importSources')?.addEventListener('click', () => {
      document.getElementById('importSourceFile')?.click()
    })
    document.getElementById('importSourceFile')?.addEventListener('change', event => {
      const file = event.target.files && event.target.files[0]
      event.target.value = ''
      if (file) importSourcesFromFile(file)
    })

    list.addEventListener('click', event => {
      const test = event.target.closest('[data-test]')
      if (test) {
        const source = state.sources.find(item => item.id === test.dataset.test)
        if (source) testSource(source, test)
        return
      }

      const move = event.target.closest('[data-move]')
      if (move) {
        moveSource(move.dataset.moveId, Number(move.dataset.move))
        return
      }

      const remove = event.target.closest('[data-remove-source]')
      if (remove) {
        const source = state.sources.find(item => item.id === remove.dataset.removeSource)
        if (!source || !source.custom) return
        if (!confirm(`删除自定义片源「${source.name}」？`)) return
        state.sources = state.sources.filter(item => item.id !== source.id)
        state.sourceGroups.forEach(group => { group.sourceIds = group.sourceIds.filter(id => id !== source.id) })
        persistSourceGroups()
        persistSources()
        renderSources()
        showToast('已删除')
      }
    })

    list.addEventListener('change', event => {
      if (event.target.matches && event.target.matches('[data-pick]')) {
        updateBulkBar()
        return
      }
      const input = event.target.closest('[data-toggle]')
      if (!input) return
      const source = state.sources.find(item => item.id === input.dataset.toggle)
      if (!source) return
      source.enabled = input.checked
      persistSources()
      input.closest('.source-row')?.classList.toggle('is-off', !input.checked)
      const enabled = enabledSources().length
      const text = document.querySelector('.source-toolbar span')
      if (text) text.innerHTML = `已启用 <b>${enabled}</b> / ${state.sources.length} 个片源 · 搜索时并发请求 ${state.searchConcurrency || 6} 个`
    })
  }

  const form = document.getElementById('addSourceForm')
  form.addEventListener('submit', event => {
    event.preventDefault()
    const nameInput = document.getElementById('newSourceName')
    const urlInput = document.getElementById('newSourceUrl')
    const url = urlInput.value.trim()
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      showToast('接口地址格式不对')
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      showToast('只支持 http/https 地址')
      return
    }
    if (state.sources.some(item => normalizeUrl(item.url) === normalizeUrl(parsed.toString()))) {
      showToast('这个地址已经添加过了')
      return
    }

    const name = (nameInput.value.trim() || parsed.hostname).slice(0, 24)
    state.sources.push({
      id: 'custom-' + Date.now(),
      name,
      url: parsed.toString(),
      priority: state.sources.length + 1,
      enabled: true,
      note: '自定义采集接口',
      custom: true
    })
    persistSources()
    renderSources()
    showToast('已添加片源')
  })

  const tvboxForm = document.getElementById('tvboxImportForm')
  const loadTvboxConfig = async raw => {
    const input = document.getElementById('tvboxConfigUrl')
    const submit = tvboxForm.querySelector('button[type="submit"]')
    const box = document.getElementById('tvboxResult')
    let parsed
    try {
      parsed = new URL(raw)
    } catch {
      showToast('配置地址格式不对')
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      showToast('只支持 http/https 地址')
      return
    }
    if (input && input.value !== parsed.toString()) input.value = parsed.toString()

    submit.disabled = true
    submit.textContent = '读取中…'
    box.hidden = false
    box.innerHTML = '<p class="tvbox-empty">正在读取配置…</p>'
    try {
      const data = await getJSON('/api/tvbox/import?' + new URLSearchParams({ url: parsed.toString() }))
      renderTvboxResult(box, data)
    } catch (error) {
      box.innerHTML = `<p class="tvbox-empty">${esc(error.message)}</p>`
    } finally {
      submit.disabled = false
      submit.textContent = '读取配置'
    }
  }

  tvboxForm?.addEventListener('submit', event => {
    event.preventDefault()
    loadTvboxConfig(document.getElementById('tvboxConfigUrl').value.trim())
  })

  let presetItems = []
  const presetBox = document.getElementById('tvboxPresets')
  presetBox?.addEventListener('click', event => {
    const chip = event.target.closest('[data-preset]')
    if (!chip) return
    const item = presetItems[Number(chip.dataset.preset)]
    if (!item) return
    presetBox.querySelectorAll('.tvbox-preset.is-active').forEach(el => el.classList.remove('is-active'))
    chip.classList.add('is-active')
    loadTvboxConfig(item.url)
  })

  ;(async () => {
    if (!presetBox) return
    try {
      const data = await getJSON('/api/tvbox/presets')
      presetItems = Array.isArray(data.presets) ? data.presets : []
      if (!presetItems.length) return
      const okCount = presetItems.filter(item => item.status === 'ok').length
      presetBox.hidden = false
      presetBox.innerHTML = `
        <p class="tvbox-presets-head">TVBox 配置预设 <span>${okCount} 个已验证</span></p>
        <div class="tvbox-preset-list">
          ${presetItems.map((item, index) => `
            <button type="button" class="tvbox-preset${item.status === 'ok' ? '' : ' is-unknown'}" data-preset="${index}" title="${esc(item.url)}">${esc(item.name)}</button>
          `).join('')}
        </div>
      `
    } catch {
      // 接口清单拉不到时保持手工粘贴地址
    }
  })()

  document.getElementById('tvboxResult')?.addEventListener('click', event => {
    const toggleAll = event.target.closest('[data-tvbox-all]')
    if (toggleAll) {
      const box = document.getElementById('tvboxResult')
      const checked = toggleAll.dataset.tvboxAll === '1'
      box.querySelectorAll('input[data-tvbox-index]').forEach(input => {
        if (!input.disabled) input.checked = checked
      })
      updateTvboxCount()
      return
    }
    if (event.target.closest('[data-tvbox-import]')) importTvboxSites()
  })

  document.getElementById('tvboxResult')?.addEventListener('change', event => {
    if (event.target.closest('input[data-tvbox-index]')) updateTvboxCount()
  })
}

let tvboxSites = []

function renderTvboxResult(box, data) {
  tvboxSites = Array.isArray(data.sites) ? data.sites : []
  if (!tvboxSites.length) {
    box.innerHTML = `<p class="tvbox-empty">${esc(data.message || '这个配置里没有可导入的 CMS 站点')}</p>`
    return
  }

  const rows = tvboxSites.map((site, index) => {
    const exists = isKnownSite(site)
    return `
      <label class="tvbox-row${exists ? ' is-exists' : ''}">
        <input type="checkbox" data-tvbox-index="${index}"${exists ? ' disabled' : ''}>
        <span class="tvbox-name">${esc(site.name)}</span>
        <code>${esc(site.host || '')}</code>
        <span class="tvbox-flag">${exists ? '已添加' : '可导入'}</span>
      </label>
    `
  }).join('')

  box.innerHTML = `
    <div class="tvbox-bar">
      <span>${data.name ? esc(data.name) + ' · ' : ''}找到 <b>${tvboxSites.length}</b> 个 CMS 站点</span>
      <div class="tvbox-actions">
        <button type="button" class="btn btn-small" data-tvbox-all="1">全选</button>
        <button type="button" class="btn btn-small" data-tvbox-all="0">清空</button>
        <button type="button" class="tvbox-submit" data-tvbox-import>导入选中</button>
      </div>
    </div>
    <div class="tvbox-list">${rows}</div>
  `
  updateTvboxCount()
}

function updateTvboxCount() {
  const box = document.getElementById('tvboxResult')
  const button = box && box.querySelector('[data-tvbox-import]')
  if (!box || !button) return
  const count = box.querySelectorAll('input[data-tvbox-index]:checked').length
  button.textContent = count ? `导入选中（${count}）` : '导入选中'
  button.disabled = count === 0
}

function importTvboxSites() {
  const box = document.getElementById('tvboxResult')
  if (!box) return
  const picks = []
  box.querySelectorAll('input[data-tvbox-index]:checked').forEach(input => {
    const site = tvboxSites[Number(input.dataset.tvboxIndex)]
    if (site) picks.push(site)
  })
  if (!picks.length) {
    showToast('先勾选要导入的站点')
    return
  }

  let added = 0
  for (const site of picks) {
    if (isKnownSite(site)) continue
    state.sources.push({
      id: 'custom-' + Date.now() + '-' + added,
      name: (site.name || 'TVBox 片源').slice(0, 24),
      url: site.api,
      priority: state.sources.length + 1,
      enabled: true,
      note: '来自 TVBox 配置',
      custom: true
    })
    added += 1
  }

  if (!added) {
    showToast('选中的站点都已经添加过了')
    return
  }
  persistSources()
  renderSources()
  showToast(`已导入 ${added} 个片源`)
}

// 内建源公开时只带 host（不带协议和上游地址），自定义源才带 url。
function sourceAddress(source) {
  if (source.url) {
    try {
      const parsed = new URL(source.url)
      return { host: parsed.hostname, pathName: parsed.pathname }
    } catch {}
  }
  const value = String(source.host || '')
  const cut = value.indexOf('/')
  return cut >= 0
    ? { host: value.slice(0, cut), pathName: value.slice(cut) }
    : { host: value, pathName: '' }
}

// 导入 TVBox 配置时认重：完整接口地址 → 域名 → 站点 key，任一对上就算已存在。
function isKnownSite(site) {
  const apiKey = tvboxKey(site.api)
  const host = String(site.host || '').toLowerCase()
  return state.sources.some(item => {
    if (site.key && item.id === site.key) return true
    if (item.url && apiKey && tvboxKey(item.url) === apiKey) return true
    return !!(host && item.host && String(item.host).split('/')[0].toLowerCase() === host)
  })
}

function sourceRow(source, index, total) {
  const { host, pathName } = sourceAddress(source)
  const enabled = source.enabled !== false
  return `
    <div class="source-row${enabled ? '' : ' is-off'}" data-row="${escAttr(source.id)}">
      <label class="source-pick" hidden><input type="checkbox" data-pick="${escAttr(source.id)}" aria-label="选中 ${escAttr(source.name)}"></label>
      <label class="switch" role="switch" tabindex="0" aria-checked="${enabled}" aria-label="启用 ${escAttr(source.name)}">
        <input type="checkbox" data-toggle="${escAttr(source.id)}"${enabled ? ' checked' : ''}>
        <span></span>
      </label>
      <div class="source-main">
        <strong>${esc(source.name)}${source.custom ? '<span class="tag">自定义</span>' : ''}</strong>
        <code>${esc(host)}${esc(pathName)}</code>
        <p>${esc(source.note || '')}</p>
      </div>
      <span class="source-state" data-state="${escAttr(source.id)}">未测试</span>
      <div class="source-actions">
        <button type="button" data-move-id="${escAttr(source.id)}" data-move="-1"${index === 0 ? ' disabled' : ''} aria-label="上移">↑</button>
        <button type="button" data-move-id="${escAttr(source.id)}" data-move="1"${index === total - 1 ? ' disabled' : ''} aria-label="下移">↓</button>
        <button type="button" data-test="${escAttr(source.id)}">测速</button>
        ${source.custom ? `<button type="button" data-remove-source="${escAttr(source.id)}">删除</button>` : ''}
      </div>
    </div>
  `
}

/* ---------------- 导出 / 导入 / 批量删除 ---------------- */

// 导出格式就是本站自己的备份格式：版本、导出时间、顺序都在里面，导回来能原样排好
function exportSources() {
  const sorted = state.sources.slice().sort((a, b) => (a.priority || 99) - (b.priority || 99))
  const payload = {
    version: 1,
    app: 'TvHub',
    exportedAt: new Date().toISOString(),
    count: sorted.length,
    items: sorted.map((source, index) => ({
      order: index + 1,
      id: source.id,
      name: source.name,
      url: source.url,
      priority: source.priority || index + 1,
      enabled: source.enabled !== false,
      note: source.note || '',
      custom: !!source.custom
    }))
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  const stamp = new Date().toISOString().slice(0, 10)
  link.href = url
  link.download = `tvhub-sources-${stamp}.json`
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 3000)
  showToast(`已导出 ${payload.count} 个接口`)
}

// TVBox 配置里站点叫 sites、本站备份叫 items，还有人直接贴一个数组：这几种都认
function pickImportList(data) {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== 'object') return []
  for (const key of ['items', 'sites', 'sources', 'list', 'data']) {
    if (Array.isArray(data[key])) return data[key]
  }
  return []
}

function importEntryOf(entry, index) {
  if (!entry || typeof entry !== 'object') return null
  // TVBox 站点没有 url，接口地址在 api 字段里
  const rawUrl = entry.url || entry.api || entry.apiUrl || ''
  let url = ''
  try {
    const parsed = new URL(String(rawUrl).trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    url = parsed.toString()
  } catch {
    return null
  }
  const name = String(entry.name || entry.title || entry.key || new URL(url).hostname).trim().slice(0, 24)
  const priority = Number.isFinite(Number(entry.priority)) ? Number(entry.priority) : null
  return {
    name,
    url,
    // 没写顺序的排在文件末尾，按出现顺序依次累加
    order: Number.isFinite(Number(entry.order)) ? Number(entry.order) : index + 1,
    priority,
    enabled: entry.enabled !== false && entry.searchable !== false,
    note: String(entry.note || entry.remarks || '导入接口').slice(0, 60)
  }
}

async function importSourcesFromFile(file) {
  let data
  try {
    data = JSON.parse(await file.text())
  } catch {
    showToast('导入失败：文件不是合法的 JSON')
    return
  }
  const list = pickImportList(data)
  if (!list.length) {
    showToast('导入失败：文件里没有接口列表')
    return
  }

  const existing = new Set(state.sources.map(item => normalizeUrl(item.url)))
  const accepted = []
  let skipped = 0
  list.forEach((entry, index) => {
    const parsed = importEntryOf(entry, index)
    if (!parsed) {
      skipped += 1
      return
    }
    const key = normalizeUrl(parsed.url)
    // 文件内部重复的也算跳过，不然同一个接口会进来两遍
    if (existing.has(key)) {
      skipped += 1
      return
    }
    existing.add(key)
    accepted.push(parsed)
  })

  if (!accepted.length) {
    showToast(`没有可导入的接口，跳过 ${skipped} 个`)
    return
  }

  // 排列规则：写了 priority 的按 priority 升序，Priority 相同的按文件顺序；都没写的按出现顺序
  accepted.sort((a, b) => {
    const pa = a.priority == null ? Number.MAX_SAFE_INTEGER : a.priority
    const pb = b.priority == null ? Number.MAX_SAFE_INTEGER : b.priority
    return pa - pb || a.order - b.order
  })

  const base = state.sources.reduce((max, item) => Math.max(max, Number(item.priority) || 0), 0)
  accepted.forEach((entry, index) => {
    state.sources.push({
      id: 'imported-' + Date.now() + '-' + index,
      name: entry.name,
      url: entry.url,
      priority: base + index + 1,
      enabled: entry.enabled,
      note: entry.note,
      custom: true
    })
  })
  persistSources()
  renderSources()
  showToast(`导入完成：新增 ${accepted.length} 个，跳过 ${skipped} 个`)
}

// 批量选择：只切可见性，选中集合存在 DOM 上，翻页/重渲染就清空
function updateBulkBar() {
  const picks = [...document.querySelectorAll('[data-pick]')]
  const checked = picks.filter(input => input.checked).length
  const all = document.getElementById('bulkAll')
  const del = document.getElementById('bulkDelete')
  if (all) {
    all.hidden = !state.bulkMode
    all.textContent = checked && checked === picks.length ? '取消全选' : '全选'
    all.disabled = !picks.length
  }
  if (del) {
    del.hidden = !state.bulkMode
    del.disabled = !checked
    del.textContent = checked ? `删除所选（${checked}）` : '删除所选'
  }
}

function setBulkMode(on) {
  state.bulkMode = !!on
  document.querySelectorAll('[data-pick]').forEach(input => {
    input.closest('.source-pick')?.toggleAttribute('hidden', !on)
    if (!on) input.checked = false
  })
  const toggle = document.getElementById('bulkToggle')
  if (toggle) toggle.textContent = on ? '退出批量' : '批量选择'
  updateBulkBar()
}

function renderSourceGroups() {
  const selected = state.activeSourceGroupId
  return `
    <label class="source-group-choice">
      <input type="radio" name="activeSourceGroup" data-use-group value="all"${selected === 'all' ? ' checked' : ''}>
      <span><strong>全部已启用接口</strong><small>搜索和首页片库使用所有已启用接口</small></span>
    </label>
    ${state.sourceGroups.map(group => `
      <div class="source-group-item">
        <label class="source-group-choice">
          <input type="radio" name="activeSourceGroup" data-use-group value="${escAttr(group.id)}"${selected === group.id ? ' checked' : ''}>
          <span><strong>${esc(group.name)}</strong><small>${group.sourceIds.length} 个接口 · ${group.sourceIds.filter(id => state.sources.some(source => source.id === id && source.enabled !== false)).length} 个已启用</small></span>
        </label>
        <div class="source-group-item-actions"><button type="button" data-edit-group="${escAttr(group.id)}">编辑</button><button type="button" data-delete-group="${escAttr(group.id)}">删除</button></div>
      </div>
    `).join('')}
    ${state.sourceGroups.length ? '' : '<p class="source-groups-empty">还没有自定义分组。</p>'}
  `
}

function renderSourceGroupOptions() {
  if (!state.sources.length) return '<p class="source-groups-empty">请先添加接口，再创建分组。</p>'
  return state.sources.slice().sort((a, b) => (a.priority || 99) - (b.priority || 99)).map(source => `
    <label><input type="checkbox" data-group-source="${escAttr(source.id)}"><span>${esc(source.name)}${source.enabled === false ? '（已停用）' : ''}</span></label>
  `).join('')
}

function moveSource(id, delta) {
  const sorted = state.sources.slice().sort((a, b) => (a.priority || 99) - (b.priority || 99))
  const index = sorted.findIndex(item => item.id === id)
  const target = index + delta
  if (index < 0 || target < 0 || target >= sorted.length) return

  const [item] = sorted.splice(index, 1)
  sorted.splice(target, 0, item)
  sorted.forEach((source, order) => { source.priority = order + 1 })
  state.sources = sorted
  persistSources()
  renderSources()
}

async function testSource(source, button) {
  const stateBox = document.querySelector(`[data-state="${cssEscape(source.id)}"]`)
  button.disabled = true
  if (stateBox) {
    stateBox.textContent = '测试中'
    stateBox.className = 'source-state'
  }

  try {
    const params = new URLSearchParams()
    if (source.custom) params.set('url', source.url)
    else params.set('source', source.id)
    const data = await getJSON('/api/ping?' + params)
    if (data.ok) {
      if (stateBox) {
        stateBox.textContent = data.ms + ' ms'
        stateBox.className = 'source-state ok'
      }
      showToast(`${source.name} 可用 · ${data.ms}ms`)
    } else {
      if (stateBox) {
        stateBox.textContent = '失败'
        stateBox.className = 'source-state bad'
      }
      showToast(`${source.name}：${data.error || '连接失败'}`)
    }
  } catch (error) {
    if (stateBox) {
      stateBox.textContent = '失败'
      stateBox.className = 'source-state bad'
    }
    showToast(`${source.name}：${error.message}`)
  } finally {
    button.disabled = false
  }
}
