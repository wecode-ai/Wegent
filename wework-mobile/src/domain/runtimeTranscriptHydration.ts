import { commandExecutionPayload } from '../../../packages/chat-core/src/command-execution'
import {
  completedContent,
  eventResult,
  idField,
  recordField,
  stringField,
} from '../../../packages/chat-core/src/response-api-decoder'
import {
  isActiveStatus,
  normalizeBlockStatus,
  isTerminalBlockStatus,
  sameNativeSubagent,
  validChildToolSnapshot,
} from './mobileProcessingBlocks'
import { blockUpdates, chatReducer, type ChatAction } from './chatReducer'
import { retainedSessionBoundary } from './mobileSessionCursor'
import { resolveMobileUserInput, type MobileInputSettlement } from './requestUserInput'
import {
  latestPageSource,
  latestTranscriptPage,
  matchTurnOpening,
  recordLiveOpening,
  recordPageOpenings,
  reconcileNativeTail,
  TurnClients,
  type TranscriptEdges,
} from './runtimeTranscript'
import { parentUpdates, pruneRetainedParent, refreshRetainedParent } from './transcriptChildren'
import { UserMessageIndex, userMessageIndex, userMessageIndices } from './editableGuidance'
import { activeMessage, recordMessageActivity, unboundLocalPrompt } from './messageActivity'
import {
  appendTextDelta,
  hasTextGap,
  hasTextOrigin,
  streamTextLength,
  textDeltaTarget,
  transcriptEventIdentity,
} from './mobileMessageFields'
import {
  acceptsNativeBlockEvent,
  bindStreamUser,
  reconcileRetryOutput,
  restoreCompletionTiming,
  nativeSubagentStatus,
  nativeSubagentTarget,
  sameMessageTurn,
  type CommandExits,
  type InterruptedRow,
} from './mobileMessageOrdering'
import { streamOutputChunk, withdrawOutput, type RetryItems } from './mobileRetryOutput'
import type { ChatMessage, RuntimeTranscriptResponse } from '@/types/runtime'

// Latest-page events are scoped to the active native segment. A historical
// turn can have the same ID without belonging to that page.
function activeTurn(message: ChatMessage) {
  return message.sessionOffset ? undefined : message.subtaskId
}

// Detached rows are private to the outstanding read. A successful page in
// the same session chain proves that all newer sessions still exist.
export interface PendingClosedHistory {
  closed: NonNullable<TranscriptEdges['closed']>
  oldest: TranscriptEdges['oldest']
  rows: ChatMessage[]
}

