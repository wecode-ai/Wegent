import { wegent } from './wegent.js'
import { parseInput, status, triage, OrderedQueue, ComplaintSearch } from './triage.js'

const el = id => document.getElementById(id)
const labels = {
  all: '全部',
  pending: '待分析',
  auto: '自动处理',
  review: '待审核',
  approved: '已审核',
}
const storage = { scope: 'project', collection: 'support' }
const date = iso => new Date(iso).toLocaleString('zh-CN', { hour12: false })
let app
let revisions = new Map()
let remainingImport = []
let items = []
let selected = null
let filter = 'all'
let busy = false
let loaded = false
let processing = null
let visible = []
let editing
let subscribed = false
let changeSequence = 0
let pendingWrite
const drafts = new Map()
let keyword = ''
const pageSize = 50
let cursor
let pageIndex = 0
let search = new ComplaintSearch()
let matches = new OrderedQueue([])
let totals = {}
let pending = 0
let failures = 0
let dirty = false

function syncDrafts() {
  const next = drafts.size > 0
  if (dirty === next) return
  dirty = next
  app.ui.setDirty({ dirty }).catch(() => {
    setText('error', '草稿状态未同步，请在离开前复制尚未提交的内容。')
    el('error').hidden = false
  })
}

function setText(id, text) {
  el(id).textContent = text
}

function filterBy(next) {
  filter = next
  pageIndex = 0
  render()
}

function action(testId, text, onClick) {
  const button = document.createElement('button')
  button.dataset.testid = testId
  button.textContent = text
  button.onclick = onClick
  return button
}

function renderQueue() {
  const searchResults = search.query(items, keyword)
  totals = { all: searchResults.length }
  for (const item of searchResults) totals[status(item)] = (totals[status(item)] ?? 0) + 1
  matches = new OrderedQueue(
    searchResults.filter(item => filter === 'all' || status(item) === filter)
  )
  renderFilters()
  const position = matches.rank(selected) ?? -1
  pageIndex = position < 0 ? 0 : Math.floor(position / pageSize)
  renderPage()
}

function renderFilters() {
  el('filters').replaceChildren(
    ...Object.entries(labels).map(([key, label]) => {
      const button = action('support-filter-' + key, label + '  ' + (totals[key] ?? 0), () =>
        filterBy(key)
      )
      button.disabled = busy && key !== 'all'
      button.setAttribute('aria-pressed', key === filter)
      return button
    })
  )
}

function renderPage() {
  const start = pageIndex * pageSize
  visible = matches.page(start, pageSize)
  const hasMore = !!cursor
  el('pagination').hidden = !hasMore && items.length <= pageSize
  el('previous').disabled = busy || !pageIndex
  el('next').disabled = busy || (start + visible.length >= matches.length && !hasMore)
  el('full').hidden = !hasMore
  el('full').disabled = busy
  setText('range', hasMore ? '仅已载入 ' + items.length + ' 条' : '全部 ' + items.length + ' 条')
  setText(
    'queueTitle',
    '反馈队列 · ' +
      matches.length +
      (matches.length > pageSize ? ' · 第 ' + (pageIndex + 1) + ' 页' : '')
  )
  if (!visible.some(item => item.id === selected)) selected = visible[0]?.id
  const queue = el('queue')
  const active = new Set(visible.map(item => item.id))
  for (const child of Array.from(queue.children)) {
    if (!active.has(child.dataset.id)) child.remove()
  }
  visible.forEach((item, index) => {
    const current = queue.children[index]
    if (current?.dataset.id !== item.id) {
      queue.insertBefore(createRow(item), current ?? null)
    } else {
      if (current.title !== item.title) {
        current.title = item.title
        current.children[1].textContent = item.title
      }
      updateBadge(current.lastElementChild, item)
    }
  })
}

