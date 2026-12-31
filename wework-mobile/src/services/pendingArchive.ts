import * as FileSystem from 'expo-file-system/legacy'
import * as Crypto from 'expo-crypto'
import type { PendingEntry } from '@/domain/pendingWork'
import { canQuickReply, isBusinessQuestion } from '@/domain/pendingRuntime'
import { directApprovalKind } from '@/domain/requestUserInput'
import { isPhoneLocalDeviceId } from '@/domain/phoneDeviceId'

const historyLimit = 100
const writes = new Map<string, Promise<void>>()
const reminders = new WeakMap<PendingEntry, string>()
const recipients = new WeakMap<PendingEntry, string>()

// An assignment back to the viewer is a new reminder, even for the same native item.
export function reminderKey(row: PendingEntry) {
  const known = row.reminderKey ?? reminders.get(row)
  if (known) return known
  const request = row.sharedRequest
  const issue = row.issue
  const payload = row.block?.renderPayload
  const taskId = request?.runtime_task_id ?? row.conversation?.address.taskId
  const itemId = request?.item_id ?? payload?.itemId ?? payload?.item_id
  if (!issue || !taskId || !itemId) return row.id
  const assigned = request?.events?.findLast(
    e => e.type === 'assigned' && e.from_user_id !== e.to_user_id
  )
  const handoff =
    request?.waiting_since && request.waiting_since !== request.created_at
      ? request.waiting_since
      : (assigned?.at ?? 'initial')
  const key = JSON.stringify([issue.store, issue.projectId, issue.issueId, taskId, itemId, handoff])
  reminders.set(row, key)
  return key
}

// A private owner question and a public thread may share a native item ID.
export function draftRecipient(row: PendingEntry) {
  const known = recipients.get(row)
  if (known) return known
  const issue = row.issue
  const request = row.sharedRequest
  const key = JSON.stringify([
    reminderKey(row),
    row.replyTarget,
    issue?.store,
    issue?.projectId,
    issue?.issueId,
    issue?.rootCommentId,
    row.standInOwner?.userId,
    row.standInOwner?.roleId,
    request?.id,
    request?.recipient_user_id,
    request?.root_comment_id,
  ])
  recipients.set(row, key)
  return key
}

export function phoneOwned(row: PendingEntry) {
  if (row.issue?.store === 'backend') return false
  const device = row.conversation?.address.deviceId
  return device ? isPhoneLocalDeviceId(device) : row.issue?.store === 'local'
}

function summaryQuestion(row: PendingEntry) {
  const payload = row.block?.renderPayload
  if (!payload) return row.question
  if (directApprovalKind(payload) || payload.approvalKind || payload.approval_kind)
    return '审批请求'
  return isBusinessQuestion(payload) ? row.question : '工具交互请求'
}

// Never persist a grant, executor handle, approval payload or authority to send.
function summary(row: PendingEntry): PendingEntry {
  const {
    id,
    source,
    title,
    timestamp,
    issue,
    conversation,
    answeredAt,
    dismissed,
    closure,
    answer,
    projectItem,
    waitingSince,
  } = row
  const address = conversation?.address
  const quick = row.block ? canQuickReply(row.block.renderPayload) : !!row.reminderKey
  return {
    id,
    source,
    title,
    question: summaryQuestion(row),
    reminderKey: reminderKey(row),
    retainedDraft: row.retainedDraft,
    timestamp,
    issue: issue && {
      projectId: issue.projectId,
      issueId: issue.issueId,
      store: issue.store,
      rootCommentId: issue.rootCommentId,
    },
    answeredAt,
    dismissed,
    closure,
    answer: quick && typeof answer === 'string' ? answer : undefined,
    projectItem,
    waitingSince,
    ...(conversation &&
      address && {
        conversation: {
          address: { deviceId: address.deviceId, taskId: address.taskId },
          title: conversation.title,
          deviceName: conversation.deviceName,
          projectName: conversation.projectName,
          sourceWorkspacePath: '',
          updatedAt: conversation.updatedAt,
          running: false,
        },
      }),
  }
}

function valid(row: PendingEntry) {
  return (
    row &&
    typeof row.id === 'string' &&
    typeof row.title === 'string' &&
    typeof row.question === 'string' &&
    ['task', 'project', 'stand_in'].includes(row.source) &&
    Number.isFinite(row.timestamp) &&
    typeof row.reminderKey === 'string' &&
    !!row.reminderKey &&
    (!row.issue ||
      (['local', 'backend'].includes(row.issue.store) &&
        typeof row.issue.issueId === 'string' &&
        typeof row.issue.projectId === 'string')) &&
    (!row.conversation ||
      (typeof row.conversation.address?.deviceId === 'string' &&
        typeof row.conversation.address.taskId === 'string'))
  )
}

