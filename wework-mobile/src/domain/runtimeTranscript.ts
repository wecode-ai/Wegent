import { projectRuntimePaneTranscript } from '../../../packages/chat-core/src/runtime-transcript-page'
import { eventResult } from '../../../packages/chat-core/src/response-api-decoder'
import { projectRuntimeConversationTurns } from '../../../packages/chat-core/src/runtime-turn-projection'
import {
  mergeRuntimeConversationTurn,
  mergeRuntimeConversationItems,
} from '../../../packages/chat-core/src/runtime-turn-merge'
import type { RuntimeConversationTurn as Turn } from '../../../packages/chat-core/src/runtime-conversation'
import type { RuntimeTranscriptResponse as CoreTranscript } from '../../../packages/chat-core/src/runtime'
import type { RuntimeStreamEvent } from './chatReducer'
import type { transcriptEventIdentity } from './mobileMessageFields'
import type {
  ChatMessage,
  RuntimeTranscriptMessage,
  RuntimeTranscriptResponse,
} from '@/types/runtime'
import { prependPositionedBlocks } from './positionedBlockPage'
import { projectedAgent } from './mobileProcessingBlocks'
import { mobileAssistantViewId } from './mobileGuidance'
import {
  advanceChildHistory,
  attachLaterChildren,
  moveChildLinks,
  pendingChildren,
  type PendingChildren,
} from './transcriptChildren'

export interface TranscriptEdges {
  historyPrunedThrough?: number | null
  invalidCursor?: string
  // Save exactly one boundary when paging out of the active session. Closed
  // rows and their child links can then be retired without replaying active pages.
  closed?: { cursor: string; thread: string; activeOldest?: Turn; children?: PendingChildren }
  oldest?: Turn
  latest: ReadonlyMap<string | null, Turn>
  latestChildren?: PendingChildren
  olderChildren?: PendingChildren
  // Omitted turns are not page anchors. Keep only the evidence needed
  // to reconcile their rows and child links on the next native read.
  omitted?: Map<string, number | undefined>
}
// Native item positions belong to this read, never to the persisted disk preview.
const pageTurns = new WeakMap<
  RuntimeTranscriptMessage[],
  { first: Turn; firstActive?: Turn; turns: Turn[]; byId: TranscriptEdges['latest'] }
>()

// The shared projection also uses the provider's item ID when a prompt
// lacks a client ID. Only an explicit client binding can contradict a stream.
const confirmedOpenings = new WeakSet<Turn>()

// The first active turn on a page may still be partway through its session.
export function firstActivePrompt(page: RuntimeTranscriptResponse) {
  const turn = pageTurns.get(page.messages)?.firstActive
  if (!page.threadId || !turn?.id || !turn.clientUserMessageId || !confirmedOpenings.has(turn))
    return
  return {
    threadId: page.threadId,
    subtaskId: turn.id,
    clientUserMessageId: turn.clientUserMessageId,
  }
}

// Turn IDs can repeat after a segment change. A closed segment can only
// disprove ownership while the new prompt is still outside the read window.
export class TurnClients {
  private segment = 0
  private readonly turns = new Map<
    string,
    { segment: number; client: string; earlier?: Set<string> }
  >()

  nextSegment() {
    this.segment++
  }

  retire(turn: string) {
    const known = this.turns.get(turn)
    if (known) known.segment = -1
  }

  record(turn: string, client: string, source: 'latest' | 'older' | 'start') {
    const known = this.turns.get(turn)
    if (!known) {
      this.turns.set(turn, { segment: this.segment, client })
      return
    }
    if (known.segment === this.segment && source !== 'latest') return
    if (known.client !== client) {
      known.earlier ??= new Set()
      known.earlier.add(known.client)
      known.client = client
    }
    known.segment = this.segment
  }

  match(turn: string, client: string, opening?: string) {
    const known = this.turns.get(turn)
    const active = known?.segment === this.segment ? known.client : opening
    if (active) return active === client ? 'match' : 'mismatch'
    if (known?.client === client || known?.earlier?.has(client)) return 'mismatch'
    return 'unknown'
  }
}

// A retained answer can outlive both edges of the latest page. Index only
// the incoming native prompts, before replaying events against this segment.
export function recordPageOpenings(
  clients: TurnClients,
  page: RuntimeTranscriptResponse,
  superseded: ReadonlySet<string>,
  source: 'latest' | 'older'
) {
  for (const turn of pageTurns.get(page.messages)?.turns ?? []) {
    if (
      turn.id &&
      turn.clientUserMessageId &&
      confirmedOpenings.has(turn) &&
      !superseded.has(turn.id)
    )
      clients.record(turn.id, turn.clientUserMessageId, source)
  }
}