function createRow(item) {
  const button = action('support-case-' + item.id, '', () => select(item.id))
  button.dataset.id = item.id
  button.title = item.title
  const id = document.createElement('small')
  id.textContent = item.id
  const title = document.createElement('span')
  title.textContent = item.title
  const badge = document.createElement('b')
  updateBadge(badge, item)
  button.append(id, title, badge)
  return button
}

function updateBadge(badge, item) {
  const state = status(item)
  const text =
    processing === item.id
      ? '分析中'
      : item.decision?.failed && !item.review
        ? '异常转审'
        : labels[state]
  if (badge.dataset.state !== state) badge.dataset.state = state
  if (badge.textContent !== text) badge.textContent = text
}

function historyRow(label, at, detail) {
  const row = document.createElement('li')
  const title = document.createElement('strong')
  const timestamp = document.createElement('time')
  const note = document.createElement('p')
  title.textContent = label
  timestamp.dateTime = at
  timestamp.textContent = date(at)
  note.textContent = detail
  row.append(title, timestamp, note)
  return row
}

function showHistory(item) {
  const { decision, review } = item
  const events = []
  if (item.imported)
    events.push(historyRow('导入队列', item.imported.at, '导入人 ' + item.imported.userId))
  if (decision)
    events.push(
      historyRow(
        decision.failed
          ? '异常转人工'
          : decision.route === 'review'
            ? '转交人工审核'
            : '自动处理完成',
        decision.at,
        decision.model
      )
    )
  if (review)
    events.push(
      historyRow(
        review.reply === decision.reply ? '原稿通过' : '修改后通过',
        review.at,
        '审核人 ' + review.userId
      )
    )
  el('timeline').replaceChildren(...events)
}

function select(id) {
  selected = id
  const index = visible.findIndex(item => item.id === id)
  const item = visible[index]
  const queue = el('queue')
  queue.querySelector('[aria-current]')?.removeAttribute('aria-current')
  el('detail').hidden = !item
  el('empty').hidden = !!item
  if (!item) {
    setText(
      'empty',
      !loaded
        ? '未加载投诉队列'
        : items.length
          ? keyword
            ? '没有找到匹配的投诉'
            : '当前分类暂无投诉'
          : '导入投诉后，使用 AI 批量分析并审核拟答复'
    )
    return
  }
  const button = queue.children[index]
  button.setAttribute('aria-current', 'true')
  button.scrollIntoView({ block: 'nearest' })
  document.querySelector('article').scrollTop = 0
  const { decision, review } = item
  showHistory(item)
  setText('identifier', item.id)
  setText('status', processing === id ? '分析中' : labels[status(item)])
  el('status').dataset.state = status(item)
  setText('title', item.title)
  setText('message', item.message)
  setText(
    'verdict',
    decision?.failed
      ? '分析失败 · 转人工'
      : decision
        ? 'AI 初判 · ' + (decision.route === 'auto' ? '自动处理' : '转人工审核')
        : '等待 AI 分析'
  )
  el('verdict').dataset.error = !!decision?.failed
  setText('source', decision ? decision.model + ' · ' + date(decision.at) : '')
  setText('reason', decision?.reason || '')
  el('suggestion').hidden = !decision?.reply
  setText('reply', decision?.reply || '')
  el('review').hidden = status(item) !== 'review' || !canEdit()
  el('review').disabled = busy || !loaded
  el('record').hidden = !review
  if (review) {
    setText('reviewer', '审核人 ' + review.userId + ' · ' + date(review.at))
    setText(
      'reviewed',
      review.reply === decision.reply ? '原稿通过' : '修改后通过 · ' + review.reply
    )
  }
}

function canEdit() {
  return ['Owner', 'Maintainer', 'Developer'].includes(app?.context.user.role)
}