type Draft = { row: PendingEntry; text: string; recipient: string }
interface Saved {
  scope: string
  history: PendingEntry[]
  handled: string[]
  cache: PendingEntry[]
}
interface SavedDrafts {
  scope: string
  drafts: [string, Draft][]
}

async function read<T extends { scope: string }>(path: string, scope: string) {
  if (!(await FileSystem.getInfoAsync(path)).exists) return
  const saved: T = JSON.parse(await FileSystem.readAsStringAsync(path))
  if (saved.scope !== scope) throw new Error('待办存储身份不匹配')
  return saved
}

async function write(path: string, snapshot: Saved | SavedDrafts) {
  const temp = path + '.tmp'
  await FileSystem.writeAsStringAsync(temp, JSON.stringify(snapshot))
  await FileSystem.moveAsync({ from: temp, to: path })
}

export class PendingArchive {
  history: PendingEntry[] = []
  readonly handled = new Set<string>()
  readonly drafts = new Map<string, Draft>()
  cache: PendingEntry[] = []
  // A missing inventory entry is not a revocation. Retain only read-only
  // summaries until this account discovers the exact device again.
  private unseen = new Map<string, PendingEntry[]>()
  private path?: string
  private timer?: ReturnType<typeof setTimeout>
  private dirty = new Set<'archive' | 'drafts'>()
  private writing?: Promise<void>
  private flushAgain = false

  constructor(
    private scope: string,
    private onError: (cause: unknown) => void
  ) {}