function explicitOpening(source: CoreTranscript['turns'][number]) {
  if (!Array.isArray(source.items)) return
  for (const item of source.items) {
    if (item?.type !== 'user_message' || typeof item.id !== 'string' || !item.id.trim()) continue
    const message = item.message
    if (message.role.toLowerCase() !== 'user') continue
    if (
      (message.runtimeGuidance ?? message.runtime_guidance) &&
      !(message.suppressedUserMessage ?? message.suppressed_user_message)
    )
      continue
    return message.clientUserMessageId ?? message.client_user_message_id
  }
}

type EventIdentity = NonNullable<ReturnType<typeof transcriptEventIdentity>>

export function isTurnStart({ name, payload }: RuntimeStreamEvent) {
  return (
    name === 'response.created' ||
    name === 'response.in_progress' ||
    (name === 'runtime.turn.updated' && eventResult(payload).status === 'started')
  )
}

// A fresh page can still end before a later turn that has already started.
// Keep only starts explicitly admitted to this segment, never infer ownership
// from the first threadless token to arrive.
export function recordLiveOpening(
  clients: TurnClients,
  event: RuntimeStreamEvent,
  { taskId, threadId, subtaskId, clientUserMessageId }: EventIdentity,
  currentThread?: string | null
) {
  if (
    taskId &&
    threadId &&
    threadId === currentThread &&
    subtaskId &&
    clientUserMessageId &&
    isTurnStart(event)
  )
    clients.record(subtaskId, clientUserMessageId, 'start')
}

// The envelope identifies the opening request even for guidance. Its separate
// data.clientGuidanceId identifies the steer, never the owning conversation.
export function matchTurnOpening(
  { name }: RuntimeStreamEvent,
  identity: EventIdentity,
  turnClients: TurnClients,
  opening?: { turn?: string; client?: string }
) {
  const { threadId, subtaskId, clientUserMessageId } = identity
  if (
    threadId ||
    !subtaskId ||
    !clientUserMessageId ||
    (!name.startsWith('response.output_text.') &&
      name !== 'response.guidance.applied' &&
      name !== 'response.block.created' &&
      name !== 'response.block.updated')
  )
    return 'unknown'
  return turnClients.match(
    subtaskId,
    clientUserMessageId,
    opening?.turn === subtaskId ? opening.client : undefined
  )
}

/** Use the PC cloud-device projection before adapting native presentation. */
export function projectMobileRuntimeTranscript(
  response: CoreTranscript & { taskId: string }
): RuntimeTranscriptResponse {
  if (!Array.isArray(response.turns)) {
    throw new Error('Runtime transcript response is missing canonical turns')
  }
  const { historyPrunedThrough } = response
  if (historyPrunedThrough != null && !Number.isSafeInteger(historyPrunedThrough)) {
    throw new Error('Invalid assistant history watermark')
  }
  const page = projectRuntimePaneTranscript(response)
  const superseded = new Set(page.supersededTurnIds)
  const turns = page.turns.filter(turn => turn.id === null || !superseded.has(turn.id))
  const messages = mobileRows(response, turns, page.turns.length ? undefined : page.messages)
  const active = pageTurns.get(messages)?.byId
  if (active && response.runtime === 'codex') {
    for (const batch of [response.turns, response.runtimeTurns ?? []]) {
      for (const source of batch) {
        const turn = active.get(source.id)
        if (
          turn?.clientUserMessageId &&
          !turn.sessionOffset &&
          !turn.orderOnly &&
          !source.sessionOffset &&
          !source.orderOnly &&
          !confirmedOpenings.has(turn) &&
          explicitOpening(source) === turn.clientUserMessageId
        )
          confirmedOpenings.add(turn)
      }
    }
  }
  return { ...response, messages }
}