export function hydrateRuntimeTranscript(
  previous: ChatMessage[],
  transcript: RuntimeTranscriptResponse,
  buffered: ChatAction[],
  loaded: boolean,
  options: {
    inFlightMessages?: ChatMessage[]
    superseded?: ReadonlySet<string>
    changedThread?: boolean
    previousThreadId?: string | null
    openingReceipt?: { turn?: string; client?: string }
    turnClients?: TurnClients
    recovering?: boolean
    settledInputs?: ReadonlyMap<string, MobileInputSettlement>
    edges?: TranscriptEdges
    beforeCursor?: string | null
    readingOlder?: boolean
  } = {}
) {
  const superseded = options.superseded ?? new Set(transcript.supersededTurnIds)
  previous = excludeSupersededMessages(previous, superseded)
  // Reuse the replay index to validate a split turn. A new gap can also
  // require recovery when an ordinary refresh advances beyond our window.
  const partial = options.edges && (transcript.beforeCursor || transcript.hasMoreBefore)
  const gaps = options.recovering || partial ? new Map<ChatMessage, InterruptedRow>() : undefined
  const edges = options.changedThread ? undefined : options.edges
  const { children, turns } = latestPageSource(transcript)
  const updates = parentUpdates(edges, children)
  // Guidance can move a command between views. Collect exits for the
  // incoming native turns during the existing pass over observed items.
  const commandExits: CommandExits = new Map()
  const observedText = indexAssistantText(previous, gaps, updates, turns && { turns, commandExits })
  const latest = latestTranscriptPage(transcript, edges, children, (turnId, id) =>
    observedText.has(textKey(turnId, id))
  )
  // The first page of a live turn changes the cursor, but does not
  // interrupt the stream or invalidate its already received suffix.
  const recovering = options.recovering || latest.gap === 'missing-items'
  const incoming = excludeSupersededMessages(latest.page.messages, superseded)
  const snapshot = chatReducer([], { type: 'replace', messages: incoming })
  const snapshotIds = new Set(snapshot.map(message => message.id))
  let firstOverlap = snapshotIds.size
    ? previous.findIndex(message => snapshotIds.has(message.id))
    : -1
  // A child-only page has no visible row. A verified native overlap still
  // covers the old tail, but not the earlier parent that owns those children.
  let hiddenTail: Map<string, number> | undefined
  if (
    firstOverlap < 0 &&
    edges &&
    latest.verifiedOverlap &&
    latest.first?.id &&
    latest.edges.latestChildren?.links.size &&
    !superseded.has(latest.first.id)
  ) {
    hiddenTail = new Map()
    for (const [id, source] of edges.latest) {
      if (id && (id === latest.first.id || hiddenTail.size))
        hiddenTail.set(id, source.sessionOffset ?? 0)
    }
    firstOverlap = previous.length
  }
  const disjoint = firstOverlap < 0 || latest.gap !== undefined
  // Pruning can leave both the active thread and its first cursor unchanged.
  // Session offsets do not tell us which closed sessions still exist.
  const pruned =
    edges !== undefined &&
    transcript.historyPrunedThrough != null &&
    transcript.historyPrunedThrough !== edges.historyPrunedThrough
  const invalidated = pruned || edges?.invalidCursor !== undefined
  const boundary =
    invalidated && edges && !disjoint && latest.verifiedOverlap
      ? retainedSessionBoundary(transcript, edges, options.beforeCursor)
      : undefined
  const resetPagination = loaded && (disjoint || (invalidated && !boundary))
  const rewind = boundary === 'active' ? undefined : boundary
  const suspended: PendingClosedHistory | undefined =
    rewind && options.readingOlder && edges?.closed
      ? { closed: edges.closed, oldest: edges.oldest, rows: [] }
      : undefined
  const disjointRecovery = recovering && disjoint
  const snapshotTurns = new Set<string>()
  const questions = new Set<string>()
  const unanswered = new Set<string>()
  for (const message of snapshot) {
    const turn = activeTurn(message)
    if (!turn) continue
    if (message.role === 'user' && !message.runtimeGuidance) questions.add(turn)
    if (message.role === 'user' && !snapshotTurns.has(turn)) unanswered.add(turn)
    if (message.role === 'assistant') unanswered.delete(turn)
    snapshotTurns.add(turn)
  }
  const idle = transcript.running === false
  const { replaced, restored } = edges
    ? reconcileNativeTail(edges, latest, superseded, !idle && !resetPagination)
    : {}
  const completeHistory = idle && !transcript.beforeCursor && !transcript.hasMoreBefore
  // A bounded page can start inside the opening reply. Its prompt may be
  // on the preceding page, or its send receipt may still be in flight.
  const offset = splitReplyOffset(snapshot)
  const first = snapshot[offset]
  const splitOpening =
    !options.changedThread &&
    (transcript.beforeCursor || transcript.hasMoreBefore) &&
    first?.role === 'assistant' &&
    !first.sessionOffset &&
    // A native client ID can also identify an intentionally suppressed prompt.
    !first.runtimeClientUserMessageId
  let confirmedClient: ChatMessage['runtimeClientUserMessageId']
  const prompts = new Map<string, ChatMessage>()
  const openingTurn = splitOpening ? first.subtaskId : undefined
  const missingInputs = new Map<string, string>()
  let liveReply: ChatMessage | undefined
  const inFlight = options.inFlightMessages && {
    messages: options.inFlightMessages,
    positions: new Map<string, number>(),
  }
  const keep = (message: ChatMessage, index: number, turn: string | undefined) => {
    if (turn && replaced?.has(turn)) return false
    if (unboundLocalPrompt(message)) return true
    const id = message.id
    if (snapshotIds.has(id)) {
      // Appends can invalidate the stream index without moving the owning row.
      // Reuse this overlap check so only moved rows need another lookup.
      if (
        inFlight &&
        turn &&
        message.role === 'assistant' &&
        message.blocks?.length &&
        inFlight.messages[index]?.id === id
      )
        inFlight.positions.set(id, index)
      return true
    }
    if (message === liveReply) return true
    // A receipt can bind the turn before history includes either the prompt or its reply.
    if (turn && message.role === 'user' && !message.runtimeGuidance && !questions.has(turn)) {
      const local = message.pendingDelivery !== undefined
      const reply = previous[index + 1]
      const paired = reply?.role === 'assistant' && sameMessageTurn(message, reply)
      if (snapshotTurns.has(turn)) {
        // Native pages can deliberately suppress a known opening. Split prompts
        // already in native history require the confirmed identity below.
        if (
          !turns?.get(turn)?.clientUserMessageId &&
          (local || (!turns && paired && snapshotIds.has(reply.id)))
        ) {
          missingInputs.set(turn, message.id)
          return true
        }
      } else if (local && !disjointRecovery) {
        if (!paired) return true
        if (activeMessage(reply)) {
          liveReply = reply
          return true
        }
      }
    }
    return (
      // A running page can publish the question before its already observed reply.
      (transcript.running === true &&
        message.role === 'assistant' &&
        message.status !== 'failed' &&
        turn &&
        (unanswered.has(turn) ||
          (!disjointRecovery && message.status === 'streaming' && !snapshotTurns.has(turn)))) ||
      (!completeHistory &&
        (!turn || !snapshotTurns.has(turn)) &&
        !disjointRecovery &&
        !resetPagination &&
        (!idle || index < firstOverlap))
    )
  }
  const retained: ChatMessage[] = []
  let historyPrefix = 0
  previous.forEach((message, index) => {
    if (rewind && message.sessionOffset) {
      suspended?.rows.push(message)
      return
    }
    const turn = activeTurn(message)
    // Find the first replaced row during retention, not in a second history scan.
    if (hiddenTail) {
      const id = message.sessionOffset ? message.subtaskId : turn
      if (id && hiddenTail.get(id) === (message.sessionOffset ?? 0)) {
        firstOverlap = index
        hiddenTail = undefined
      }
    }
    // A steer creates a new reply row, but only the first response may
    // identify its opening user. Carry proof across views of this turn only.
    if (openingTurn && turn === openingTurn && sameMessageTurn(message, first)) {
      if (message.role === 'assistant') confirmedClient ??= message.runtimeClientUserMessageId
      if (message.role === 'user' && !message.runtimeGuidance && !snapshotIds.has(message.id))
        prompts.set(message.id, message)
    }
    if (!keep(message, index, turn)) return
    if (updates)
      message = refreshRetainedParent(message, updates, latest.edges, latest.preserved, superseded)
    if (historyPrefix === retained.length && message.sessionOffset) historyPrefix++
    retained.push(message)
  })
  // Local sends can already have receipts before the first successful page.
  // A disjoint initial or recovery page precedes these live rows.
  const settledInputs = options.changedThread ? undefined : options.settledInputs
  const untimedReplies = buffered.length ? new Map<string, number>() : undefined
  let messages = chatReducer(
    retained,
    {
      type: 'merge-latest',
      untimedReplies,
      inFlight,
      historyPrefix,
      missingInputs,
      messages: restored ? excludeSupersededMessages(restored, superseded) : incoming,
      superseded,
      splitReply: confirmedClient
        ? { offset, client: confirmedClient, prompt: prompts.get(confirmedClient) }
        : undefined,
      beforeLive: firstOverlap < 0 && (!loaded || recovering),
      commandExits: turns ? commandExits : undefined,
      running: transcript.running,
      recovery: recovering ? gaps : undefined,
    },
    settledInputs
  )
  const replyByTurn = new Map<string, ChatMessage>()
  const runningCommands = new Map<string, Set<string>>()
  for (const message of snapshot) {
    const turn = activeTurn(message)
    if (message.role !== 'assistant' || !turn) continue
    replyByTurn.set(turn, message)
    for (const block of message.blocks ?? []) {
      if (
        block.type !== 'tool' ||
        block.parentToolUseId ||
        commandExecutionPayload(block)?.status !== 'inProgress'
      )
        continue
      const commands = runningCommands.get(turn) ?? new Set<string>()
      commands.add(block.id)
      runningCommands.set(turn, commands)
    }
  }
  const replayText: ReplayText = {
    before: observedText,
    page: indexAssistantText(snapshot),
    cursors: new Map(),
    retries: new Map(),
    processes: new Map(),
    recovering,
  }
  const currentThread = transcript.threadId ?? options.previousThreadId
  const turnClients = options.turnClients ?? new TurnClients()
  recordPageOpenings(turnClients, transcript, superseded, 'latest')
  const pendingDiscards = new Map<string, RetryItems>()
  const replay: ScopedAction[] = []
  const childrenInFlight = { pending: new Map<string, ChildStart>(), previous, messages }
  let openingClient: string | undefined
  for (const action of buffered) {
    // Only stream events carry a thread or turn we can match to the new history.
    if (action.type !== 'stream') {
      if (!options.changedThread) replay.push({ action })
      continue
    }
    const { name, payload } = action.event
    const data = eventResult(payload)
    const identity = transcriptEventIdentity(action.event, data)
    if (!identity || (identity.taskId && identity.taskId !== transcript.taskId)) continue
    const { subtaskId, threadId } = identity
    const opening = matchTurnOpening(action.event, identity, turnClients, options.openingReceipt)
    if (
      (subtaskId && (superseded.has(subtaskId) || replaced?.has(subtaskId))) ||
      (threadId && currentThread && threadId !== currentThread) ||
      opening === 'mismatch' ||
      (options.changedThread &&
        !threadId &&
        (!subtaskId ||
          (!snapshotTurns.has(subtaskId) && opening !== 'match') ||
          (name === 'response.block.updated' && nativeSubagentStatus(data))))
    )
      continue
    if (threadId) recordLiveOpening(turnClients, action.event, identity, currentThread)
    // A completed page supersedes the text, but the event can still be the
    // first proof of which local prompt opened this turn.
    if (splitOpening && !confirmedClient && subtaskId && subtaskId === first.subtaskId)
      openingClient ??= identity.clientUserMessageId
    // A settled page owns the reply text, but may omit its executor timing.
    if (name === 'response.completed' && subtaskId && (!options.changedThread || threadId)) {
      const reply = replyByTurn.get(subtaskId)
      const index = reply && untimedReplies?.get(reply.id)
      if (
        index !== undefined &&
        messages[index]?.id === reply?.id &&
        messages[index]?.subtaskId === subtaskId
      ) {
        messages = restoreCompletionTiming(messages, index, data)
        childrenInFlight.messages = messages
      }
    }
    const slot = { action, subtaskId, threadId }
    replay.push(slot)
    if (
      subtaskId &&
      snapshotTurns.has(subtaskId) &&
      replyByTurn.get(subtaskId)?.status !== 'failed' &&
      (!options.changedThread || threadId) &&
      (name === 'response.block.created' || name === 'response.block.updated')
    )
      pairChildResults(childrenInFlight, slot, data, subtaskId, threadId ?? currentThread)
  }
  for (const { action, subtaskId, threadId } of replay) {
    if (action.type === 'stream') {
      const { name, payload } = action.event
      const data = eventResult(payload)
      const turnStatus = subtaskId ? replyByTurn.get(subtaskId)?.status : undefined
      const settled = turnStatus === 'completed' || turnStatus === 'failed'
      if (name === 'response.output_text.discarded') {
        const ids = streamOutputChunk(name, payload)?.discardedItemIds
        if (!subtaskId || !ids?.length) continue
        // A completed page can contain either the withdrawn draft or its
        // replacement under the same ID. Resolve withdrawals in event order.
        if (settled) {
          pendingDiscards.set(subtaskId, withdrawOutput(ids, pendingDiscards.get(subtaskId)))
          continue
        }
        // A live retry can reuse an item ID without emitting a new offset.
        for (const id of ids) resetRetryCursor(replayText, subtaskId, id)
        messages = reconcileRetryOutput(messages, subtaskId, withdrawOutput(ids))
        continue
      }
      if (
        subtaskId &&
        settled &&
        !updatesIndependentBlock(
          name,
          data,
          runningCommands.get(subtaskId),
          subtaskId,
          turnStatus === 'completed' && (!options.changedThread || threadId) ? messages : undefined
        )
      ) {
        const pending = pendingDiscards.get(subtaskId)
        if (pending) recordRetryText(action, subtaskId, pending)
        continue
      }
      if (subtaskId && isTextDelta(name)) {
        const replay = positionBufferedTextDelta(action, subtaskId, replayText)
        if (replay) messages = chatReducer(messages, replay, settledInputs)
        continue
      }
      if (subtaskId && (name === 'response.block.created' || name === 'response.block.updated')) {
        const pending = replayText.processes.get(subtaskId)
        if (pending) {
          const replay = positionBufferedProcess(action, subtaskId, pending, replayText)
          messages = chatReducer(messages, replay, settledInputs)
          continue
        }
      }
    }
    messages = chatReducer(messages, action, settledInputs)
  }
  for (const [turn, pending] of pendingDiscards)
    messages = reconcileRetryOutput(messages, turn, pending)
  if (openingClient && first) messages = restoreSplitPrompt(messages, first, openingClient)
  return {
    messages,
    resetPagination,
    rewind,
    suspended,
    edges: latest.edges,
    firstTurn: latest.first,
    replaced,
  }
}

