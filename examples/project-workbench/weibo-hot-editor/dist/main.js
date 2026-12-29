import { wegent } from './wegent.js'
import { projectBatch } from './weiboBatch.js'
import {
  canWrite,
  decide,
  editionKey,
  editionStore as store,
  ensure,
  readEdition,
  signalStore,
} from './weiboEdition.js'
import { analyze, connection, hottest, popularConnection, resultData } from './weiboSignals.js'

import { teamStore, pitch, allowed, changePitch, readTicket, hasReceipt } from './weiboTeam.js'
import { newsroom } from './newsroom.js'
import {
  draftControls,
  handoff,
  people,
  restoreRecipient,
  reviewerChanged,
  selectMember,
} from './assignment.js'
import {
  el,
  text,
  viewNames,
  fields,
  renderNavigation,
  renderQueue,
  renderBrief,
  renderEmpty,
  renderActivity,
  variants,
  filterQueue,
  analysisStatus,
} from './render.js'

const marks = new Set()
const observations = new Map()
let app
let current
let checking = false
let looking = false
let postSource
let observing
let proposal
let choice = 0
let busy = false
let dirty = false
let pending
let closed = false
let needsSave = false
let awaitingUpdate = false
let desk
let localIssue
let conflict
let selectedKey
let manuallyEdited = false
let noticeTimer
let invalidateTimer
let lastRoster
let generation = 0
let refreshing = false
let nextRead = 0
let changeScope
let discussionKey
let panelOpen
let mustRender = false
let permissions = new Set()
const local = () => !!localIssue
const blocked = () => busy || closed || !!pending || !!conflict
const writing = () => permissions.has('claim') || permissions.has('save')
const changeByEditor = () => manuallyEdited || choice !== current?.item.choice
const setNotice = (message = '') => {
  clearTimeout(noticeTimer)
  text('notice', message)
}
function notice(message) {
  setNotice(message)
  if (message) noticeTimer = setTimeout(() => setNotice(), 8000)
}

function fail(message = '') {
  el('error').hidden = !message
  text('error', message)
}

function mark(value) {
  marks.add(value)
  if (marks.size > 20) marks.delete(marks.values().next().value)
}

function updateDirty(value) {
  dirty = value
  const changed = dirty || needsSave || !!pending || !!conflict
  if (app && !closed && updateDirty.sent !== changed) {
    updateDirty.sent = changed
    app.ui.setDirty({ dirty: changed }).catch(() => {
      if (!closed) fail('宿主未确认草稿状态，离开前请保留自己的文案。')
    })
  }
}

function analysisSource() {
  return app.context.modelGatewayConfigured && connection(app.context)
}

function access() {
  text('project', app.context.project.name + (app.context.preview ? ' · 临时预览' : ''))
  text(
    'access',
    analysisSource()
      ? '前台跟榜每两分钟检查一次，最多五次。离开或改稿时停止，结果可手动共享。'
      : '在项目设置的「系统接入」中管理热搜来源、采集设备和更新时间。'
  )
  text(
    'model',
    current?.item.edition.model
      ? '本次分析由 ' + current.item.edition.model + ' 生成，仅供参考。'
      : ''
  )
}

function controls() {
  const locked = blocked()
  const switching = locked || dirty || needsSave
  const connected = analysisSource()
  el('import').disabled = switching
  el('popular').hidden = !popularConnection(app.context) || desk.view !== 'feed'
  el('popular').disabled = busy || checking || looking || !!observing || !foreground()
  text('popular', looking ? '查询中…' : '查最热微博')
  el('watch').hidden = !connected
  el('watch').disabled =
    !observing && (!foreground() || switching || looking || checking || !!proposal || local())
  text('watch', observing ? '停止跟榜' : '前台跟榜')
  el('check').disabled =
    switching || looking || checking || !!observing || !connected || !foreground()
  el('check').hidden = !connected && !proposal
  text('check', checking ? '正在检查…' : proposal ? '查看新选题' : '检查变化并分析')
  el('editions').disabled = switching || !desk.issues.length || local()
  el('rank').disabled = el('suggest').disabled = switching || local()
  el('search').disabled = switching
  el('refresh').disabled = busy || closed || !!conflict || (!pending && (needsSave || local()))
  const label = pending ? '核对保存结果' : dirty ? '核对更新' : awaitingUpdate ? '有新进展' : '刷新'
  el('refresh').querySelector('span').textContent = label
  el('refresh').setAttribute('aria-label', label)
  el('refresh').dataset.changed = String(!!pending || awaitingUpdate)
  el('previous').disabled = el('next').disabled = switching
  el('share').hidden = !local() || !canWrite(app.context)
  el('share').disabled = locked || dirty
  el('skip').disabled = locked || dirty
  for (const b of el('views').children) b.disabled = switching || local()
  for (const b of el('queue').children) b.disabled = locked || dirty
  if (current) updateForm()
}

