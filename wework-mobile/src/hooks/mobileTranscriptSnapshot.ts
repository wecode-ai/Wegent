import { EmptyBTree, type default as BTree } from 'sorted-btree'
import { chatReducer, type ChatAction } from '@/domain/chatReducer'
import { runtimeAddressThreadId } from '@/domain/conversationActions'
import { userMessageIndices } from '@/domain/editableGuidance'
import { record, type transcriptEventIdentity } from '@/domain/mobileMessageFields'
import type { MobileInputSettlement } from '@/domain/requestUserInput'
import { TurnClients, type TranscriptEdges } from '@/domain/runtimeTranscript'
import type { PendingClosedHistory } from '@/domain/runtimeTranscriptHydration'
import { createPreviewOverlay, previewRows, type PreviewOverlay } from '@/domain/transcriptRows'
import type { TranscriptPreview } from '@/services/transcriptPreview'
import type { ChatMessage, RuntimeTaskAddress, RuntimeTranscriptResponse } from '@/types/runtime'

let nextReceiptOwner = 0

// Resolve rotating parent sessions by task, like the HTTP transcript endpoint.
// A list item's old thread (including handle aliases) can already be reclaimed.
// Keep the device, workspace, team and Issue scopes on both latest and older reads.
export function parentReadAddress(
  address: RuntimeTaskAddress,
  entry: ConversationSnapshot
): RuntimeTaskAddress {
  const {
    deviceId,
    taskId,
    runtime,
    runtimeHandle,
    workspacePath,
    workspaceKind,
    worktreeId,
    projectSession,
    issueExecution,
  } = address
  if (runtime != null && runtime !== 'codex') return address
  const origin = record(runtimeHandle?.origin)
  const assistant =
    origin.type === 'stand_in_identity' ||
    origin.type === 'stand_in_coordinator' ||
    (origin.type === 'issue_dispatch' && origin.initiatedBy === 'stand_in')
  const selected = runtimeAddressThreadId(address)
  const rotated =
    selected &&
    entry.threadId &&
    selected !== entry.threadId &&
    (entry.openingReceipt || entry.edges?.historyPrunedThrough !== undefined)
  if (!assistant && !rotated) return address
  return {
    deviceId,
    taskId,
    runtime,
    workspacePath,
    workspaceKind,
    worktreeId,
    projectSession,
    issueExecution,
    ...(!assistant && { threadId: entry.threadId }),
    ...(runtimeHandle?.wegentTeam != null && {
      runtimeHandle: { wegentTeam: runtimeHandle.wegentTeam },
    }),
  }
}

export function createSnapshot(address: RuntimeTaskAddress): ConversationSnapshot {
  return {
    deviceId: address.deviceId,
    receiptOwner: ++nextReceiptOwner,
    turnClients: new TurnClients(),
    messages: [],
    beforeCursor: null,
    loaded: false,
    touchedAt: Date.now(),
    buffered: [],
    paginationGeneration: 0,
    supersededTurnIds: new Set(),
    settledInputs: new Map(),
  }
}

export interface ConversationSnapshot {
  deviceId: string
  receiptOwner: number
  turnClients: TurnClients
  openingReceipt?: {
    owner: number
    previousThreadId?: string
    client?: string
    turn?: string
    prompts: BTree<string, ChatMessage>
  }
  store?: TranscriptPreview
  listedPreviewKey?: string
  previewRead?: Promise<ChatMessage[]>
  previewOverlay?: PreviewOverlay
  messages: ChatMessage[]
  edges?: TranscriptEdges
  beforeCursor: string | null
  title?: string | null
  threadId?: string | null
  loaded: boolean
  touchedAt: number
  buffered: ChatAction[]
  paginationGeneration: number
  supersededTurnIds: Set<string>
  segmentReplacements?: Set<string>
  settledInputs: Map<string, MobileInputSettlement>
  hydrationMessages?: ChatMessage[]
  recovering?: boolean
  pending?: {
    owner: number
    refreshOwner?: number
    terminalOwner?: number
    request: Promise<RuntimeTranscriptResponse | null>
  }
  refresh?: Promise<void>
  clearRefreshFailure?: () => void
  older?: { request: Promise<void>; suspended?: PendingClosedHistory }
  clearOlderFailure?: () => void
}

function retireRefresh(entry: ConversationSnapshot) {
  entry.clearRefreshFailure?.()
  entry.clearRefreshFailure = undefined
}

export function retirePagination(entry: ConversationSnapshot) {
  entry.paginationGeneration++
  entry.older = undefined
  entry.clearOlderFailure?.()
  entry.clearOlderFailure = undefined
}