function mobileRows(
  source: Pick<RuntimeTranscriptResponse, 'taskId' | 'threadId'>,
  turns: Turn[],
  messages = projectRuntimeConversationTurns(turns)
): RuntimeTranscriptMessage[] {
  const turnById = new Map<string | null, Turn>()
  let firstActive: Turn | undefined
  for (const turn of turns) {
    if (!turn.sessionOffset) firstActive ??= turn
    turnById.set(turn.id, turn)
  }
  const rows = messages.map((message, index) => {
    const before = messages[index - 1]
    const turn = message.turnId ? turnById.get(message.turnId) : undefined
    const endedAt =
      typeof turn?.completedAt === 'number' ? turn.completedAt : Date.parse(turn?.completedAt ?? '')
    const durationMs =
      turn?.durationMs ??
      (turn?.startedAt !== undefined && endedAt >= turn.startedAt
        ? endedAt - turn.startedAt
        : undefined)
    // The native item ID locates the page. Display slots, including the
    // inline tool timeline, locate their corresponding block by block ID.
    const display = message.runtimeDisplayItems
    let remapped: typeof display
    let slot = 0
    const blocks = message.blocks?.map(block => {
      while (display?.[slot]?.type === 'assistant_text') slot++
      if (display?.[slot] && display[slot].id !== block.id) {
        remapped ??= display.slice()
        remapped[slot] = { type: 'block', id: block.id }
      }
      slot++
      return block.type === 'subagent' ? projectedAgent(block) : { ...block }
    })
    const id =
      message.runtimeGuidanceContinuation &&
      message.turnId &&
      before?.runtimeGuidance &&
      before.role === 'user' &&
      before.turnId === message.turnId
        ? mobileAssistantViewId(message.turnId, before)
        : message.id
    return {
      ...message,
      // Native turn IDs are local to a segment. Only the active segment
      // shares view keys with the live stream.
      id: turn?.sessionOffset ? JSON.stringify([turn.sessionOffset, id]) : id,
      taskId: source.taskId,
      threadId: source.threadId || undefined,
      sessionOffset: turn?.sessionOffset,
      blocks,
      runtimeItems: remapped ?? display,
      completedAt: turn?.completedAt ?? message.completedAt,
      durationMs,
    }
  })
  if (turns.length) pageTurns.set(rows, { first: turns[0]!, firstActive, turns, byId: turnById })
  return rows
}

function sameTurn(a: Turn | undefined, b: Turn | undefined) {
  return !!a?.id && a.id === b?.id && (a.sessionOffset ?? 0) === (b.sessionOffset ?? 0)
}

// An edit replaces a native turn only in the active segment. Filter before
// projecting ownership so late pages cannot reattach that turn's children.
export function admitTranscriptPage(
  page: RuntimeTranscriptResponse,
  segment: {
    supersededTurnIds: Set<string>
    turnClients: TurnClients
    segmentReplacements?: ReadonlySet<string>
  }
) {
  for (const id of page.supersededTurnIds ?? []) {
    segment.supersededTurnIds.add(id)
    segment.turnClients.retire(id)
  }
  const replaced = segment.segmentReplacements
  if (!replaced?.size) return page
  const active = (offset: number | undefined, id: string | number | null | undefined) =>
    !offset && id != null && replaced.has(String(id))
  const native = pageTurns.get(page.messages)
  if (native) {
    if (!native.turns.some(turn => active(turn.sessionOffset, turn.id))) return page
    const turns = native.turns.filter(turn => !active(turn.sessionOffset, turn.id))
    return { ...page, messages: mobileRows(page, turns) }
  }
  const messages = page.messages.filter(
    row => !active(row.sessionOffset, row.turnId ?? row.subtaskId)
  )
  return messages.length === page.messages.length ? page : { ...page, messages }
}

export interface JoinedReply {
  sourceId: string
  targetId: string
  previousItems: ReadonlySet<string>
}

// Only the first visible row can straddle a page boundary. Older guidance can
// change its view ID, so locate it by native item before falling back to row ID.
function projectedPrefix(page: RuntimeTranscriptResponse, current: Turn, joined: Turn) {
  const first = mobileRows(page, [current])[0]
  const rows = mobileRows(page, [joined])
  if (!first) return { rows }
  const previousItems = new Set(first.runtimeItems?.map(item => item.id))
  let at = rows.findIndex(row => row.runtimeItems?.some(item => previousItems.has(item.id)))
  if (at < 0) at = rows.findIndex(row => row.id === first.id)
  if (at < 0) return { rows }
  if (first.role !== 'assistant') return { rows: rows.slice(0, at) }
  return {
    rows: rows.slice(0, at + 1),
    boundary: { sourceId: first.id, targetId: rows[at]!.id, previousItems },
  }
}

type VisibleText = (turnId: string, itemId: string) => boolean