function render() {
  renderQueue()
  select(selected)
  el('refresh').disabled = busy
  el('import').disabled = busy || !loaded || !canEdit()
  updateProgress()
}
function updateProgress() {
  el('analyze').disabled = el('import').disabled || !pending
  setText(
    'analyze',
    pending ? (cursor ? '分析已载入 · ' : 'AI 批量分析 · ') + pending : 'AI 批量分析'
  )
  el('analyze').title = '分析已载入的所有未初判投诉，包含当前筛选外的投诉'
  const prefix = processing
    ? '分析中 ' + processing
    : busy
      ? '处理中…'
      : !loaded
        ? '请刷新'
        : canEdit()
          ? '项目队列'
          : '只读'
  setText(
    'progress',
    prefix +
      ' · ' +
      (items.length - pending) +
      '/' +
      items.length +
      ' 已分析' +
      (failures ? ' · ' + failures + ' 条失败转审' : '')
  )
}

async function run(task, reviewing = false) {
  if (busy) return
  busy = true
  el('error').hidden = true
  try {
    if (!reviewing) render()
    await task()
  } catch (error) {
    loaded = false
    setText('error', '操作未完成，请刷新确认队列状态。' + error.message)
    el('error').hidden = false
  } finally {
    busy = false
    processing = null
    if (!reviewing) render()
    else {
      if (!loaded) {
        el('analyze').disabled = true
        el('import').disabled = true
      }
      renderPage()
      select(selected)
    }
  }
}

function changesPending() {
  changeSequence++
  setText('refresh', '刷新 · 有变更')
  if (el('reviewDialog').open && !busy) {
    setText('reviewNotice', '项目数据可能已变化。草稿留在本页，建议先保留待审核，刷新后再复核。')
  }
}

function dataChanged(event) {
  if (event.type !== 'data.changed') return
  if (event.collection && event.collection !== storage.collection) return
  if (event.key && event.revision != null) {
    if (revisions.get(event.key) === event.revision) return
    if (pendingWrite?.key === event.key && pendingWrite.revision === event.revision) return
  }
  changesPending()
}

async function load(extend = false, full = false) {
  app ??= await wegent.ready()
  if (!subscribed) {
    await app.events.subscribe({ type: 'data.changed' })
    app.on('events.notify', dataChanged)
    app.on('events.resync', changesPending)
    subscribed = true
  }
  const sequence = changeSequence
  const records = []
  const nextRevisions = new Map()
  let nextCursor = extend ? cursor : undefined
  do {
    const page = await app.data.list({ ...storage, limit: pageSize, cursor: nextCursor })
    for (const { key, value, revision } of page.items) {
      if (
        typeof value?.id !== 'string' ||
        key !== caseKey(value.id) ||
        !value.imported?.at ||
        nextRevisions.has(key)
      ) {
        throw new Error('队列数据不符合当前版本，已保留原记录。')
      }
      if (extend && revisions.has(key)) continue
      nextRevisions.set(key, revision)
      records.push(value)
    }
    nextCursor = page.nextCursor
  } while (full && nextCursor)
  cursor = nextCursor
  records.sort(
    (a, b) =>
      a.imported.at.localeCompare(b.imported.at) || a.imported.position - b.imported.position
  )
  if (extend) {
    for (const [key, revision] of nextRevisions) revisions.set(key, revision)
    for (const record of records) items.push(record)
    if (!full) selected = records[0]?.id
  } else {
    revisions = nextRevisions
    items = records
    search = new ComplaintSearch()
    pending = 0
    failures = 0
  }
  for (const item of records) {
    if (!item.decision) pending++
    if (item.decision?.failed) failures++
  }
  remainingImport = remainingImport.filter(item => !revisions.has(caseKey(item.id)))
  loaded = true
  if (!extend) el('queue').replaceChildren()
  if (!extend && sequence === changeSequence) setText('refresh', '刷新')
}

// Fixed-width code units keep case-sensitive IDs distinct under database collations.
function caseKey(id) {
  let key = 'case-'
  for (let i = 0; i < id.length; i++) key += id.charCodeAt(i).toString(16).padStart(4, '0')
  return key
}