  async load() {
    const base = FileSystem.documentDirectory
    if (!base) throw new Error('无法读取待办存储目录')
    const key = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, this.scope)
    const path = base + 'pending-' + key
    this.path = path
    await writes.get(path)?.catch(() => undefined)
    const results = await Promise.allSettled([
      this.loadArchive(path + '.json'),
      this.loadDrafts(path + '-drafts.json'),
    ])
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }

  private async loadArchive(path: string) {
    const parsed = await read<Saved>(path, this.scope)
    if (!parsed) return
    this.history = parsed.history
      .filter(r => valid(r) && Number.isFinite(r.answeredAt))
      .map(summary)
      .slice(0, historyLimit)
    for (const id of parsed.handled) if (typeof id === 'string') this.handled.add(id)
    this.cache = parsed.cache.filter(valid).map(row => ({ ...summary(row), cached: true }))
  }

  private async loadDrafts(path: string) {
    const parsed = await read<SavedDrafts>(path, this.scope)
    if (!parsed) return
    for (const [id, draft] of parsed.drafts) {
      if (
        typeof id === 'string' &&
        draft &&
        valid(draft.row) &&
        draft.row.id === id &&
        typeof draft.text === 'string' &&
        !!draft.text &&
        typeof draft.recipient === 'string'
      )
        this.drafts.set(id, {
          row: summary(draft.row),
          text: draft.text,
          recipient: draft.recipient,
        })
    }
  }

  stageDevices(owns: (row: PendingEntry) => boolean, revoked: ReadonlySet<string>) {
    this.unseen.clear()
    for (const row of this.cache) {
      const id = row.conversation?.address.deviceId
      if (!id || revoked.has(id) || !owns(row)) continue
      const rows = this.unseen.get(id)
      if (rows) rows.push(row)
      else this.unseen.set(id, [row])
    }
  }

  hideDevice(id: string, rows: PendingEntry[]) {
    const hidden = rows.filter(r => !r.sharedRequest && r.conversation && !r.answeredAt)
    if (hidden.length)
      this.unseen.set(
        id,
        hidden.map(row => ({ ...summary(row), cached: true }))
      )
  }

  takeDevice(id: string) {
    const rows = this.unseen.get(id)
    this.unseen.delete(id)
    return rows
  }

  getDraft(row: PendingEntry) {
    const draft = this.drafts.get(row.id)
    if (!draft || row.cached) return ''
    if (row.answeredAt != null)
      return draft.row.answeredAt != null && reminderKey(draft.row) === reminderKey(row)
        ? draft.text
        : ''
    return draft.recipient === draftRecipient(row) ? draft.text : ''
  }

  reconcile(row: PendingEntry) {
    const draft = this.drafts.get(row.id)
    if (!draft || row.cached || draft.recipient === draftRecipient(row)) return
    // Keep the original summary recoverable without treating the new assignment as handled.
    const id = 'retained-draft:' + Crypto.randomUUID()
    this.drafts.delete(row.id)
    this.drafts.set(id, {
      ...draft,
      row: {
        ...draft.row,
        id,
        retainedDraft: true,
        answeredAt: draft.row.answeredAt ?? Date.now(),
      },
    })
    this.schedule('drafts')
  }

  draft(row: PendingEntry, text: string) {
    if (!text) {
      if (!this.getDraft(row)) return
      this.drafts.delete(row.id)
    } else {
      if (
        row.answeredAt != null ||
        row.cached ||
        !row.replyTarget ||
        row.replyTarget === 'native' ||
        (row.block && !canQuickReply(row.block.renderPayload))
      )
        return
      this.reconcile(row)
      const previous = this.drafts.get(row.id)
      if (previous?.text === text) return
      if (previous) previous.text = text
      else this.drafts.set(row.id, { text, row: summary(row), recipient: draftRecipient(row) })
    }
    this.schedule('drafts')
  }

  // Only a complete, authoritative discovery can retire an out-of-window marker.
  prune(live: Set<string>) {
    for (const rows of this.unseen.values()) for (const row of rows) live.add(reminderKey(row))
    const retained = new Set(this.history.map(reminderKey))
    let changed = false
    for (const draft of this.drafts.values()) {
      const key = reminderKey(draft.row)
      retained.add(key)
      if (draft.row.answeredAt != null || live.has(key)) continue
      // Keep its original identity so a temporarily absent source can restore the same draft.
      draft.row = { ...draft.row, retainedDraft: true, answeredAt: Date.now() }
      changed = true
    }
    if (changed) this.schedule('drafts')
    const count = this.handled.size
    for (const key of this.handled)
      if (!live.has(key) && !retained.has(key)) this.handled.delete(key)
    if (count !== this.handled.size) this.schedule('archive')
    return changed || count !== this.handled.size
  }

  archive(rows: PendingEntry[], dismissed = false) {
    const additions: PendingEntry[] = []
    const ids = new Set<string>()
    const now = Date.now()
    for (const row of rows) {
      const key = reminderKey(row)
      if (this.handled.has(key)) continue
      this.reconcile(row)
      this.handled.add(key)
      const record = summary({ ...row, answeredAt: row.answeredAt ?? now, dismissed })
      const draft = this.drafts.get(row.id)
      if (draft) {
        draft.row = record
        this.dirty.add('drafts')
      }
      if (!ids.has(row.id)) additions.push(record)
      ids.add(row.id)
    }
    if (!additions.length) return
    this.history = [...additions, ...this.history.filter(item => !ids.has(item.id))]
      .sort((a, b) => b.answeredAt! - a.answeredAt!)
      .slice(0, historyLimit)
    this.cache = this.cache.filter(row => !ids.has(row.id))
    this.dirty.add('archive')
  }

  updateCache(rows: PendingEntry[]) {
    if (this.unseen.size) rows = rows.concat(...this.unseen.values())
    const next = rows.filter(
      row =>
        !row.sharedRequest &&
        row.conversation &&
        !row.answeredAt &&
        !this.handled.has(reminderKey(row))
    )
    if (
      next.length === this.cache.length &&
      next.every((r, i) => {
        const old = this.cache[i]
        return (
          old.id === r.id &&
          old.reminderKey === reminderKey(r) &&
          old.issue?.rootCommentId === r.issue?.rootCommentId &&
          old.question === summaryQuestion(r) &&
          old.timestamp === r.timestamp &&
          old.title === r.title &&
          old.source === r.source
        )
      })
    )
      return
    this.cache = next.map(row => ({ ...summary(row), cached: true }))
    this.schedule('archive')
  }

  private schedule(part: 'drafts' | 'archive') {
    this.dirty.add(part)
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      void this.flush().catch(this.onError)
    }, 350)
  }

  flush() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (this.writing) {
      if (this.dirty.size) this.flushAgain = true
      return this.writing
    }
    const path = this.path
    if (!path || !this.dirty.size) return Promise.resolve()
    const write = this.persist(path, writes.get(path))
    this.writing = write
    writes.set(path, write)
    return write
  }

  // A slow filesystem owns one in-flight write and at most one latest-state follow-up.
  private async persist(path: string, previous?: Promise<void>) {
    try {
      await previous?.catch(() => undefined)
      do {
        this.flushAgain = false
        const parts = [...this.dirty]
        this.dirty.clear()
        const results = await Promise.allSettled(
          parts.map(part =>
            part === 'drafts'
              ? write(path + '-drafts.json', { scope: this.scope, drafts: [...this.drafts] })
              : write(path + '.json', {
                  scope: this.scope,
                  history: this.history,
                  handled: [...this.handled],
                  cache: this.cache,
                })
          )
        )
        results.forEach((result, i) => {
          if (result.status === 'rejected') this.dirty.add(parts[i]!)
        })
        for (const result of results) if (result.status === 'rejected') throw result.reason
      } while (this.flushAgain && this.dirty.size)
    } finally {
      if (writes.get(path) === this.writing) writes.delete(path)
      this.writing = undefined
    }
  }
}