function updateForm() {
  const localEdit = local() && !current.story.blocked
  draftControls({
    item: current.item,
    permissions,
    localEdit,
    editable: localEdit || writing(),
    changed: changeByEditor(),
    locked: blocked(),
    dirty,
    manuallyEdited,
  })
}

function chooseVariant(i) {
  choice = i
  variants(current.item, choice, local() || writing(), chooseVariant)
  inputChanged()
}

function inputChanged() {
  const item = current.item
  const source = item.edition.stories[0]
  const original = choice === item.choice ? item.copy : (source.drafts[choice]?.text ?? '')
  manuallyEdited = el('copy').value !== original
  const changed =
    changeByEditor() || !!el('note').value || !!el('author').value || reviewerChanged()
  if (changed) stopObserving()
  else if (awaitingUpdate) queueMicrotask(scheduleUpdate)
  if (dirty !== changed) {
    updateDirty(changed)
    controls()
  } else updateForm()
}

function loadRecipients() {
  people(desk, current.item, lastRoster === desk.members)
  lastRoster = desk.members
}

function toggleAssignment(open) {
  handoff(open)
  if (!open && el('note').value) discussion(true)
  inputChanged()
}

function updateRoster() {
  const active = desk
  void active.loadMembers().then(() => {
    if (closed || desk !== active) return
    if (desk.memberError) refreshNote()
    if (!current || local() || busy || blocked()) return
    if (!el('author').value && !reviewerChanged() && el('assignment').hidden) loadRecipients()
    renderBrief(current, desk, false)
    renderActivity(current.item, desk)
    render(desk.list(), true)
  })
}

function localEntries() {
  return localIssue.value.stories.map((story, index) => ({
    key: 'local-' + index,
    issue: localIssue,
    story,
    index,
    item: pitch(localIssue.value, story),
    revision: 0,
  }))
}

function discussion(open) {
  panelOpen = open && !local()
  el('collaboration').hidden = !panelOpen
  el('detail').classList.toggle('solo', !panelOpen)
  el('discuss').hidden = local()
  el('discuss').setAttribute('aria-expanded', String(panelOpen))
  const total = current.item.total
  text('discuss', panelOpen ? '收起讨论' : '讨论' + (total ? ' ' + total : ''))
}

function render(entries = local() ? localEntries() : desk.list(), preserve = false) {
  if (closed) return
  renderNavigation(desk, localIssue, entries.length, blocked() || dirty)
  renderQueue(desk, entries, current, row => run(() => open(row)), local())
  renderEmpty(desk, current)
  el('local').hidden = !local()
  const fresh = localIssue?.value ?? desk.issues[0]?.value
  const latest = desk.ranking && !local() ? desk.board : fresh
  text('stamp', latest ? '榜单 ' + latest.end.slice(5, 16) : '')
  analysisStatus(fresh, desk, local())
  el('post').hidden = desk.view !== 'feed' || !postSource
  if (desk.view === 'feed' && !looking && !postSource) {
    const source =
      desk.ranking && !local() ? fresh : (current?.issue?.value ?? current?.item.edition ?? fresh)
    if (source?.popular) displayPost(source.popular, source.end.slice(11, 16))
    else clearPost()
  }
  if (!current) return controls()
  access()
  if (preserve) return controls()
  permissions = local() ? new Set() : allowed(current.item, app.context)
  const newTopic = discussionKey !== current.key
  discussionKey = current.key
  const needsReview = ['review', 'returned'].includes(current.item.phase)
  discussion(needsReview || (newTopic ? !!current.item.total : panelOpen))
  el('conflict').hidden = !conflict
  renderBrief(current, desk, local())
  renderActivity(current.item, desk)
  loadRecipients()
  el('note').value = ''
  choice = current.item.choice
  manuallyEdited = false
  variants(current.item, choice, local() || writing(), chooseVariant)
  if (!local() && !canWrite(app.context))
    text('decision', '当前为只读，可查看选题、稿件和协作记录。')
  controls()
}