async function save(item, changes) {
  const key = caseKey(item.id)
  const revision = revisions.get(key) ?? 0
  pendingWrite = { key, revision: revision + 1 }
  try {
    const record = await app.data.put({ ...storage, key, revision, value: { ...item, ...changes } })
    revisions.set(key, record.revision)
    Object.assign(item, changes)
  } catch (error) {
    if (error.code === 'CONFLICT') throw new Error(item.id + ' 已被其他成员更新，未覆盖其内容。')
    throw error
  } finally {
    pendingWrite = undefined
  }
}

async function importCases(imported) {
  const at = new Date().toISOString()
  const userId = app.context.user.id
  clearSearch()
  filter = 'all'
  for (const [position, item] of imported.entries()) {
    try {
      await save(item, { imported: { at, userId, position: items.length } })
      items.push(item)
      pending++
      if (!position) selected = item.id
    } catch (error) {
      remainingImport = imported.slice(position)
      throw new Error(
        '已确认导入 ' +
          position +
          '/' +
          imported.length +
          ' 条，刷新后可重新打开导入框继续。' +
          error.message
      )
    }
  }
  remainingImport = []
}

function markProgress(item, analyzing) {
  const index = matches.rank(item.id)
  processing = analyzing ? item.id : null
  if (!analyzing) {
    pending--
    if (item.decision.failed) failures++
    if (index !== undefined) {
      totals.pending--
      totals[status(item)] = (totals[status(item)] ?? 0) + 1
      for (const [i, key] of Object.keys(labels).entries()) {
        el('filters').children[i].textContent = labels[key] + '  ' + (totals[key] ?? 0)
      }
    }
  }
  updateProgress()
  if (index === undefined) return
  if (pageIndex !== Math.floor(index / pageSize)) {
    pageIndex = Math.floor(index / pageSize)
    renderPage()
  }
  const badge = el('queue').children[index % pageSize].lastElementChild
  badge.dataset.state = status(item)
  badge.textContent = analyzing
    ? '分析中'
    : item.decision.failed
      ? '异常转审'
      : labels[status(item)]
  select(item.id)
}

async function analyze() {
  for (const item of items) {
    if (item.decision) continue
    markProgress(item, true)
    const decision = await triage(app, item)
    await save(item, { decision })
    markProgress(item, false)
  }
  selected = items[0]?.id
}

function clearSearch() {
  keyword = ''
  el('search').value = ''
}

el('history').onclick = () => {
  const expanded = el('context').classList.toggle('expanded')
  el('history').setAttribute('aria-expanded', expanded)
  if (expanded) el('context').scrollIntoView({ block: 'nearest' })
}

el('search').oninput = () => {
  keyword = el('search').value.trim().toLowerCase()
  render()
}