// A split turn can start with guidance followed by its continuation.
function splitReplyOffset(rows: ChatMessage[]) {
  const [head, next] = rows
  return head?.role === 'user' && head.runtimeGuidance && next && sameMessageTurn(head, next)
    ? 1
    : 0
}

// Reattach only the prompt confirmed by the stream. The send receipt may
// precede the read, be replayed during it, or arrive after it completes.
function restoreSplitPrompt(messages: ChatMessage[], first: ChatMessage, client: string) {
  const offset = splitReplyOffset(messages)
  const reply = messages[offset]
  if (!reply?.subtaskId || reply.id !== first.id || !sameMessageTurn(reply, first)) return messages
  if (reply.runtimeClientUserMessageId && reply.runtimeClientUserMessageId !== client)
    return messages
  const current = userMessageIndex(messages).position(client)
  if (current !== undefined && !unboundLocalPrompt(messages[current]!)) return messages
  let next = messages
  if (!reply.runtimeClientUserMessageId) {
    next = messages.slice()
    next[offset] = { ...reply, runtimeClientUserMessageId: client }
  }
  if (current !== undefined)
    next = bindStreamUser(next, { subtaskId: reply.subtaskId, clientUserMessageId: client })
  return next === messages ? messages : resolveMobileUserInput(next)
}