async function open(row) {
  selectedKey = row.key
  const next = await desk.hydrate(row)
  if (closed) return
  current = next
  el('sources').open = false
  render()
  el('detail').querySelector('article').scrollTop = el('collaboration').scrollTop = 0
}

function refreshNote() {
  if (app.context.preview) notice('临时预览，离开后不保留修改。')
  else if (desk.memberError) notice('暂时读不到成员名单。可以认领或公开送审，刷新后可重新加载。')
  else if (!canWrite(app.context)) notice('当前为只读。')
}

async function refresh({ manual = false, clear = false, background = false, scope } = {}) {
  const started = generation
  const canApply = () => !closed && (!background || (started === generation && canRefresh()))
  awaitingUpdate = false
  if (manual) updateRoster()
  const before = desk.progress
  const changed = await desk.refresh(canApply, scope)
  if (changed) mustRender = true
  if (!canApply()) return false
  if (!mustRender && background) {
    if (before !== desk.progress) analysisStatus(desk.issues[0]?.value, desk, false)
    return true
  }
  for (const row of desk.issues) if (row.value.origin === 'live') mark(row.value.signature)
  if (clear) selectedKey = undefined
  const entries = desk.list()
  const candidate = entries.find(row => row.key === selectedKey) ?? entries[0]
  const next = await desk.hydrate(candidate, canApply)
  if (!canApply()) return false
  const preserve =
    background &&
    next &&
    current?.key === next.key &&
    next.revision === current.revision &&
    next.issue?.key === current.issue?.key &&
    next.item.edition.signature === current.item.edition.signature
  current = next
  render(entries, preserve)
  mustRender = false
  if (!selectedKey && !background) el('queue').parentElement.scrollTop = 0
  if (manual) refreshNote()
  return true
}

function canRefresh() {
  return (
    foreground() &&
    !blocked() &&
    !dirty &&
    !needsSave &&
    !local() &&
    !checking &&
    !observing &&
    !proposal &&
    el('assignment').hidden &&
    desk.pagination.cursors.length === 1
  )
}

function scheduleUpdate() {
  if (!awaitingUpdate || closed || refreshing || invalidateTimer) return
  if (!canRefresh()) return controls()
  invalidateTimer = setTimeout(refreshInBackground, Math.max(300, nextRead - performance.now()))
}

async function refreshInBackground() {
  invalidateTimer = undefined
  if (closed || !awaitingUpdate) return
  if (!canRefresh()) return controls()
  refreshing = true
  nextRead = performance.now() + 1800
  const scope = desk.period ? teamStore.collection : changeScope
  changeScope = undefined
  try {
    if (!(await refresh({ background: true, scope }))) {
      changeScope = undefined
      awaitingUpdate = true
    }
  } catch {
    if (!closed) {
      fail('暂时无法获取新进展。当前稿件已保留，请手动刷新。')
      controls()
    }
  } finally {
    refreshing = false
    if (!closed) {
      controls()
      scheduleUpdate()
    }
  }
}

function projectChanged(event) {
  if (
    closed ||
    event?.type !== 'data.changed' ||
    (event.collection &&
      ![store.collection, teamStore.collection, signalStore.collection].includes(event.collection))
  )
    return
  if (pending && event.key === pending.key && event.collection === pending.collection) return
  changeScope = awaitingUpdate && changeScope !== event.collection ? undefined : event.collection
  awaitingUpdate = true
  scheduleUpdate()
}

