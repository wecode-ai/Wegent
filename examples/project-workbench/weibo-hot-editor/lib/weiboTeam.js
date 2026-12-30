import { canWrite, ensure, plain, readEdition } from './weiboEdition.js'
import { fingerprint } from './weiboSignals.js'

// Only the editor writes to this collection. The collector cannot overwrite a draft.
export const teamStore = { scope: 'project', collection: 'hot_desk_assignments_v1' }
export const teamPageSize = 16
export const activityLimit = 32
export const phaseNames = {
  open: '待认领',
  writing: '撰稿中',
  review: '待复审',
  returned: '需修改',
  ready: '待发',
  held: '暂缓',
  delivered: '已交接',
}
export const verbs = {
  claim: '认领选题',
  assign: '转交撰稿',
  release: '释放选题',
  save: '保存稿件',
  submit: '提交复审',
  withdraw: '撤回复审',
  approve: '通过复审',
  reject: '退回修改',
  hold: '暂缓',
  pick: '直接选用',
  reopen: '重新撰稿',
  comment: '留言',
  pickup: '接手待发稿',
  relinquish: '取消接手',
  deliver: '完成交接',
}

// All live sightings of the same topic on a Beijing calendar day refer to one pitch.
// A rehearsal or a file import must never acquire the live desk's assignment.
export function assignmentKey(edition, story) {
  const day = edition.end.slice(0, 10).replaceAll('-', '')
  const name = story.topic.normalize('NFKC').trim().replace(/^#|#$/g, '').trim()
  return (
    String(99999999 - Number(day)).padStart(8, '0') +
    '-' +
    edition.origin +
    '-' +
    fingerprint(name || story.topic)
  )
}

export function pitch(edition, story) {
  const decided = story.state !== 'pending'
  return {
    version: 1,
    edition: { ...edition, stories: [story] },
    phase: decided ? (story.state === 'selected' ? 'ready' : 'held') : 'open',
    owner: story.editor ?? '',
    reviewer: '',
    choice: story.choice ?? 0,
    copy: story.text ?? story.drafts[0]?.text ?? '',
    round: 0,
    total: 0,
    history: [],
  }
}

// Discussion on an unassigned pitch does not freeze the evidence if a later batch
// supplies a usable draft. Once work starts, the exact source stays with the manuscript.
export function combinePitch(record, candidate) {
  if (!record) return candidate
  if (
    record.phase !== 'open' ||
    record.round ||
    record.history.some(e => e.action !== 'comment') ||
    record.total > activityLimit ||
    record.edition.end >= candidate.edition.end
  )
    return record
  return { ...candidate, history: record.history, total: record.total }
}

export function membersById(members) {
  const index = new Map()
  for (const member of members) {
    if (!member.user_id || !member.user_name) continue
    const id = String(member.user_id)
    index.set(id, {
      id,
      name: member.user_name,
      writable: ['Owner', 'Maintainer', 'Developer'].includes(member.role),
    })
  }
  return index
}

const isId = value => typeof value === 'string' && value.length <= 80
const isTime = value =>
  typeof value === 'string' && value.length <= 32 && Number.isFinite(Date.parse(value))
const isCount = value => Number.isSafeInteger(value) && value >= 0
const isCopy = value => typeof value === 'string' && value.length <= 500
const hasOwner = phase => phase !== 'open'

function readActivity(entry) {
  ensure(entry && Object.hasOwn(verbs, entry.action) && isId(entry.id) && entry.id)
  ensure(isId(entry.actor) && entry.actor && isTime(entry.time) && isId(entry.to))
  ensure(typeof entry.note === 'string' && entry.note.length <= 300 && isCount(entry.round))
  if (entry.action === 'submit') ensure(isCopy(entry.copy) && entry.copy.trim())
  return entry
}

export function readTicket(row) {
  ensure(row?.value?.version === 1 && isCount(row.revision) && row.revision > 0)
  const item = row.value
  const edition = readEdition(item.edition, true)
  const [story] = edition.stories
  ensure(edition.stories.length === 1 && assignmentKey(edition, story) === row.key)
  ensure(Object.hasOwn(phaseNames, item.phase) && isId(item.owner) && isId(item.reviewer))
  ensure(hasOwner(item.phase) === !!item.owner && (!item.reviewer || item.reviewer !== item.owner))
  ensure(isCount(item.round) && isCount(item.total) && item.total >= 1)
  if (item.publisher) ensure(isId(item.publisher) && ['ready', 'delivered'].includes(item.phase))
  if (item.phase === 'delivered') ensure(item.publisher)
  if (item.feedback) plain(item.feedback, 300)
  ensure(item.choice === 0 || (item.choice === 1 && story.drafts.length === 2))
  ensure(isCopy(item.copy))
  if (story.blocked && (item.phase === 'ready' || item.phase === 'delivered')) {
    ensure(item.round > 0 && item.reviewer)
  }
  if (!item.copy.trim()) {
    ensure(!story.drafts.length && ['open', 'writing', 'held'].includes(item.phase) && !item.round)
  }
  ensure(Array.isArray(item.history) && item.history.length === Math.min(activityLimit, item.total))
  const history = item.history.map(readActivity)
  return { key: row.key, revision: row.revision, value: { ...item, edition, history } }
}

export function allowed(item, context) {
  const actions = new Set()
  if (!canWrite(context)) return actions
  actions.add('comment')
  const needsVerification = item.edition.stories[0].blocked
  const me = context.user.id
  const owner = item.owner === me
  const manager = ['Owner', 'Maintainer'].includes(context.user.role)
  const writing = item.phase === 'writing' || item.phase === 'returned'
  if (item.phase === 'open') {
    actions.add('claim')
    actions.add('assign')
    if (!item.round && !needsVerification) actions.add('pick')
    actions.add('hold')
  } else if (writing) {
    if (owner) {
      actions.add('save')
      actions.add('submit')
      actions.add('hold')
    }
    if (owner || manager) {
      actions.add('assign')
      actions.add('release')
    }
  } else if (item.phase === 'review') {
    if (owner || manager) actions.add('withdraw')
    if (!owner && (!item.reviewer || item.reviewer === me)) {
      actions.add('reject')
      actions.add('approve')
    }
  } else if (item.phase === 'ready' && item.publisher) {
    if (item.publisher === me || manager) actions.add('relinquish')
    if (item.publisher === me) actions.add('deliver')
  } else {
    if (item.phase === 'ready') actions.add('pickup')
    if (owner || manager) actions.add('reopen')
  }
  return actions
}

function updateCopy(draft, choice, copy, allowEmpty = false) {
  ensure(choice === 0 || (choice === 1 && draft.edition.stories[0].drafts.length === 2))
  draft.choice = choice
  draft.copy =
    allowEmpty && !draft.edition.stories[0].drafts.length && copy === '' ? '' : plain(copy, 500)
}

export function changePitch(item, context, input, members = new Map()) {
  const { action, choice, copy, id, time } = input
  const actor = context.user.id
  ensure(allowed(item, context).has(action), '当前成员或稿件状态不允许此操作，请核对项目更新。')
  const note = input.note?.trim() ?? ''
  const to = action === 'submit' || action === 'assign' ? (input.to ?? '') : ''
  ensure(
    !to ||
      (members.get(to)?.writable && to !== (action === 'submit' ? actor : item.owner || actor)),
    '请指定另一位可编辑的项目成员。'
  )
  ensure(action !== 'reject' || note, '请写明需要修改的地方。')
  ensure(action !== 'comment' || note, '请先填写留言。')
  const next = { ...item }
  switch (action) {
    case 'claim':
    case 'reopen':
    case 'assign':
      if (action === 'assign') ensure(to, '请先选择撰稿人。')
      if (item.phase === 'open' || (action === 'assign' && actor === item.owner))
        updateCopy(next, choice, copy, !item.round)
      next.phase = 'writing'
      next.owner = to || actor
      next.reviewer = ''
      delete next.publisher
      break
    case 'release':
      next.phase = 'open'
      next.owner = next.reviewer = ''
      break
    case 'save':
    case 'submit':
    case 'pick':
    case 'hold':
      updateCopy(next, choice, copy, action === 'hold' && !item.round)
      next.owner = actor
      if (action !== 'save') next.reviewer = to
      if (action === 'submit') next.round++
      if (action !== 'save') next.phase = { submit: 'review', pick: 'ready', hold: 'held' }[action]
      break
    case 'withdraw':
      next.phase = 'writing'
      next.reviewer = ''
      break
    case 'approve':
    case 'reject':
      next.phase = action === 'approve' ? 'ready' : 'returned'
      next.reviewer = actor
      if (action === 'reject') next.feedback = note
      break
    case 'pickup':
      next.publisher = actor
      break
    case 'relinquish':
      delete next.publisher
      break
    case 'deliver':
      next.phase = 'delivered'
      break
  }
  const entry = readActivity({
    id,
    action,
    actor,
    time,
    note,
    to,
    round: next.round,
    ...(action === 'submit' ? { copy: next.copy } : {}),
  })
  next.total++
  next.history = [...item.history.slice(1 - activityLimit), entry]
  return next
}

export function hasReceipt(row, request) {
  return (
    row?.key === request.key &&
    row.revision > request.revision &&
    row.value.history.some(entry => entry.id === request.value.history.at(-1).id)
  )
}

export function visibleIn(item, filter, context) {
  if (filter === 'mine')
    return (
      (item.phase === 'ready' && item.publisher === context.user.id) ||
      (item.owner === context.user.id && ['writing', 'returned', 'review'].includes(item.phase))
    )
  if (filter === 'review') return allowed(item, context).has('approve')
  if (filter === 'ready') return item.phase === 'ready'
  return true
}
