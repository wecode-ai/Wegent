import { isPhoneLocalDeviceId } from '@/domain/phoneDeviceId'
import { randomUUID } from 'expo-crypto'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import type { RuntimeTranscriptResponse } from '../../../packages/chat-core/src/runtime'
import type { WorkbenchMessage } from '../../../packages/chat-core/src/runtime-conversation'
import { projectRuntimePaneTranscript } from '../../../packages/chat-core/src/runtime-transcript-page'
import {
  isAsyncRequestUserInputPayload,
  requestUserInputPayloadKey,
  requestUserInputResponseKey,
} from '../../../packages/chat-core/src/runtime-user-input'
import type { PendingEntry } from '@/domain/pendingWork'
import { interactionId, pendingRuntimeTask, runtimeEntries } from '@/domain/pendingRuntime'
import {
  nextInventorySnapshot,
  workspaceConversations,
  type IndexedConversation,
} from '@/domain/work'
import type {
  ConversationItem,
  RequestUserInputResponse,
  RuntimeDeviceWorkspace,
  RuntimeProjectRef,
  RuntimeWorkListResponse,
} from '@/types/runtime'
import { throwIfAborted } from './mobileAbort'
import { pendingReadConcurrency, readLimited } from './pendingReads'
import type { RuntimeApi } from './runtimeApi'

interface RuntimeReadOptions {
  previous?: readonly PendingEntry[]
  force?: boolean
  deviceName?: string
  viewerIds?: number[]
  onError?: (error: unknown, item: ConversationItem) => void
}

const phoneReaders = new WeakMap<RuntimeApi, object>()
function readerScope(api: RuntimeApi, device: string) {
  if (!isPhoneLocalDeviceId(device)) return api
  let scope = phoneReaders.get(api)
  if (!scope) phoneReaders.set(api, (scope = {}))
  return scope
}

export function readPendingConversation(
  api: RuntimeApi,
  item: ConversationItem,
  signal: AbortSignal,
  createdAt?: number | string | null
): Promise<PendingEntry[]> {
  return readLimited(
    readerScope(api, item.address.deviceId),
    () => readConversation(api, item, signal, createdAt),
    signal
  )
}

async function readConversation(
  api: RuntimeApi,
  item: ConversationItem,
  signal?: AbortSignal,
  createdAt?: number | string | null
) {
  const pages: WorkbenchMessage[][] = []
  const cursors = new Set<string>()
  let before: string | undefined
  let origin: RuntimeTranscriptResponse['origin']
  for (;;) {
    throwIfAborted(signal)
    const response = await api.getPendingTranscript(item.address, before, signal)
    throwIfAborted(signal)
    if (response.taskId != null && response.taskId !== item.address.taskId)
      throw new Error('Runtime returned a different task for this question')
    if (response.historyUnavailable || response.parseError)
      throw new Error(response.parseError || 'Runtime history is unavailable')
    if (!before) origin = response.origin
    pages.push(projectRuntimePaneTranscript(response).messages)
    if (!response.hasMoreBefore) break
    const cursor = response.beforeCursor
    if (!cursor || cursors.has(cursor)) throw new Error('Incomplete runtime interaction history')
    cursors.add(cursor)
    before = cursor
  }
  return runtimeEntries(
    item,
    pages.reverse().flat(),
    origin,
    (id, alias) => api.sameRuntimeDevice(id, alias),
    createdAt
  )
}

function pendingTasks(work: RuntimeWorkListResponse, deviceId: string) {
  const tasks = new Map<string, IndexedConversation>()
  const visit = (workspace: RuntimeDeviceWorkspace, project: RuntimeProjectRef | null) => {
    if (workspace.deviceId !== deviceId || !workspace.available) return
    const candidates = workspace.tasks.filter(pendingRuntimeTask)
    if (candidates.length)
      workspaceConversations({ ...workspace, tasks: candidates }, project, tasks)
  }
  for (const project of work.projects)
    for (const workspace of project.deviceWorkspaces) visit(workspace, project.project)
  for (const workspace of work.chats) visit(workspace, null)
  return [...tasks.values()]
}

// A successful read is reusable only while its complete in-memory snapshot is still held.
const freshReads = new WeakMap<
  PendingEntry,
  {
    api: RuntimeApi
    at: number
    count: number
    task: IndexedConversation['task']
    roots: RuntimeProjectRef['roots']
  }
>()

function sameRoots(previous: RuntimeProjectRef['roots'], current: RuntimeProjectRef['roots']) {
  return (
    previous === current ||
    (previous &&
      current &&
      previous.length === current.length &&
      previous.every(
        (root, i) =>
          root.kind === current[i]?.kind &&
          root.path === current[i]?.path &&
          root.label === current[i]?.label
      ))
  )
}

