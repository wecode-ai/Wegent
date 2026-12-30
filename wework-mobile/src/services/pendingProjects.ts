import {
  isTerminalIssueStatus,
  type IssueHumanRequest,
} from '../../../packages/collaboration/src/issueParticipation'
import * as Crypto from 'expo-crypto'
import { subscribeToRequest } from '../../../packages/chat-core/src/request-cache'
import {
  cardSessionAddress,
  dispatchTaskCommentReply,
} from '../../../packages/collaboration/src/execution/taskCommentReply'
import type { PendingEntry } from '@/domain/pendingWork'
import {
  enrichProjectQuestion,
  indexQuestions,
  projectIssueKey,
  projectWorkEntry,
  requiresIssueRead,
  sharedEntry,
  type IssueQuestions,
  type PendingIssue,
  type Store,
} from '@/domain/pendingProjects'
import type { Collaboration } from './collaboration'
import { throwIfAborted } from './mobileAbort'
import { pendingReadConcurrency, readLimited } from './pendingReads'

export { mergePendingProjects } from '@/domain/pendingProjects'
type Report = (error: unknown, rows?: PendingEntry[]) => void

async function readAssignments(service: Collaboration, store: Store, signal: AbortSignal) {
  const page = service.pendingWork(store, signal)
  const viewerIds = store === 'local' ? service.pending.viewerIds : [service.userId]
  const rows = new Map<string, PendingEntry>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    throwIfAborted(signal)
    // Include invitations and handoffs even when the issue itself has another assignee.
    const result = await page({
      cursor,
      includeCompleted: false,
      scope: 'participating',
      limit: 100,
      viewerIds,
    })
    throwIfAborted(signal)
    for (const item of result.items) {
      const key = JSON.stringify([item.cloud_project_id, item.id])
      const entry = projectWorkEntry(item, store, viewerIds)
      if (entry) rows.set(key, entry)
      else rows.delete(key)
    }
    cursor = result.nextCursor || undefined
    if (cursor && cursors.has(cursor)) throw new Error('重复的项目待办游标')
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return Array.from(rows.values())
}

type QuestionRead = {
  controller: AbortController
  readers: number
  result: Promise<{ issue: IssueQuestions['issue']; lookup: ReturnType<typeof indexQuestions> }>
}
const inFlight = new WeakMap<Collaboration, Map<string, QuestionRead>>()

/** Share discovery across devices, never across accounts or with reply authorization. */
async function discoverQuestions(
  service: Collaboration,
  key: string,
  target: PendingIssue,
  signal: AbortSignal
) {
  let pending = inFlight.get(service)
  if (!pending) inFlight.set(service, (pending = new Map()))
  let read = pending.get(key)
  if (!read) {
    const controller = new AbortController()
    const load = async () => {
      const page = await service.pending.list(target, controller.signal)
      return { issue: page.issue, lookup: indexQuestions(target, page) }
    }
    const result = readLimited(
      target.store === 'local' ? service.pending : service,
      load,
      controller.signal
    ).finally(() => {
      if (pending.get(key)?.controller === controller) pending.delete(key)
    })
    read = { controller, readers: 0, result }
    pending.set(key, read)
  }
  read.readers++
  try {
    throwIfAborted(signal)
    return await subscribeToRequest(read.result, signal)
  } finally {
    if (--read.readers === 0 && pending.get(key) === read) {
      pending.delete(key)
      read.controller.abort()
    }
  }
}

/** Read the authoritative question snapshot once per issue, never once per request. */
async function checkQuestions(
  service: Collaboration,
  rows: PendingEntry[],
  signal: AbortSignal,
  project: (
    row: PendingEntry,
    request: IssueHumanRequest | undefined,
    issue: IssueQuestions['issue']
  ) => PendingEntry | null,
  report?: Report,
  keepOnError = false
) {
  const groups = new Map<string, { issue: PendingIssue; items: PendingEntry[] }>()
  for (const row of rows) {
    if (!row.issue) continue
    const key = projectIssueKey(row.issue)
    let group = groups.get(key)
    if (!group) {
      group = { issue: row.issue, items: [] }
      groups.set(key, group)
    }
    group.items.push(row)
  }
  const results: PendingEntry[] = []
  const queue = groups.entries()
  await Promise.all(
    Array.from({ length: Math.min(pendingReadConcurrency, groups.size) }, async () => {
      for (const [key, { issue, items }] of queue) {
        throwIfAborted(signal)
        try {
          const page = await discoverQuestions(service, key, issue, signal)
          throwIfAborted(signal)
          for (const row of items) {
            const entry = project(row, page.lookup(row), page.issue)
            if (entry) results.push(entry)
          }
        } catch (error) {
          throwIfAborted(signal)
          if (!report) throw error
          report(error, items)
          if (keepOnError)
            for (const row of items) results.push({ ...row, replyTarget: undefined, cached: true })
        }
      }
    })
  )
  return results
}