function preview(value) {
  stopObserving()
  localIssue = { key: editionKey(value), revision: 0, value }
  desk.view = 'feed'
  needsSave = false
  updateDirty(false)
  current = localEntries()[0]
  render()
}

async function loadFile(file) {
  ensure(file && file.size <= 64 * 1024, '请选择 64 KiB 以内的选题回放 JSON。')
  const raw = JSON.parse(await file.text())
  if (!closed) preview(readEdition(raw))
}

function resolveCase(latest) {
  const row = {
    key: current.key,
    revision: latest?.revision ?? 0,
    item: latest?.value ?? current.item,
    story: current.story,
    issue: current.issue,
    index: current.index,
  }
  if (latest) desk.remember(latest)
  if (!dirty) {
    current = row
    render()
    fail('同事已更新这条选题，已显示最新进展。之前的操作没有重复提交。')
    return
  }
  conflict = row
  const actions = allowed(row.item, app.context)
  const keep = changeByEditor()
    ? actions.has('save') || actions.has('claim')
    : !!el('note').value ||
      (!!el('author').value && actions.has('assign')) ||
      (reviewerChanged() && actions.has('submit'))
  text('conflict-title', '项目有更新，你的输入仍在上方')
  text(
    'latest',
    [
      row.item.owner ? desk.name(row.item.owner) + ' 的项目版本' : '项目版本',
      row.item.copy,
      row.item.history.at(-1)?.note,
    ]
      .filter(Boolean)
      .join('\n')
  )
  el('conflict').hidden = false
  el('restore').hidden = !keep
  text('restore', changeByEditor() ? '用我的文案继续编辑' : '保留我的修改')
  text('accept', '舍弃本地修改，采用项目版本')
  updateDirty(true)
  el('conflict').scrollIntoView({ block: 'nearest' })
}

function resolveConflict(keep) {
  const note = el('note').value
  const copy = el('copy').value
  const changed = changeByEditor()
  const variant = choice
  const author = el('author').value
  const reviewer = reviewerChanged() ? el('reviewer').value : undefined
  current = conflict
  conflict = undefined
  updateDirty(false)
  fail()
  render()
  if (keep) {
    if (changed) {
      chooseVariant(variant)
      el('copy').value = copy
    }
    el('note').value = note
    const assign = author && permissions.has('assign') && restoreRecipient(desk, 'author', author)
    if (assign) handoff(true)
    else if (note) discussion(true)
    const reviewed =
      reviewer === undefined ||
      (permissions.has('submit') && restoreRecipient(desk, 'reviewer', reviewer))
    inputChanged()
    notice(
      (author && !assign) || !reviewed
        ? '分工已有变化，请重新核对人选和内容。'
        : '已保留本地修改，请核对后手动保存。'
    )
  } else notice('已采用项目最新版。')
}

function statusAfter(action) {
  if (app.context.preview) return '已保存到临时预览。'
  return (
    {
      claim: '已认领，可以开始撰稿。',
      save: '已保存稿件。',
      release: '已释放选题，稿件和记录已保留。',
      submit: '已交给其他编辑复审。',
      reject: '已退回撰稿人修改。',
      approve: '复审通过，稿件已进入待发。',
      pick: '已选为待发，未发博。',
      comment: '已留言。',
      assign: '已分配撰稿人。',
      hold: '选题已暂缓。',
      withdraw: '已撤回，可以继续修改。',
      reopen: '已重新开始撰稿。',
      pickup: '你已接手这条待发文案。',
      relinquish: '已取消接手，其他成员可以跟进。',
      deliver: '已记录交接，未发博。',
    }[action] ?? ''
  )
}

async function confirmed(actual) {
  const edition = pending.collection === store.collection
  const action = edition ? null : pending.value.history.at(-1).action
  pending = null
  localIssue = null
  needsSave = false
  updateDirty(false)
  if (edition) {
    desk.reset()
    current = undefined
    await refresh({ clear: true })
    notice('本期选题已共享。')
    return
  }
  desk.remember(actual)
  const key = actual.key
  selectedKey = key
  const entries = desk.list()
  current = entries.find(row => row.key === key) ?? (await desk.hydrate(entries[0]))
  if (closed) return
  render(entries)
  if (action === 'claim' && current?.key === key) {
    el('copy').focus()
    el('copy').setSelectionRange(el('copy').value.length, el('copy').value.length)
  }
  notice(statusAfter(action))
}