// A latest read replaces its own range. Only a verified prefix outside that
// range can be retained, never withdrawn items or an older copy of the tail.
function restorePrefix(
  first: Turn,
  known: Turn | undefined,
  visible: VisibleText,
  prefixChildren: Turn['items']
) {
  // A live reply can share the tail's row ID before any part of this turn
  // has been paged in. Only a native read can validate the previous cursor.
  if (!known || !sameTurn(first, known)) return null
  // A supplied opening identity also covers a deliberately suppressed prompt.
  const turnId = first.id
  if (!turnId || first.clientUserMessageId) return first
  // The assistant row ID spans the entire turn, including pages we have never read.
  const anchor = first.items[0]
  if (!anchor) return null
  const boundary = known.items.findIndex(
    item => item.id === anchor.id && item.position === anchor.position
  )
  if (boundary < 0) return null
  if (!boundary) return first
  // A live retry can remove text from an otherwise overlapping native page.
  const prefix: Turn['items'] = []
  for (let index = 0; index < boundary; index++) {
    const item = known.items[index]!
    if (item.type === 'assistant_text' && !visible(turnId, item.id)) continue
    if (item.type === 'block') {
      if (
        item.block.parentToolUseId ||
        (item.block.type === 'subagent' && item.block.children?.length)
      )
        prefixChildren.push(item)
      else if (item.block.type === 'text' && !visible(turnId, item.block.id)) continue
    }
    prefix.push(item)
  }
  if (!prefix.length) return first
  return {
    ...first,
    clientUserMessageId: known.clientUserMessageId,
    items: mergeRuntimeConversationItems(prefix, first.items),
  }
}

export function latestPageSource(page: RuntimeTranscriptResponse) {
  const native = pageTurns.get(page.messages)
  return { children: native && pendingChildren(native.turns), turns: native?.byId }
}

export function latestTranscriptPage(
  page: RuntimeTranscriptResponse,
  previous: TranscriptEdges | undefined,
  latestChildren: PendingChildren | undefined,
  visible: VisibleText
) {
  const native = pageTurns.get(page.messages)
  let latest = native?.byId ?? new Map<string | null, Turn>()
  let first = native?.first
  let olderChildren = previous?.olderChildren
  let preserved: ReadonlySet<string> | undefined =
    native && !page.beforeCursor && !page.hasMoreBefore ? new Set<string>() : undefined
  let verifiedOverlap = false
  let gap: 'new-turn' | 'missing-items' | undefined
  if (native && first?.id && previous && (page.beforeCursor || page.hasMoreBefore)) {
    const known = previous.latest.get(first.id)
    const prefixChildren: Turn['items'] = []
    const joined = restorePrefix(first, known, visible, prefixChildren)
    if (!joined) gap = known ? 'missing-items' : 'new-turn'
    else {
      verifiedOverlap = true
      const advanced = advanceChildHistory(previous, first.id, latest)
      olderChildren = advanced.olderChildren
      preserved = advanced.moved
      if (joined !== first) {
        first = joined
        latest = new Map(latest).set(joined.id, joined)
        const turns = [joined, ...native.turns.slice(1)]
        // The incoming page is already indexed. Add only retained child links.
        if (prefixChildren.length)
          latestChildren = pendingChildren([{ ...joined, items: prefixChildren }], latestChildren)
        page = { ...page, messages: mobileRows(page, turns) }
      }
    }
  }
  const oldest = previous?.oldest
  const edges: TranscriptEdges = {
    historyPrunedThrough: page.historyPrunedThrough,
    closed: previous?.closed,
    latest,
    oldest: sameTurn(oldest, first) ? first : oldest,
    latestChildren,
    olderChildren,
  }
  return { page, first, gap, edges, verifiedOverlap, preserved }
}