async function readQuestions(
  service: Collaboration,
  store: Store,
  signal: AbortSignal,
  previous: PendingEntry[],
  report?: Report
) {
  const requests = await service.pending.inbox(store, signal)
  throwIfAborted(signal)
  const items: PendingEntry[] = []
  const ids = new Set<string>()
  for (const request of requests) {
    const entry = sharedEntry(request, store, service.userId)
    if (entry) items.push(entry)
    ids.add(request.id)
  }
  const removed = previous.filter(
    row =>
      row.sharedRequest &&
      !row.answeredAt &&
      row.issue?.store === store &&
      !ids.has(row.sharedRequest.id)
  )
  if (!removed.length) return items
  const confirmed = await checkQuestions(
    service,
    removed,
    signal,
    (row, request) => {
      if (
        !request ||
        request.id !== row.sharedRequest?.id ||
        !['resolved', 'cancelled'].includes(request.status)
      )
        return null
      return {
        ...row,
        replyTarget: undefined,
        sharedRequest: request,
        answeredAt: Date.parse(request.updated_at) || Date.now(),
      }
    },
    report
  )
  return items.concat(confirmed)
}

// An item notification can change an assignment without invalidating all work pages.
// Shared questions still require inbox membership, which a detail read cannot establish.
async function updatedAssignments(
  service: Collaboration,
  previous: PendingEntry[],
  changes: ReadonlyMap<string, PendingIssue>,
  signal: AbortSignal
) {
  const retained = previous.filter(
    r => r.projectItem && r.issue && !changes.has(projectIssueKey(r.issue))
  )
  const queue = changes.values()
  await Promise.all(
    Array.from({ length: Math.min(changes.size, pendingReadConcurrency) }, async () => {
      for (const { projectId, issueId } of queue) {
        const item = await readLimited(
          service,
          () => service.detail({ project: null, projectId, id: issueId }, signal),
          signal
        )
        throwIfAborted(signal)
        const entry = projectWorkEntry(
          { ...item, id: issueId, cloud_project_id: projectId },
          'backend',
          [service.userId]
        )
        if (entry) retained.push(entry)
      }
    })
  )
  return retained
}

export async function readPendingProjects(
  service: Collaboration,
  store: Store,
  signal: AbortSignal,
  previous: PendingEntry[] = [],
  report?: Report,
  changes?: ReadonlyMap<string, PendingIssue>
): Promise<PendingEntry[]> {
  function retain(error: unknown, projectItem: boolean): PendingEntry[] {
    throwIfAborted(signal)
    if (!report) throw error
    report(error)
    return previous
      .filter(
        row => row.issue?.store === store && !!row.projectItem === projectItem && !row.answeredAt
      )
      .map(row => ({ ...row, cached: true, replyTarget: undefined }))
  }
  const [assignments, questions] = await Promise.all([
    (store === 'backend' && changes?.size
      ? updatedAssignments(service, previous, changes, signal)
      : readAssignments(service, store, signal)
    ).catch(error => retain(error, true)),
    readQuestions(service, store, signal, previous, report).catch(error => retain(error, false)),
  ])
  return questions.concat(assignments)
}

export async function enrichPendingRuntime(
  service: Collaboration,
  rows: PendingEntry[],
  signal: AbortSignal,
  report?: Report
): Promise<PendingEntry[]> {
  const result: PendingEntry[] = []
  const questions: PendingEntry[] = []
  for (const row of rows) {
    if (!requiresIssueRead(row)) result.push(row)
    else if (
      row.issue?.store === 'local' &&
      !service.pending.ownsLocal(row.conversation?.address.deviceId)
    )
      result.push({ ...row, replyTarget: undefined })
    else questions.push(row)
  }
  if (!questions.length) return result
  return result.concat(
    await checkQuestions(
      service,
      questions,
      signal,
      (row, request, issue) => enrichProjectQuestion(row, service.userId, request, issue),
      report,
      true
    )
  )
}

function stale() {
  return new Error('问题已处理或已转交，请刷新待办')
}