el('previous').onclick = () => {
  pageIndex--
  renderPage()
  select(selected)
}
el('next').onclick = () => {
  if ((pageIndex + 1) * pageSize >= matches.length) return run(() => load(true))
  pageIndex++
  renderPage()
  select(selected)
}
el('full').onclick = () => run(() => load(true, true))
el('refresh').onclick = () => run(load)
el('analyze').onclick = () => {
  clearSearch()
  filter = 'all'
  run(analyze)
}
el('import').onclick = () => {
  el('file').value = ''
  el('payload').value = remainingImport.length ? JSON.stringify(remainingImport, null, 2) : ''
  el('invalid').hidden = true
  el('importDialog').showModal()
}
el('cancelImport').onclick = () => el('importDialog').close()
el('file').onchange = async () => {
  const file = el('file').files[0]
  if (!file) return
  try {
    el('confirmImport').disabled = true
    el('invalid').hidden = true
    const content = await file.text()
    if (file === el('file').files[0]) el('payload').value = content
  } catch {
    el('invalid').hidden = false
    setText('invalid', '无法读取文件，请重新选择。')
  } finally {
    el('confirmImport').disabled = false
  }
}
el('confirmImport').onclick = async () => {
  let imported
  try {
    imported = parseInput(el('payload').value, items)
  } catch (error) {
    el('invalid').hidden = false
    setText('invalid', error.message)
    return
  }
  el('importDialog').close()
  await run(() => importCases(imported))
  el('analyze').focus()
}
el('review').onclick = () => {
  editing = matches.at(matches.rank(selected))
  setText('reviewTitle', '审核 ' + editing.id + ' · ' + editing.title)
  setText('reviewMessage', editing.message)
  setText('reviewReason', editing.decision.reason)
  const retained = drafts.get(editing.id)
  el('draft').value = retained ?? editing.decision.reply
  setText(
    'reviewNotice',
    retained !== undefined
      ? '已恢复本页草稿。请对照最新原文与转交依据重新复核。'
      : '通过后保留 AI 初判、审核人及时间。仍需核实请保留待审核。'
  )
  el('approve').disabled = !el('draft').value.trim()
  el('reviewDialog').showModal()
}
el('draft').oninput = () => {
  if (el('draft').value === editing.decision.reply) drafts.delete(editing.id)
  else drafts.set(editing.id, el('draft').value)
  syncDrafts()
  el('approve').disabled = !loaded || busy || !el('draft').value.trim()
}
el('cancelReview').onclick = () => el('reviewDialog').close()
el('reviewDialog').oncancel = event => {
  if (busy) event.preventDefault()
}
el('approve').onclick = async () => {
  const reply = el('draft').value.trim()
  if (busy || !loaded || !reply || !canEdit() || status(editing) !== 'review') return
  const review = { reply, userId: app.context.user.id, at: new Date().toISOString() }
  drafts.set(editing.id, el('draft').value)
  syncDrafts()
  el('approve').disabled = true
  el('draft').readOnly = true
  el('cancelReview').disabled = true
  await run(async () => {
    const position = matches.rank(editing.id)
    await save(editing, { review })
    drafts.delete(editing.id)
    syncDrafts()
    totals.review--
    totals.approved = (totals.approved ?? 0) + 1
    if (filter === 'review') {
      matches.remove(editing.id)
      const next = position < matches.length ? position : 0
      selected = matches.at(next)?.id
      pageIndex = Math.floor(next / pageSize)
    }
    for (const [index, key] of Object.keys(labels).entries()) {
      el('filters').children[index].textContent = labels[key] + '  ' + (totals[key] ?? 0)
    }
    el('reviewDialog').close()
  }, true)
  el('draft').readOnly = false
  el('cancelReview').disabled = false
  if (!loaded) {
    setText(
      'reviewNotice',
      '未确认保存成功，草稿已保留在本页。请先复制草稿，关闭弹窗并刷新队列，复核最新处理记录后再操作。'
    )
  }
}
document.addEventListener('keydown', event => {
  if (el('importDialog').open && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    el('confirmImport').click()
    return
  }
  if (
    document.querySelector('dialog[open]') ||
    event.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey
  )
    return
  if (event.target === el('search')) {
    if (event.key === 'Escape') {
      event.preventDefault()
      clearSearch()
      render()
      el('search').blur()
    }
    if (event.key === 'Enter') el('search').blur()
    return
  }
  if (event.key === '/') {
    event.preventDefault()
    el('search').focus()
    return
  }
  if (!visible.length) return
  if (event.key.toLowerCase() === 'r' && !el('review').hidden) {
    event.preventDefault()
    el('review').click()
    return
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  event.preventDefault()
  const index = matches.rank(selected) + (event.key === 'ArrowDown' ? 1 : -1)
  const target = matches.at(index)
  if (!target) return
  if (pageIndex !== Math.floor(index / pageSize)) {
    pageIndex = Math.floor(index / pageSize)
    renderPage()
  }
  select(target.id)
})
await run(load)
if (!items.length) el('import').focus()