async function reconcile() {
  const { key, revision, value, collection } = pending
  if (collection === store.collection) {
    const actual = await app.data.get({ ...store, key })
    if (closed) return
    if (
      actual?.revision === 1 &&
      JSON.stringify(readEdition(actual.value, true)) === JSON.stringify(value)
    )
      return confirmed(actual)
    pending = null
    updateDirty(dirty)
    fail(
      actual ? '该批次已共享，未覆盖现有内容。可关闭本机预览查看。' : '未确认共享，请检查后重试。'
    )
    return
  }
  const latest = await desk.lookup(key)
  if (closed) return
  if (hasReceipt(latest, pending)) return confirmed(latest)
  pending = null
  updateDirty(dirty)
  if ((latest?.revision ?? 0) === revision) {
    fail('未确认保存。项目版本没变，请核对输入后手动提交。')
    return
  }
  resolveCase(latest)
}

async function write(request) {
  pending = request
  updateDirty(dirty)
  let saved
  try {
    saved = await app.data.put(request)
  } catch {
    if (closed) return
    try {
      return await reconcile()
    } catch {
      if (!closed) fail('保存结果尚未确认，请点「核对保存结果」。核对不会再次写入。')
      return
    }
  }
  if (closed) return
  await confirmed(request.collection === teamStore.collection ? readTicket(saved) : saved)
}

async function perform(action) {
  if (local()) {
    ensure(action === 'pick' || action === 'hold')
    localIssue.value = decide(
      localIssue.value,
      current.index,
      choice,
      el('copy').value,
      action === 'pick',
      app.context.user.id,
      new Date().toISOString()
    )
    current = localEntries()[current.index]
    needsSave = true
    updateDirty(false)
    render()
    notice('仅保存在本机预览中。共享后同事才看得到。')
    return
  }
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), n =>
    n.toString(16).padStart(8, '0')
  ).join('')
  const value = changePitch(
    current.item,
    app.context,
    {
      action,
      id,
      time: new Date().toISOString(),
      note: el('note').value,
      choice,
      copy: el('copy').value,
      to: action === 'submit' ? el('reviewer').value : el('author').value,
    },
    desk.members
  )
  await write({ ...teamStore, key: current.key, revision: current.revision, value })
}

async function manualRefresh() {
  if (pending) return reconcile()
  if (dirty) {
    const latest = await desk.lookup(current.key)
    if (closed) return
    if ((latest?.revision ?? 0) !== current.revision) return resolveCase(latest)
    return notice('当前稿件没有新修改。先保存输入，再刷新列表。')
  }
  return refresh({ manual: true })
}

function foreground() {
  return !closed && !document.hidden && app.context.visible !== false
}

function clearPost() {
  postSource = null
  for (const id of ['post-source', 'post-time', 'post-text', 'post-author']) text(id, '')
  el('post').hidden = true
}

function displayPost(post, time) {
  el('post').hidden = false
  text('post-time', time)
  text('post-author', post.author)
  text('post-source', [post.count + ' 条中最高分 ' + post.score, '微博 ' + post.id].join(' · '))
  text('post-text', post.excerpt)
}

async function lookupPost() {
  const source = popularConnection(app.context)
  if (!source || !foreground() || looking || checking || observing || busy) return
  looking = true
  postSource = source
  controls()
  el('post').hidden = false
  text('post-author', '正在读取实时热门微博…')
  text('post-text', '')
  try {
    const result = await app.connectors.invoke({
      connection: source,
      operation: 'popular',
      input: {},
    })
    if (closed || postSource !== source) return
    const post = hottest(resultData(result))
    const time = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
    displayPost(post, time + ' 北京时间查询')
  } catch {
    if (!closed && postSource === source)
      text('post-author', '未能读取热门微博，请核对只读绑定和来源授权。')
  } finally {
    looking = false
    if (!closed) controls()
  }
}