export function excludeSupersededMessages<
  T extends { subtaskId?: string | number | null; turnId?: string | number | null },
>(messages: T[], superseded: ReadonlySet<string>): T[] {
  if (superseded.size === 0) return messages
  return messages.filter(
    message => !superseded.has(String(message.turnId ?? message.subtaskId ?? ''))
  )
}

// Even an empty older page can withdraw an earlier row or one of its
// nested children. Preserve the guidance index in the same filtering pass.
export function withdrawHistory(rows: ChatMessage[], removed: ReadonlySet<string>) {
  const retained: ChatMessage[] = []
  const users = new UserMessageIndex()
  let active = 0
  let changed = false
  for (const row of rows) {
    const turn = row.turnId ?? row.subtaskId
    if (turn && removed.has(turn)) {
      changed = true
      continue
    }
    const next = pruneRetainedParent(row, removed)
    if (next !== row) changed = true
    users.add(next, retained.length)
    active += activeMessage(next)
    retained.push(next)
  }
  if (!changed) return rows
  userMessageIndices.set(retained, users)
  recordMessageActivity(retained, active)
  return retained
}

function isTextDelta(name: string): boolean {
  return name === 'response.output_text.delta' || name === 'response.refusal.delta'
}

// A retry may start with the same prefix as the discarded text. Defer the
// comparison until all events for this read have been applied in order.
function recordRetryText(
  action: Extract<ChatAction, { type: 'stream' }>,
  turn: string,
  pending: RetryItems
) {
  const { name, payload } = action.event
  const data = eventResult(payload)
  if (name === 'response.block.created' || name === 'response.block.updated') {
    const block = recordField(data, 'block')
    const id = idField(data, 'blockId') ?? idField(data, 'block_id') ?? idField(block, 'id')
    if (
      !id ||
      !pending.has(id) ||
      block.parentToolUseId != null ||
      block.parent_tool_use_id != null
    )
      return
    if (name === 'response.block.created') {
      if (block.type === 'text' && typeof block.content === 'string' && block.content) {
        pending.set(id, {
          content: block.content,
          complete: isTerminalBlockStatus(normalizeBlockStatus(stringField(block, 'status'))),
        })
        return id
      }
      return
    }
    const update = blockUpdates(recordField(data, 'updates'))
    const prior = pending.get(id)
    if (!prior || prior.complete || update.parentToolUseId) return
    const next = update.contentDelta
      ? appendTextDelta(prior, update.contentDelta, update.contentOffset, 'positioned')
      : update.content
        ? { content: update.content }
        : prior
    const completed = update.status && isTerminalBlockStatus(update.status) && !hasTextGap(next)
    pending.set(id, completed ? { content: next.content, complete: true } : next)
    if (update.contentOffset !== undefined && update.contentDelta) return id
    return
  }
  const id = idField(data, 'itemId') ?? idField(data, 'item_id')
  if (!id || !pending.has(id)) return
  if (name === 'response.completed') {
    const content = data.valueOrigin === 'final' && completedContent(data)
    if (content) pending.set(id, { content, complete: true })
    return
  }
  if (
    !isTextDelta(name) &&
    name !== 'response.output_text.done' &&
    name !== 'response.refusal.done'
  )
    return
  const chunk = streamOutputChunk(name, payload)
  if (!chunk?.content) return
  if (chunk.contentMode === 'snapshot') {
    pending.set(id, { content: chunk.content, complete: true })
    return
  }
  const prior = pending.get(id)
  if (prior?.complete) return
  const { offset, mode } = textDeltaTarget(payload, data, turn)
  pending.set(id, appendTextDelta(prior ?? { content: '' }, chunk.content, offset, mode))
}