// A running page can lag the event stream. Absence alone cannot retract
// a turn. A different prompt occupying the same native position can.
export function reconcileNativeTail(
  previous: TranscriptEdges,
  latest: ReturnType<typeof latestTranscriptPage>,
  superseded: ReadonlySet<string>,
  retainMissing: boolean
) {
  const { edges: page, preserved } = latest
  const replaced = new Set<string>()
  if (!preserved) return { replaced }
  const omitted = new Map<string, number | undefined>()
  function consider(id: string, position?: number) {
    if (page.latest.has(id) || preserved?.has(id) || superseded.has(id)) return
    if (position !== undefined || (retainMissing && previous.latestChildren?.flatTurns.has(id)))
      omitted.set(id, position)
  }
  for (const [id, turn] of previous.latest) {
    if (!id || turn.sessionOffset || turn.orderOnly) continue
    // A live completion can supersede an in-progress native status. The
    // persisted opening slot remains authoritative across that transition.
    consider(id, turn.clientUserMessageId ? turn.position : undefined)
  }
  for (const [id, position] of previous.omitted ?? []) consider(id, position)
  if (!omitted.size) return { replaced }
  const openings = new Set<number>()
  for (const turn of page.latest.values()) {
    if (
      turn.id &&
      !turn.sessionOffset &&
      !turn.orderOnly &&
      turn.clientUserMessageId &&
      turn.position !== undefined &&
      !superseded.has(turn.id) &&
      previous.latest.get(turn.id)?.clientUserMessageId !== turn.clientUserMessageId
    )
      openings.add(turn.position)
  }
  const links = previous.latestChildren
  let carryLinks = false
  for (const [id, position] of omitted) {
    if (position !== undefined && openings.has(position)) {
      replaced.add(id)
      omitted.delete(id)
    } else if (links?.flatTurns.has(id)) carryLinks = true
  }
  if (!retainMissing || !omitted.size) return { replaced }
  page.omitted = omitted
  if (!links || !carryLinks) return { replaced }
  page.latestChildren = moveChildLinks(links, page.latestChildren, omitted, 'merge')
  return { replaced, restored: withOmittedChildren(latest.page, page, superseded) }
}

// A refreshed owner can already have children of its own. Feed it the
// same ordered links as an owner fetched later through pagination.
function withOmittedChildren(
  page: RuntimeTranscriptResponse,
  edges: TranscriptEdges,
  superseded: ReadonlySet<string>
) {
  const turns = pageTurns.get(page.messages)?.turns
  if (!turns) return
  const view = attachLaterChildren(turns, undefined, edges.latestChildren, superseded)
  if (view !== turns) return mobileRows(page, view)
}

// An older page can end inside the first loaded turn. Join native items before
// projecting them, since both fragments can have the very same assistant row ID.
export function olderTranscriptPage(
  page: RuntimeTranscriptResponse,
  previous: TranscriptEdges | undefined,
  superseded: ReadonlySet<string>,
  beforeCursor: string,
  live?: ChatMessage[]
) {
  const turns = pageTurns.get(page.messages)?.turns ?? []
  const last = turns.at(-1)
  const current = previous?.oldest
  const split = last?.id && current && sameTurn(last, current) && !superseded.has(last.id)
  // Both fragments of a split turn must be replaced by the next complete
  // read, even if its prefix arrived on an older page.
  const inLatest = split && sameTurn(previous?.latest.get(last.id), last)
  const thread = 'sessionThreadId' in page ? page.sessionThreadId : undefined
  const closed: TranscriptEdges['closed'] =
    previous?.closed ??
    (typeof thread === 'string' && thread !== page.threadId
      ? { cursor: beforeCursor, thread, activeOldest: current }
      : undefined)
  const children = pendingChildren(
    inLatest ? turns.slice(0, -1) : turns,
    closed ? closed.children : previous?.olderChildren
  )
  const edges: TranscriptEdges = {
    ...previous,
    // A valid older cursor also proves that all more recent sessions survived.
    historyPrunedThrough: page.historyPrunedThrough,
    oldest: turns[0] ?? current,
    latest: previous?.latest ?? new Map(),
    closed: closed && { ...closed, children },
    olderChildren: closed ? previous?.olderChildren : children,
    latestChildren: inLatest
      ? pendingChildren([last], previous?.latestChildren)
      : previous?.latestChildren,
  }
  // Keep native edges flat. Only the view gets children from later turns.
  const project = (source: Turn[]) =>
    attachLaterChildren(source, children, closed ? undefined : edges.latestChildren, superseded)
  const view = project(turns)
  const messages = view !== turns ? mobileRows(page, view) : page.messages
  if (!split) return { edges, messages }
  const directly =
    live && edges.oldest === last && !superseded.size
      ? prependPositionedBlocks(last, current, messages, live)
      : undefined
  const joined = directly?.joined ?? mergeRuntimeConversationTurn(current, last)
  if (edges.oldest === last) edges.oldest = joined
  if (inLatest) edges.latest = new Map(edges.latest).set(last.id, joined)
  if (directly) return { edges, next: directly.next }
  const { rows, boundary } = projectedPrefix(page, current, project([joined])[0]!)
  return {
    edges,
    messages: [...messages.filter(row => row.turnId !== last.id), ...rows],
    boundary,
  }
}