function stopObserving() {
  if (!observing) return
  clearTimeout(observing.timer)
  observing = null
  if (closed) return
  el('observing').hidden = true
  controls()
}

async function observeNext(session) {
  if (!foreground() || busy || dirty || pending || needsSave || local()) return stopObserving()
  session.count++
  text('observing', '前台跟榜 · ' + session.count + ' / 5 · 离开工作台或改稿即停')
  const again = await check(session)
  if (observing !== session) return
  if (!again || session.count === 5) return stopObserving()
  session.timer = setTimeout(() => observeNext(session), 120000)
  text('observing', '已检查 ' + session.count + ' / 5 · 2 分钟后继续 · 离开工作台或改稿即停')
}

function toggleObservation() {
  if (observing) return stopObserving()
  if (!foreground() || !analysisSource()) return
  observing = { count: 0, seen: new Set() }
  el('observing').hidden = false
  observeNext(observing)
}

async function check(session) {
  if (checking || blocked() || dirty || needsSave) return
  fail()
  if (proposal) {
    const edition = proposal
    proposal = null
    return preview(edition)
  }
  const active = current
  const allowed = () => foreground() && (!session || session === observing)
  const batch = projectBatch(app.call, 'live', observations, canWrite(app.context))
  const seen = {
    has: (key, end) => marks.has(key) || session?.seen.has(key) || batch.has(key, end),
  }
  checking = true
  controls()
  notice('正在查找新进榜和快速上升的话题…')
  try {
    const result = await analyze(
      app,
      seen,
      Date.now(),
      operation => {
        if (allowed())
          notice((operation === 'rising' ? '上升词' : '热门微博') + '未读到，等待其他请求结束。')
      },
      allowed
    )
    if (!allowed()) return
    if (batch.occupied) {
      notice('已有设备正在处理该批次，稍后可刷新项目查看。')
      return true
    }
    if (result.signature) {
      mark(result.signature)
      session?.seen.add(result.signature)
    }
    if (!result.edition) {
      notice(result.notice)
      return !result.incomplete
    }
    if (active === current && !dirty && !needsSave && !pending && !busy)
      return preview(result.edition)
    proposal = result.edition
    notice('新选题已就绪，处理完当前稿件后可查看。')
  } catch (error) {
    if (allowed())
      notice(
        error?.name === 'InputError'
          ? error.message
          : '分析未完成，请核对只读操作、连接器返回值和模型配置。'
      )
  } finally {
    if (!closed) await batch.finish().catch(() => fail('未确认批次释放，稍后再检查。'))
    checking = false
    if (!closed && !allowed() && !local()) notice('已停止检查。')
    if (!closed) controls()
  }
}

async function run(work) {
  if (busy || closed) return
  generation++
  busy = true
  fail()
  controls()
  try {
    await work()
  } catch (error) {
    if (!closed) {
      notice('')
      fail(
        error?.name === 'InputError'
          ? error.message
          : '操作未完成。请检查项目权限或网络后刷新，未自动重试。'
      )
    }
  } finally {
    busy = false
    if (!closed) {
      controls()
      scheduleUpdate()
    }
  }
}

async function switchView(id) {
  selectedKey = undefined
  desk.view = id
  el('search').value = ''
  if (desk.pagination.cursors.length > 1) {
    desk.selectPage(0)
    return refresh({ clear: true })
  }
  desk.period = ''
  const entries = desk.list()
  current = await desk.hydrate(entries[0])
  render(entries)
  el('queue').parentElement.scrollTop = 0
}