interface ReplayItem {
  content: string
  type?: string
  parentToolUseId?: string
  contentOriginalChars?: number
}

interface ReplayText {
  before: ReadonlyMap<string, ReplayItem>
  page: Map<string, ReplayItem>
  cursors: Map<string, { content: string } | null>
  retries: Map<string, { divergence: number; checked: boolean }>
  processes: Map<string, RetryItems>
  recovering: boolean
}

function isWholeParentText(item?: ReplayItem): item is ReplayItem {
  return !!item && !item.parentToolUseId && !hasTextGap(item) && hasTextOrigin(item)
}

// Native retries reuse the item ID and restart at zero. The page must differ
// from every withdrawn attempt at a position actually observed in both.
function resetRetryCursor(text: ReplayText, turn: string, id: string) {
  const key = textKey(turn, id)
  const processes = text.processes.get(turn)
  const prior = processes?.get(id) ?? text.cursors.get(key) ?? text.before.get(key)
  processes?.delete(id)
  const page = text.page.get(key)
  text.cursors.set(key, { content: '' })
  if (
    isWholeParentText(prior) &&
    isWholeParentText(page) &&
    (page.type === 'assistant_text' || page.type === 'text') &&
    prior.content !== page.content
  ) {
    const end = Math.min(prior.content.length, page.content.length)
    let index = 0
    while (index < end && prior.content[index] === page.content[index]) index++
    if (index < end) {
      const divergence = Math.max(index, text.retries.get(key)?.divergence ?? 0)
      text.retries.set(key, { divergence, checked: false })
      if (page.type === 'text') {
        const pending: RetryItems = processes ?? new Map()
        pending.set(id, null)
        text.processes.set(turn, pending)
      }
      return
    }
  }
  text.page.delete(key)
  text.retries.delete(key)
}