export async function revalidatePendingProject(
  service: Collaboration,
  row: PendingEntry,
  signal: AbortSignal
) {
  throwIfAborted(signal)
  const target = row.issue
  const request = row.sharedRequest
  if (!target || row.cached || row.answeredAt || !row.replyTarget) throw stale()
  if (
    !request &&
    target.store === 'local' &&
    !service.pending.ownsLocal(row.conversation?.address.deviceId)
  )
    throw stale()
  const page = await service.pending.list(target, signal)
  throwIfAborted(signal)
  const live = indexQuestions(target, page)(row)
  if ((row.replyTarget === 'shared') !== !!request) throw stale()
  if (request) {
    if (
      isTerminalIssueStatus(page.issue?.status) ||
      !live ||
      row.replyTarget !== 'shared' ||
      live.id !== request.id ||
      live.version !== request.version ||
      live.root_comment_id !== target.rootCommentId ||
      sharedEntry(live, target.store, service.userId)?.replyTarget !== 'shared'
    )
      throw stale()
    return
  }
  if (
    live ||
    (row.replyTarget === 'owner' && row.standInOwner?.userId !== service.userId) ||
    enrichProjectQuestion(row, service.userId, live, page.issue)?.replyTarget !== row.replyTarget
  )
    throw stale()
}

type Session = Awaited<ReturnType<Collaboration['pending']['thread']>>
function verifyOwner(row: PendingEntry, session: Session, service: Collaboration) {
  const expected = row.conversation?.address
  const root = session.messages.find(item => item.messageId === row.issue?.rootCommentId)
  if (!expected || !root) throw stale()
  const owner = cardSessionAddress({
    root,
    replies: session.messages.filter(item => item.rootMessageId === root.messageId),
  })
  if (!owner || owner.taskId !== expected.taskId) throw stale()
  if (!service.pending.sameRuntime(owner.deviceId, expected.deviceId)) throw stale()
}

export class PendingCommentPersistedError extends Error {
  constructor(
    readonly messageId: string,
    readonly detail?: string
  ) {
    super('已发到讨论，AI 尚未接收')
    this.name = 'PendingCommentPersistedError'
  }
}

type Delivery = { id: string; messageId?: string }
const deliveries = new WeakMap<Collaboration, Map<string, Delivery>>()

function pendingDelivery(
  service: Collaboration,
  row: PendingEntry,
  issue: PendingIssue,
  text: string
) {
  let ids = deliveries.get(service)
  if (!ids) deliveries.set(service, (ids = new Map()))
  const key = JSON.stringify([
    issue.store,
    issue.projectId,
    issue.issueId,
    issue.rootCommentId,
    row.sharedRequest?.id,
    row.sharedRequest?.waiting_since,
    row.id,
    text,
  ])
  let delivery = ids.get(key)
  if (!delivery) {
    // Reuse the client key on a lost acknowledgement, then the server ID once persisted.
    delivery = { id: Crypto.randomUUID() }
    ids.set(key, delivery)
    if (ids.size > 100) ids.delete(ids.keys().next().value!)
  }
  return { delivery, done: () => ids.delete(key) }
}

export async function answerPendingProject(
  service: Collaboration,
  row: PendingEntry,
  text: string,
  signal: AbortSignal
): Promise<void> {
  const issue = row.issue
  if (
    !issue?.rootCommentId ||
    !text.trim() ||
    (row.replyTarget !== 'thread' && row.replyTarget !== 'shared')
  )
    throw stale()
  await revalidatePendingProject(service, row, signal)
  const session = await service.pending.thread(issue, !!row.sharedRequest, signal)
  try {
    throwIfAborted(signal)
    if (!row.sharedRequest) verifyOwner(row, session, service)
    const deadline = row.block?.renderPayload.expiresAtUnixMs
    if (deadline && deadline <= Date.now()) throw stale()
    const { delivery, done } = pendingDelivery(service, row, issue, text)
    const result = await dispatchTaskCommentReply({
      client: session.client,
      projectId: issue.projectId,
      taskId: issue.issueId,
      rootMessageId: issue.rootCommentId,
      humanRequestId: row.sharedRequest?.id,
      reply: {
        id: delivery.id,
        content: text,
        createdAt: new Date().toISOString(),
        status: 'queued',
      },
      persistedMessageId: delivery.messageId,
      onPersisted: message => {
        delivery.messageId = message.messageId
      },
      onMessages: () => {},
      onError: () => {},
      sendFailedText: '未能发送到事项讨论',
    })
    if (!result.ok) {
      if (result.persisted && delivery.messageId)
        throw new PendingCommentPersistedError(delivery.messageId, result.error)
      throw new Error(result.error || '未能发送到事项讨论')
    }
    done()
  } finally {
    session.release()
  }
}
