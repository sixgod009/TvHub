// 我的片匣：观看记录与收藏片单，两块都用和首页一致的海报网格。
import { state, persistWatch, persistFavorites } from '../lib/store.js'
import { app, setTitle } from '../lib/ui.js'
import { esc, escAttr, firstChar, timeAgo } from '../lib/text.js'
import { imageUrl } from '../lib/api.js'
import { openTitle, resumeMeta } from '../lib/nav.js'
import { onShellEvent } from '../lib/shell.js'
import { activeSourceGroup, activeSourceGroupId, activeSourceGroupName, recordInActiveGroup } from '../lib/source-groups.js'

export { renderLibrary }

// 片匣的内容在原生播放页里也会变（收藏、新看了一集）：记一份快照，回到页面时变了才重铺
let libraryStamp = ''

function libraryContent() {
  return JSON.stringify([
    activeSourceGroupId(),
    state.favorites.map(record => record && record.key),
    state.watch.map(record => record && [record.key, record.episodeName, Math.round((record.progress || 0) * 20)])
  ])
}

// 卡片带 data-tv-key（「哪部片」），重铺后遥控器焦点能找回原来那张卡
onShellEvent(event => {
  if (!event || event.type !== 'player' || event.event !== 'closed') return
  if (location.hash !== '#/library' || libraryContent() === libraryStamp) return
  renderLibrary()
})

function renderLibrary() {
  setTitle('我的片匣')
  // 观看记录和首页同口径：选了接口组就只列该组的记录，切组后片匣内容跟着换
  const group = activeSourceGroup()
  const watch = state.watch
    .map((record, index) => ({ record, index }))
    .filter(item => item.record && recordInActiveGroup(item.record))
  const favorites = state.favorites.slice()
  libraryStamp = libraryContent()

  app.innerHTML = `
    <section class="library">
      <section class="lib-block">
        <div class="lib-block-head">
          <h2>收藏</h2>
          ${favorites.length ? `<span class="lib-count">${favorites.length} 部</span>` : ''}
        </div>
        ${favorites.length
          ? `<div class="board-grid home-grid lib-grid" id="favoriteGrid" data-nav="grid">${favorites.map(favoriteCard).join('')}</div>`
          : '<div class="empty"><p>还没有收藏。</p></div>'}
      </section>

      <section class="lib-block">
        <div class="lib-block-head">
          <h2>观看记录</h2>
          ${group ? `<span class="lib-scope">${esc(activeSourceGroupName())}</span>` : ''}
          ${watch.length ? `<span class="lib-count">${watch.length} 部</span>` : ''}
        </div>
        ${watch.length
          ? `<div class="board-grid home-grid lib-grid" id="watchGrid" data-nav="grid">${watch.map(item => watchCard(item.record, item.index)).join('')}</div>`
          : `<div class="empty"><p>${group ? `「${esc(activeSourceGroupName())}」里还没有观看记录。` : '还没有观看记录。'}</p></div>`}
      </section>
    </section>
  `

  const watchGrid = document.getElementById('watchGrid')
  watchGrid?.addEventListener('click', event => {
    const remove = event.target.closest('[data-remove-watch]')
    if (remove) {
      state.watch.splice(Number(remove.dataset.removeWatch), 1)
      persistWatch()
      renderLibrary()
      return
    }
    const card = event.target.closest('[data-watch-index]')
    if (!card) return
    const record = state.watch[Number(card.dataset.watchIndex)]
    if (record) openTitle(record.title, record.year, resumeMeta(record))
  })

  const favoriteGrid = document.getElementById('favoriteGrid')
  favoriteGrid?.addEventListener('click', event => {
    const remove = event.target.closest('[data-remove-fav]')
    if (remove) {
      state.favorites.splice(Number(remove.dataset.removeFav), 1)
      persistFavorites()
      renderLibrary()
      return
    }
    const card = event.target.closest('[data-fav-index]')
    if (!card) return
    const record = state.favorites[Number(card.dataset.favIndex)]
    if (!record) return
    openTitle(record.title, record.year, {
      title: record.title,
      year: record.year,
      poster: record.poster,
      sourceId: record.sourceId,
      type: record.type,
      remarks: record.remarks
    })
  })
}

function watchCard(record, index) {
  const percent = Math.round(Math.min(1, Math.max(0, record.progress || 0)) * 100)
  const ep = record.episodeName || (record.episodeIndex > 0 ? `第 ${record.episodeIndex + 1} 集` : '')
  const meta = [percent ? `看到 ${percent}%` : '未开始', timeAgo(record.updatedAt)].filter(Boolean).join(' · ')
  const image = record.poster ? imageUrl(record.poster, record.sourceId) : ''
  return `
    <div class="lib-card" data-index="${index}">
      <button type="button" class="shelf-card" data-watch-index="${index}" data-tv-key="watch:${escAttr(record.key || '')}" aria-label="继续观看《${escAttr(record.title)}》${escAttr(ep)}">
        <span class="shelf-poster">
          <span class="shelf-fallback">${esc(firstChar(record.title))}</span>
          ${image ? `<img src="${escAttr(image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
          ${ep ? `<span class="shelf-tag">${esc(ep)}</span>` : ''}
          <span class="resume-progress"><span style="width:${percent}%"></span></span>
        </span>
        <span class="shelf-name">${esc(record.title)}</span>
        <span class="shelf-meta">${esc(meta)}</span>
      </button>
      <button type="button" class="lib-remove" data-remove-watch="${index}" aria-label="移除观看记录">×</button>
    </div>
  `
}

function favoriteCard(record, index) {
  const image = record.poster ? imageUrl(record.poster, record.sourceId) : ''
  const meta = record.year || '年份未知'
  return `
    <div class="lib-card" data-index="${index}">
      <button type="button" class="shelf-card" data-fav-index="${index}" data-tv-key="fav:${escAttr(record.key || '')}" aria-label="打开《${escAttr(record.title)}》">
        <span class="shelf-poster">
          <span class="shelf-fallback">${esc(firstChar(record.title))}</span>
          ${image ? `<img src="${escAttr(image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
        </span>
        <span class="shelf-name">${esc(record.title)}</span>
        <span class="shelf-meta">${esc(meta)}</span>
      </button>
      <button type="button" class="lib-remove" data-remove-fav="${index}" aria-label="取消收藏">×</button>
    </div>
  `
}