// Compare once per attempt. Only positioned continuations can deduplicate a
// page suffix that arrives again after replay has finished.
function retryPageContent(
  text: ReplayText,
  key: string,
  next: ReplayItem,
  type: 'text' | 'assistant_text'
) {
  const retry = text.retries.get(key)
  if (!retry || retry.checked || next.content.length <= retry.divergence || hasTextGap(next)) return
  const page = text.page.get(key)
  if (page?.type !== type) return
  retry.checked = true
  if (page.content.length > next.content.length && page.content.startsWith(next.content))
    return page.content
}

function positionBufferedProcess(
  action: Extract<ChatAction, { type: 'stream' }>,
  turn: string,
  pending: RetryItems,
  text: ReplayText
) {
  const id = recordRetryText(action, turn, pending)
  if (!id) return action
  const next = pending.get(id)
  if (!next || next.complete) return action
  const content = retryPageContent(text, textKey(turn, id), next, 'text')
  if (!content) return action
  const { name, payload } = action.event
  const data = eventResult(payload)
  // Deliver the verified page as a snapshot, preserving the native status.
  const field = name === 'response.block.created' ? 'block' : 'updates'
  const snapshot: Record<string, unknown> = { ...recordField(data, field), content }
  delete snapshot.contentDelta
  delete snapshot.content_delta
  delete snapshot.contentOffset
  delete snapshot.content_offset
  return {
    ...action,
    event: { name, payload: { ...payload, data: { ...data, [field]: snapshot } } },
  }
}

function positionBufferedTextDelta(
  action: Extract<ChatAction, { type: 'stream' }>,
  subtaskId: string,
  text: ReplayText
): ChatAction | undefined {
  const { name, payload } = action.event
  const data = eventResult(payload)
  const { itemId, offset, mode } = textDeltaTarget(payload, data, subtaskId)
  const key = textKey(subtaskId, itemId)
  const page = text.page.get(key)
  let observed = text.cursors.get(key)
  if (observed === undefined) {
    const before = text.before.get(key)
    // Only an unchanged page item proves a legacy cursor survived a disconnect.
    if (text.recovering && page && before?.content !== page.content) text.cursors.set(key, null)
    else observed = before
  }
  const delta = stringField(data, 'delta') ?? ''
  if (observed || offset === 0) {
    const next = appendTextDelta(observed ?? { content: '' }, delta, offset, mode)
    text.cursors.set(key, next)
    const content = mode === 'positioned' && retryPageContent(text, key, next, 'assistant_text')
    if (content)
      return {
        type: 'stream',
        event: {
          name,
          payload: { ...payload, data: { ...data, delta: content, item_offset_chars: 0 } },
        },
      }
  }
  if (offset !== undefined || !page) return action
  if (!observed) return undefined
  return {
    type: 'stream',
    event: {
      name,
      payload: { ...payload, data: { ...data, block_offset: streamTextLength(observed) } },
    },
  }
}

function textKey(turnId: string, itemId: string): string {
  return JSON.stringify([turnId, itemId])
}