function bind() {
  el('select-copy').onclick = () => {
    el('copy').focus()
    el('copy').select()
    notice('已选中完整文案，按系统复制快捷键即可复制。')
  }
  el('more').onclick = () => {
    el('tools').hidden = !el('tools').hidden
    el('more').setAttribute('aria-expanded', String(!el('tools').hidden))
  }
  el('search').oninput = filterQueue
  for (const section of ['rank', 'suggest'])
    el(section).onclick = () =>
      run(async () => {
        const pinned = !!desk.period
        desk.section = section
        if (pinned) {
          desk.period = ''
          return refresh({ clear: true })
        }
        await switchView('feed')
      })
  el('discuss').onclick = () => {
    discussion(!panelOpen)
    if (panelOpen) {
      el('collaboration').scrollIntoView({ block: 'nearest' })
      if (permissions.has('comment') && el('assignment').hidden) el('note').focus()
    }
  }
  el('collapse').onclick = () => {
    discussion(false)
    el('discuss').focus()
  }
  el('handover').onclick = () => toggleAssignment(el('assignment').hidden)
  el('handover-cancel').onclick = () => toggleAssignment(false)
  for (const id of Object.keys(viewNames)) el(id).onclick = () => run(() => switchView(id))
  el('to-feed').onclick = () => run(() => switchView('feed'))
  for (const id of fields) el(id).onclick = () => run(() => perform(id))
  for (const id of ['copy', 'note']) el(id).oninput = inputChanged
  for (const id of ['author', 'reviewer'])
    el(id).oninput = () => {
      selectMember(desk, id)
      inputChanged()
    }
  el('clear').onclick = () => {
    el('note').value = ''
    inputChanged()
  }
  el('restore').onclick = () => resolveConflict(true)
  el('accept').onclick = () => resolveConflict(false)
  el('discard').onclick = () => {
    updateDirty(false)
    render()
    scheduleUpdate()
  }
  el('refresh').onclick = () => run(manualRefresh)
  for (const id of ['previous', 'next'])
    el(id).onclick = () =>
      run(() => {
        desk.selectPage(id === 'next' ? 1 : -1)
        return refresh({ clear: true })
      })
  el('editions').onchange = e =>
    run(async () => {
      desk.period = e.target.value
      selectedKey = undefined
      const entries = desk.list()
      current = await desk.hydrate(entries[0])
      render(entries)
    })
  el('share').onclick = () => run(() => write({ ...store, ...localIssue }))
  el('skip').onclick = () =>
    run(() => {
      localIssue = null
      needsSave = false
      updateDirty(false)
      return refresh({ clear: true })
    })
  el('import').onclick = () => el('file').click()
  el('file').onchange = () => {
    const file = el('file').files[0]
    el('file').value = ''
    if (file) run(() => loadFile(file))
  }
  el('check').onclick = () => check()
  el('popular').onclick = lookupPost
  el('watch').onclick = toggleObservation
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && !closed) {
      stopObserving()
      clearPost()
    }
    if (!closed) {
      controls()
      if (!document.hidden) projectChanged({ type: 'data.changed' })
    }
  })
}

function close() {
  if (closed) return
  closed = true
  clearTimeout(noticeTimer)
  clearTimeout(invalidateTimer)
  stopObserving()
  desk.clear()
  current = pending = localIssue = proposal = conflict = lastRoster = undefined
  if (!el('workspace')) return
  clearPost()
  el('workspace').remove()
  el('tools').remove()
  for (const n of document.querySelectorAll('button,input,select')) n.disabled = true
  fail()
  setNotice('工作台会话已结束，请重新进入项目。')
}

try {
  app = await wegent.ready()
  desk = newsroom(app)
  access()
  bind()
  app.on('session.closed', close)
  if (!app.context.preview) {
    app.on('events.notify', projectChanged)
    app.on('events.resync', () => projectChanged({ type: 'data.changed' }))
    await app.events.subscribe({ type: 'data.changed' })
  }
  let visible = foreground()
  app.on('context.changed', () => {
    if (closed) return
    if (!foreground() || postSource !== popularConnection(app.context)) clearPost()
    if (!foreground() || !analysisSource()) stopObserving()
    access()
    controls()
    const resumed = !visible && foreground()
    visible = foreground()
    if (resumed) projectChanged({ type: 'data.changed' })
  })
  await run(() => refresh({ manual: true }))
  if (!closed) el('loading').hidden = true
} catch {
  el('loading').hidden = true
  fail('请从协作项目的工作台或受控预览中打开。')
}