function reusable(api: RuntimeApi, current: IndexedConversation, previous: PendingEntry[]) {
  const read = previous.length ? freshReads.get(previous[0]!) : undefined
  const { task, item } = current
  const prior = previous[0]?.conversation
  return (
    read &&
    read.api === api &&
    read.count === previous.length &&
    prior?.projectKey === item.projectKey &&
    prior?.projectStateDeviceId === item.projectStateDeviceId &&
    prior?.sourceWorkspacePath === item.sourceWorkspacePath &&
    task.updatedAt &&
    task.updatedAt === read.task.updatedAt &&
    task.interactionStatus === read.task.interactionStatus &&
    task.status === read.task.status &&
    task.threadId === read.task.threadId &&
    task.workspacePath === read.task.workspacePath &&
    task.executionState?.turnId === read.task.executionState?.turnId &&
    task.executionState?.latestTurnId === read.task.executionState?.latestTurnId &&
    task.executionState?.phase === read.task.executionState?.phase &&
    Date.now() - read.at < 30_000 &&
    previous.every(row => {
      const deadline = row.block?.renderPayload.expiresAtUnixMs
      return freshReads.get(row) === read && (!deadline || deadline > Date.now())
    })
  )
}

function failedRead(item: ConversationItem, previous: PendingEntry[]): PendingEntry[] {
  if (previous.length)
    return previous.map(row => ({
      ...row,
      conversation: row.conversation && {
        ...row.conversation,
        inventorySnapshot: item.inventorySnapshot,
      },
      cached: true,
      replyTarget: undefined,
      standInOwner: undefined,
    }))
  return [
    {
      id: interactionId(item.address, 'unavailable'),
      title: item.title,
      source: 'task',
      question: 'AI 需要你回应',
      timestamp: item.updatedAt,
      conversation: item,
      cached: true,
    },
  ]
}

export async function readPendingRuntime(
  api: RuntimeApi,
  deviceId: string,
  signal: AbortSignal,
  options: RuntimeReadOptions = {}
): Promise<PendingEntry[]> {
  throwIfAborted(signal)
  const work = await readLimited(
    readerScope(api, deviceId),
    () => api.pendingRuntimeWork(deviceId, signal, options.deviceName, options.viewerIds),
    signal
  )
  throwIfAborted(signal)
  const tasks = pendingTasks(work, deviceId)
  const inventorySnapshot = nextInventorySnapshot()
  const byTask = new Map<string, PendingEntry[]>()
  for (const row of options.previous ?? []) {
    const address = row.conversation?.address
    if (address?.deviceId !== deviceId || row.sharedRequest) continue
    const prior = byTask.get(address.taskId)
    if (prior) prior.push(row)
    else byTask.set(address.taskId, [row])
  }
  let index = 0
  const results: PendingEntry[][] = []
  const reused: number[] = []
  const checkedProjects = new Set<RuntimeProjectRef>()
  let rootsChanged = false
  async function worker() {
    while (index < tasks.length) {
      throwIfAborted(signal)
      const slot = index++
      const current = tasks[slot]!
      const { task, item } = current
      item.inventorySnapshot = inventorySnapshot
      const previous = byTask.get(task.taskId) ?? []
      if (!options.force && reusable(api, current, previous)) {
        const project = current.selection.project
        if (project && !rootsChanged && !checkedProjects.has(project)) {
          checkedProjects.add(project)
          rootsChanged = !sameRoots(freshReads.get(previous[0]!)!.roots, project.roots)
        }
        results[slot] = previous
        reused.push(slot)
        continue
      }
      try {
        const rows = await readPendingConversation(api, item, signal, task.createdAt)
        const read = {
          api,
          at: Date.now(),
          count: rows.length,
          task,
          roots: current.selection.project?.roots,
        }
        rows.forEach(row => freshReads.set(row, read))
        results[slot] = rows
      } catch (error) {
        throwIfAborted(signal)
        if (!options.onError) throw error
        options.onError(error, item)
        results[slot] = failedRead(item, previous)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(tasks.length, pendingReadConcurrency) }, worker))
  throwIfAborted(signal)
  // Keep an unchanged batch intact. On partial refresh, share one observation
  // with the new rows without mutating previously published reminders.
  if (rootsChanged || reused.length !== tasks.length) {
    for (const slot of reused) {
      const read = {
        ...freshReads.get(results[slot]![0]!)!,
        roots: tasks[slot]!.selection.project?.roots,
      }
      results[slot] = results[slot]!.map(row => {
        if (!row.conversation) return row
        const next = { ...row, conversation: { ...row.conversation, inventorySnapshot } }
        freshReads.set(next, read)
        return next
      })
    }
  }
  return results.flat()
}