function indexAssistantText(
  messages: ChatMessage[],
  recovery?: Map<ChatMessage, InterruptedRow>,
  updates?: ReturnType<typeof parentUpdates>,
  page?: { turns: TranscriptEdges['latest']; commandExits: CommandExits }
) {
  const index = new Map<string, ReplayItem>()
  for (const message of messages) {
    const turn = activeTurn(message)
    if (message.role !== 'assistant' || !turn) continue
    const refreshed = page?.turns.has(turn) === true
    const exits = refreshed ? page?.commandExits : undefined
    let gaps: InterruptedRow | undefined
    let slot = -1
    for (const block of message.blocks ?? []) {
      slot++
      const type = block.type
      if (type === 'subagent' && (refreshed || updates?.watchRetained))
        updates?.observe(message, block.id, slot, refreshed)
      if (
        exits &&
        type === 'tool' &&
        !block.parentToolUseId &&
        isTerminalBlockStatus(block.status) &&
        commandExecutionPayload(block)
      ) {
        const commands = exits.get(turn) ?? new Map()
        commands.set(block.id, { message, block })
        exits.set(turn, commands)
      }
      if (type !== 'text') continue
      index.set(textKey(turn, block.id), block)
      if (recovery && !block.parentToolUseId && hasTextGap(block)) {
        gaps ??= { positions: new Map(), blocks: new Map() }
        gaps.blocks.set(block.id, block)
      }
    }
    const items = message.runtimeDisplayItems ?? []
    for (let position = 0; position < items.length; position++) {
      const item = items[position]!
      if (item.type !== 'assistant_text') continue
      index.set(textKey(turn, item.id), item)
      if (recovery && hasTextGap(item)) {
        gaps ??= { positions: new Map(), blocks: new Map() }
        gaps.positions.set(item.id, position)
      }
    }
    if (gaps) recovery?.set(message, gaps)
  }
  return index
}

interface ScopedAction {
  action: ChatAction
  subtaskId?: string
  threadId?: string
}

interface ChildStart {
  slot: ScopedAction
  block: Record<string, unknown>
  output?: string[]
  snapshotOutput?: unknown
}

interface ChildReplay {
  pending: Map<string, ChildStart>
  previous: ChatMessage[]
  messages: ChatMessage[]
}

// History can show an ended agent before its children. Fold each verified
// result into its creation slot since siblings can finish out of order.
function pairChildResults(
  replay: ChildReplay,
  slot: ScopedAction,
  data: Record<string, unknown>,
  turn: string,
  thread?: string | null
) {
  if (slot.action.type !== 'stream' || data.replacesItemId != null || data.replaces_item_id != null)
    return
  const updates = recordField(data, 'updates')
  if (updates.parentToolUseId != null || updates.parent_tool_use_id != null) return
  const { pending, messages } = replay
  if (slot.action.event.name === 'response.block.created') {
    const block = recordField(data, 'block')
    const id = idField(block, 'id')
    const parent = block.parentToolUseId ?? block.parent_tool_use_id
    if (!id || typeof parent !== 'string' || !parent) return
    if (block.type === 'tool') {
      if (block.status !== 'pending' || !validChildToolSnapshot(data)) return
    } else if (
      (block.type !== 'text' && block.type !== 'thinking') ||
      block.status !== 'streaming' ||
      !id.startsWith(parent + ':') ||
      typeof block.content !== 'string'
    )
      return
    const target = nativeSubagentTarget(messages, turn, id, parent)
    if (
      !target ||
      target.block ||
      target.agent.status !== 'done' ||
      parent !== 'subagent-' + target.agent.agentThreadId
    )
      return
    const key = JSON.stringify([thread, turn, id])
    if (!pending.has(key)) pending.set(key, { slot, block })
    return
  }
  const delta = updates.toolOutputDelta ?? updates.tool_output_delta
  const output = data.block == null && updates.status === 'streaming' && typeof delta === 'string'
  if (!pending.size && !output) return
  const id = idField(data, 'blockId') ?? idField(data, 'block_id')
  if (!id) return
  const key = JSON.stringify([thread, turn, id])
  let start = pending.get(key)
  if (output) {
    if (!start) {
      start = openChildTool(replay, slot, turn, id)
      if (!start) return
      pending.set(key, start)
    }
    if (start.block.type === 'tool') {
      start.output ??= []
      start.output.push(delta)
    }
    return
  }
  if (!start || start.slot.action.type !== 'stream') return
  if (start.block.type === 'tool') {
    const final = childToolResult(start, slot.action, data, updates)
    if (!final) return
    start.slot.action = final
  } else {
    if (data.block != null || updates.status !== 'done' || typeof updates.content !== 'string')
      return
    const { name, payload } = start.slot.action.event
    const block = { ...start.block, content: updates.content, status: 'done' }
    start.slot.action = {
      type: 'stream',
      event: { name, payload: { ...payload, data: { ...eventResult(payload), block } } },
    }
  }
  pending.delete(key)
}

