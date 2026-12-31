import type { ReactNode } from 'react'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import {
  appendHistory,
  historyIdentity,
  historyParts,
  SnapshotMap,
} from '@wegent/chat-core/runtime-conversation-turns'
import { isRequestUserInputBlock } from '@wegent/chat-core/runtime-user-input'
import { getAssistantContentPresentation } from './assistantMessagePresentation'
import { indexMessageRows } from './messageRowIndex'

export interface ActivityResultGroup {
  latest: boolean
  previousCount: number
  previous(index: number): { message: WorkbenchMessage; article: ReactNode }
}

type Activity = { get(turnId: string): WorkbenchMessage | undefined }
type Result = {
  taskId: string
  trigger: WorkbenchMessage
  row: number
  start: number
  end: number
}
type Page = {
  messages: WorkbenchMessage[]
  closed: WorkbenchMessage[]
  results: SnapshotMap<Result>
  latest: SnapshotMap<string>
}
type Boundary = (before: WorkbenchMessage, after: WorkbenchMessage) => boolean

// Only replace a settled, user-visible reply. When presentation consumes a
// protocol record, the original message owns its content and interactions.
function canSummarize(message: WorkbenchMessage) {
  return (
    message.status === 'done' &&
    (!message.runtimeStatus || message.runtimeStatus === 'done') &&
    !message.error &&
    !message.stoppedNotice &&
    !message.connectorAuth &&
    !message.blocks?.some(isRequestUserInputBlock) &&
    Boolean(message.content.trim()) &&
    getAssistantContentPresentation(message).content === message.content
  )
}

// Keep the last row open at the page boundary. An adjacent receipt replaces it
// without copying the transcript or adding empty rows to virtual scrolling.
function extend(
  page: Page | undefined,
  rows: WorkbenchMessage[],
  offset: number,
  resultFor: (message: WorkbenchMessage) => WorkbenchMessage | undefined,
  separates: Boundary
): Page {
  if (page && !rows.length) return page
  const results = page?.results.fork() ?? new SnapshotMap<Result>()
  const latest = page?.latest.fork() ?? new SnapshotMap<string>()
  let base = page?.messages ?? []
  const batch: WorkbenchMessage[] = []
  let position = offset
  for (const message of rows) {
    const end = position++
    const trigger = resultFor(message)
    const taskId = trigger?.source?.taskId
    if (trigger && typeof taskId === 'string' && taskId) {
      const last = batch.at(-1) ?? base.at(-1)
      const prior = last && results.get(last.id)
      let start = end
      if (last && prior?.taskId === taskId && !separates(last, message)) {
        start = prior.start
        if (batch.length) batch.pop()
        else if (page) base = page.closed
      }
      results.set(message.id, { taskId, trigger, row: base.length + batch.length, start, end })
      latest.set(taskId, message.id)
    }
    batch.push(message)
  }
  return {
    messages: appendHistory(base, batch),
    closed: appendHistory(base, batch.slice(0, -1)),
    results,
    latest,
  }
}

type Changes = Map<string, WorkbenchMessage | undefined>
type Cached = { visible: object; changes: Changes; page: Page }

export function createActivityResults(separates: Boundary) {
  const pages = new WeakMap<object, Cached>()
  return (source: WorkbenchMessage[], visible: WorkbenchMessage[], activities: Activity) => {
    const { lastAssistant } = indexMessageRows(visible, false)
    function resultFor(message: WorkbenchMessage) {
      const { turnId } = message
      if (!turnId || message.role !== 'assistant') return
      const trigger = activities.get(turnId)
      if (!trigger || lastAssistant(turnId) !== message.id) return
      return canSummarize(message) ? trigger : undefined
    }
    const { history, tail } = historyParts(source)
    const key = historyIdentity(history)
    const cached = pages.get(key)
    // A hidden trigger can advance the source while leaving the entire
    // visible snapshot sealed, including the previous turn's tail.
    const projected =
      cached?.visible === historyIdentity(visible)
        ? { history: visible, tail: [] }
        : historyParts(visible)
    const prefix = historyIdentity(projected.history)
    // A late prompt can take ownership of an older turn. A new assistant can
    // also replace its final reply. Only those turns invalidate a sealed page.
    const changes: Changes = new Map()
    const prior = indexMessageRows(projected.history, false)
    for (const { turnId } of tail) {
      if (!turnId) continue
      const id = prior.lastAssistant(turnId)
      if (id) changes.set(turnId, id === lastAssistant(turnId) ? activities.get(turnId) : undefined)
    }
    const reuse =
      cached?.visible === prefix &&
      cached.changes.size === changes.size &&
      [...changes].every(
        ([id, value]) => cached.changes.has(id) && cached.changes.get(id) === value
      )
    const stable = reuse
      ? cached.page
      : extend(undefined, projected.history, 0, resultFor, separates)
    if (!reuse) pages.set(key, { visible: prefix, changes, page: stable })
    const page = extend(stable, projected.tail, projected.history.length, resultFor, separates)
    if (tail.length)
      pages.set(historyIdentity(source), {
        visible: historyIdentity(visible),
        changes: new Map(),
        page,
      })
    return {
      messages: page.messages,
      lastAssistant,
      rowFor: (id: string) => page.results.get(id)?.row,
      result(message: WorkbenchMessage) {
        const result = page.results.get(message.id)
        return result && { ...result, latest: page.latest.get(result.taskId) === message.id }
      },
    }
  }
}