const expired = () => new Error('此问题已处理、已失效或归属已变更，请刷新待办')

/** Never redirect an answer to a new turn, owner or destination after a handoff. */
export async function revalidatePendingRuntime(
  api: RuntimeApi,
  row: PendingEntry,
  signal?: AbortSignal
) {
  const { conversation, block } = row
  if (
    !conversation ||
    !block ||
    !row.replyTarget ||
    row.sharedRequest ||
    row.cached ||
    row.answeredAt != null
  )
    throw expired()
  const requests = await readConversation(api, conversation, signal)
  const live = requests.find(entry => entry.id === row.id)
  if (
    !live?.block ||
    live.answeredAt != null ||
    live.source !== row.source ||
    live.replyTarget !== row.replyTarget ||
    live.issue?.projectId !== row.issue?.projectId ||
    live.issue?.issueId !== row.issue?.issueId ||
    live.issue?.store !== row.issue?.store ||
    live.issue?.rootCommentId !== row.issue?.rootCommentId ||
    live.standInOwner?.userId !== row.standInOwner?.userId ||
    live.standInOwner?.roleId !== row.standInOwner?.roleId ||
    (live.block.renderPayload.itemId ?? live.block.renderPayload.item_id) !==
      (block.renderPayload.itemId ?? block.renderPayload.item_id) ||
    live.block.renderPayload.questions?.[0]?.id !== block.renderPayload.questions?.[0]?.id ||
    (row.replyTarget === 'native' &&
      JSON.stringify(live.block.renderPayload) !== JSON.stringify(block.renderPayload))
  )
    throw expired()
  return live.block.renderPayload
}

// A failed acknowledgement can trigger a refresh that replaces the row object.
// Scope unconfirmed sends to this queue lifetime, even if a new account reuses the API.
const pendingClientIds = new WeakMap<object, Map<string, string>>()
const maxUnconfirmed = 100

function pendingAttempt(scope: object, row: PendingEntry, response: RequestUserInputResponse) {
  let attempts = pendingClientIds.get(scope)
  if (!attempts) {
    attempts = new Map()
    pendingClientIds.set(scope, attempts)
  }
  const signature = JSON.stringify([
    row.id,
    row.replyTarget,
    row.issue,
    row.standInOwner,
    row.question,
    response.answers,
  ])
  const key = bytesToHex(sha256(utf8ToBytes(signature)))
  const id = attempts.get(key) ?? randomUUID()
  attempts.set(key, id)
  if (attempts.size > maxUnconfirmed) attempts.delete(attempts.keys().next().value!)
  return { id, confirmed: () => attempts.delete(key) }
}

export async function answerPendingRuntime(
  api: RuntimeApi,
  row: PendingEntry,
  response: RequestUserInputResponse,
  signal?: AbortSignal,
  lifetime?: AbortController
): Promise<void> {
  throwIfAborted(lifetime?.signal)
  if (!row.conversation || row.replyTarget === 'shared' || row.replyTarget === 'thread')
    throw expired()
  const payload = await revalidatePendingRuntime(api, row, signal)
  throwIfAborted(signal)
  throwIfAborted(lifetime?.signal)
  if (
    requestUserInputResponseKey(response) !== requestUserInputPayloadKey(payload) ||
    (payload.expiresAtUnixMs != null && payload.expiresAtUnixMs <= Date.now())
  )
    throw expired()
  const asyncInput = isAsyncRequestUserInputPayload(payload)
  const attempt = pendingAttempt(lifetime ?? row, row, response)
  const result = await api.respondToUserInput(
    row.conversation.address,
    {
      requestId: payload.requestId ?? payload.request_id,
      itemId: payload.itemId ?? payload.item_id,
      ...(payload.interactionScope ? { interactionScope: payload.interactionScope } : {}),
      ...(asyncInput ? { delivery: 'async' } : {}),
      answers: response.answers,
    },
    {
      clientUserMessageId: attempt.id,
      ...(asyncInput ? { queueIfBusy: true } : {}),
      ...(row.replyTarget === 'owner' ? { conversationContext: 'private_discussion' } : {}),
    },
    signal
  )
  throwIfAborted(signal)
  throwIfAborted(lifetime?.signal)
  if (!(result.accepted ?? ('success' in result && result.success)))
    throw new Error(result.error || '回答未被执行器接受')
  attempt.confirmed()
}