export function removeSnapshot(entries: Map<string, ConversationSnapshot>, key: string) {
  const entry = entries.get(key)
  if (entry) {
    retireRefresh(entry)
    retirePagination(entry)
  }
  entries.delete(key)
}

type SegmentEvent = NonNullable<ReturnType<typeof transcriptEventIdentity>>

export function changeReceiptOwner(
  entry: ConversationSnapshot,
  opening?: Pick<SegmentEvent, 'subtaskId' | 'previousThreadId'>
) {
  retireRefresh(entry)
  entry.openingReceipt = opening
    ? {
        owner: entry.receiptOwner,
        previousThreadId: opening.previousThreadId,
        turn: opening.subtaskId,
        prompts: userMessageIndices.get(entry.messages)?.unbound ?? EmptyBTree,
      }
    : undefined
  entry.receiptOwner = ++nextReceiptOwner
  entry.turnClients.nextSegment()
  entry.settledInputs.clear()
}

export function acceptsReceipt(
  entry: ConversationSnapshot | undefined,
  owner: number,
  client?: string
) {
  return (
    entry?.receiptOwner === owner ||
    (client !== undefined &&
      entry?.openingReceipt?.owner === owner &&
      entry.openingReceipt.client === client)
  )
}

// The native reply can arrive before a queued prompt has a row of its own.
export function confirmedDelivery(
  messages: ChatMessage[],
  id: string,
  guidance: boolean,
  subtaskId?: string
) {
  const users = userMessageIndices.get(messages)
  const position = users?.position(id)
  if (position !== undefined) {
    const row = messages[position]
    if (row?.role !== 'user' || row.id !== id || Boolean(row.runtimeGuidance) !== guidance) return
    if (!guidance) return row.subtaskId || row.turnId ? row : undefined
    if (row.status !== 'completed' || !row.subtaskId || (subtaskId && row.subtaskId !== subtaskId))
      return
    return row
  }
  if (guidance) return
  const reply = users?.reply(id)
  const row = reply === undefined ? undefined : messages[reply]
  if (row?.role === 'assistant' && row.runtimeClientUserMessageId === id && row.subtaskId)
    return row
}

// Native turn and item IDs can start over in each segment. The old timeline
// must stop owning live updates before the first event of the new segment.
export function closeSegment(
  entry: ConversationSnapshot,
  previous: string,
  identity: SegmentEvent
) {
  changeReceiptOwner(entry, identity)
  entry.segmentReplacements = undefined
  const preview = previewRows(entry.messages).map(row => ({
    ...row,
    threadId: previous,
    id: entry.openingReceipt?.prompts.has(row.id) ? row.id : JSON.stringify([previous, row.id]),
    status: 'completed' as const,
  }))
  entry.previewOverlay = preview.length ? createPreviewOverlay(preview) : undefined
  entry.messages = []
  entry.beforeCursor = null
  entry.edges = undefined
  retirePagination(entry)
  // A pending read can still return the new page. Only replay its segment.
  if (entry.hydrationMessages) {
    entry.hydrationMessages = entry.messages
    entry.buffered.length = 0
  }
}

// runtime.turn.updated can announce the segment before response.created
// identifies its opening prompt. Never restore an unrelated pending send.
export function admitOpeningPrompt(
  entry: ConversationSnapshot,
  identity: Pick<SegmentEvent, 'threadId' | 'subtaskId' | 'clientUserMessageId'>,
  fromHistory = false
) {
  const opening = entry.openingReceipt
  const client = identity.clientUserMessageId
  if (
    !opening ||
    opening.client ||
    !client ||
    !identity.threadId ||
    identity.threadId !== entry.threadId ||
    !identity.subtaskId ||
    identity.subtaskId !== opening.turn
  )
    return
  if (fromHistory) {
    const index = userMessageIndices.get(entry.messages)?.position(client)
    const row = index === undefined ? undefined : entry.messages[index]
    if (!row || row.runtimeGuidance || row.subtaskId !== identity.subtaskId) return
  }
  opening.client = client
  const prompt = opening.prompts.get(client)
  opening.prompts = EmptyBTree
  if (!prompt) return
  const restore: ChatAction =
    prompt.pendingDelivery && !fromHistory
      ? { ...prompt, type: 'optimistic-user' }
      : { type: 'follow-up', message: prompt }
  if (!fromHistory && entry.hydrationMessages) entry.buffered.push(restore)
  entry.messages = chatReducer(entry.messages, restore, entry.settledInputs)
}

// The stream resumes before the new page can start, especially if an older
// read is still in flight. Its completion must not consume the new events.
export function beginRecovery(entry: ConversationSnapshot) {
  entry.recovering = true
  entry.hydrationMessages = entry.messages
  entry.buffered = []
}