// A call may already be streaming when the read starts. Its earlier output
// is the base for deltas, even if the incoming page includes some of them.
function openChildTool(
  { messages, previous }: ChildReplay,
  slot: ScopedAction,
  turn: string,
  id: string
): ChildStart | undefined {
  const current = nativeSubagentTarget(messages, turn, id)
  if (
    current?.agent.status !== 'done' ||
    current.block?.type !== 'tool' ||
    !isActiveStatus(current.block.status)
  )
    return
  const prior = nativeSubagentTarget(previous, turn, id)
  if (
    !prior ||
    !sameNativeSubagent(prior.agent, current.agent) ||
    !isActiveStatus(prior.agent.status) ||
    prior.block?.type !== 'tool' ||
    !isActiveStatus(prior.block.status) ||
    prior.block.toolName !== current.block.toolName ||
    prior.block.parentToolUseId !== current.agent.id
  )
    return
  const { type, toolName, parentToolUseId, toolOutput } = prior.block
  return {
    slot,
    block: { id, type, toolName, parentToolUseId, toolOutput },
    snapshotOutput: current.block === prior.block ? undefined : current.block.toolOutput,
  }
}

// A terminal tool snapshot omits output the executor already streamed.
function childToolResult(
  start: ChildStart,
  action: Extract<ChatAction, { type: 'stream' }>,
  data: Record<string, unknown>,
  updates: Record<string, unknown>
) {
  if (data.block == null) return
  const { block, output } = start
  const inline = recordField(data, 'block')
  const status = normalizeBlockStatus(
    stringField(updates, 'status') ?? stringField(inline, 'status')
  )
  if (
    !isTerminalBlockStatus(status) ||
    inline.type !== 'tool' ||
    !validChildToolSnapshot(data) ||
    idField(inline, 'id') !== idField(block, 'id') ||
    (inline.toolName ?? inline.tool_name) !== (block.toolName ?? block.tool_name) ||
    (inline.parentToolUseId ?? inline.parent_tool_use_id) !==
      (block.parentToolUseId ?? block.parent_tool_use_id)
  )
    return
  const snapshot = inline.toolOutput ?? inline.tool_output
  if (
    !output ||
    (updates.toolOutput ?? updates.tool_output) !== undefined ||
    (snapshot != null && snapshot !== '')
  )
    return action
  const toolOutput = String(block.toolOutput ?? block.tool_output ?? '') + output.join('')
  if (start.snapshotOutput != null && !toolOutput.startsWith(String(start.snapshotOutput)))
    return action
  const { name, payload } = action.event
  return {
    type: 'stream',
    event: {
      name,
      payload: { ...payload, data: { ...data, updates: { ...updates, toolOutput } } },
    },
  } as const
}

function updatesIndependentBlock(
  eventName: string,
  data: Record<string, unknown>,
  running: ReadonlySet<string> | undefined,
  subtaskId: string,
  messages?: ChatMessage[]
): boolean {
  const created = eventName === 'response.block.created'
  if (!created && eventName !== 'response.block.updated') return false
  const inline = recordField(data, 'block')
  const id = idField(data, 'blockId') ?? idField(data, 'block_id') ?? idField(inline, 'id')
  if (!id) return false
  const updates = recordField(data, 'updates')
  const status = normalizeBlockStatus(
    stringField(updates, 'status') ?? stringField(inline, 'status')
  )
  const terminal = isTerminalBlockStatus(status)
  const parentId = inline.parentToolUseId ?? inline.parent_tool_use_id
  if (
    data.replacesItemId != null ||
    data.replaces_item_id != null ||
    updates.parentToolUseId != null ||
    updates.parent_tool_use_id != null
  )
    return false
  if (!created && terminal && running?.has(id) && parentId == null) return true
  const parent = typeof parentId === 'string' ? parentId : undefined
  if (!messages || (data.block != null && (idField(inline, 'id') !== id || !parent))) return false
  // A later wait can finish a spawn outside this turn. The reducer verifies
  // its task, active session and native owner before applying the notification.
  if (!created && terminal && nativeSubagentStatus(data)?.terminal) return true
  const target = nativeSubagentTarget(messages, subtaskId, id, parent)
  if (!target || !acceptsNativeBlockEvent(target, status, created)) return false
  const { block } = target
  if (inline.type === 'tool') {
    if (!validChildToolSnapshot(data)) return false
    const name = inline.toolName ?? inline.tool_name
    // A tool can finish with just a snapshot. A known pending tool may also
    // receive its final output after the agent itself has completed.
    if (!created && !terminal) return false
    return !block || (block.type === 'tool' && block.toolName === name)
  }
  if (created)
    return (
      (inline.type === 'text' || inline.type === 'thinking') && typeof inline.content === 'string'
    )
  if (!block || data.block != null) return false
  if (terminal) return true
  if (status !== 'streaming') return false
  if (block.type === 'tool')
    return typeof (updates.toolOutputDelta ?? updates.tool_output_delta) === 'string'
  return (
    (block.type === 'text' || block.type === 'thinking') &&
    typeof (updates.contentDelta ?? updates.content_delta) === 'string'
  )
}
