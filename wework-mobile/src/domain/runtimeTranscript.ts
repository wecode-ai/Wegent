import { projectRuntimePaneTranscript } from '../../../packages/chat-core/src/runtime-transcript-page'
import { projectRuntimeConversationTurns } from '../../../packages/chat-core/src/runtime-turn-projection'
import {
  mergeRuntimeConversationTurn,
  mergeRuntimeConversationItems,
} from '../../../packages/chat-core/src/runtime-turn-merge'
import type { RuntimeConversationTurn as Turn } from '../../../packages/chat-core/src/runtime-conversation'
import type { RuntimeTranscriptResponse as CoreTranscript } from '../../../packages/chat-core/src/runtime'
import type { RuntimeTranscriptMessage, RuntimeTranscriptResponse } from '@/types/runtime'

export interface TranscriptEdges {
  oldest?: Turn
  latest: ReadonlyMap<string | null, Turn>
}
// Native item positions belong to this read, never to the persisted disk preview.
const pageTurns = new WeakMap<
  RuntimeTranscriptMessage[],
  { first: Turn; last: Turn; byId: TranscriptEdges['latest'] }
>()

/** Use the PC cloud-device projection before adapting native presentation. */
export function projectMobileRuntimeTranscript(
  response: CoreTranscript & { taskId: string }
): RuntimeTranscriptResponse {
  if (!Array.isArray(response.turns)) {
    throw new Error('Runtime transcript response is missing canonical turns')
  }
  const page = projectRuntimePaneTranscript(response)
  const superseded = new Set(page.supersededTurnIds)
  const turns = page.turns.filter(turn => turn.id === null || !superseded.has(turn.id))
  const messages = mobileRows(turns, page.turns.length ? undefined : page.messages)
  return { ...response, messages }
}

function mobileRows(
  turns: Turn[],
  messages = projectRuntimeConversationTurns(turns)
): RuntimeTranscriptMessage[] {
  const turnById = new Map(turns.map(turn => [turn.id, turn]))
  const rows = messages.map(message => {
    const turn = message.turnId ? turnById.get(message.turnId) : undefined
    const endedAt =
      typeof turn?.completedAt === 'number' ? turn.completedAt : Date.parse(turn?.completedAt ?? '')
    const durationMs =
      turn?.durationMs ??
      (turn?.startedAt !== undefined && endedAt >= turn.startedAt
        ? endedAt - turn.startedAt
        : undefined)
    return {
      ...message,
      blocks: message.blocks?.map(block => ({ ...block })),
      runtimeItems: message.runtimeDisplayItems,
      completedAt: turn?.completedAt ?? message.completedAt,
      durationMs,
    }
  })
  if (turns.length) pageTurns.set(rows, { first: turns[0]!, last: turns.at(-1)!, byId: turnById })
  return rows
}

function sameTurn(a: Turn | undefined, b: Turn | undefined) {
  return !!a?.id && a.id === b?.id && (a.sessionOffset ?? 0) === (b.sessionOffset ?? 0)
}

export interface JoinedReply {
  sourceId: string
  targetId: string
  previousItems: ReadonlySet<string>
}

// Only the first visible row can straddle a page boundary. Older guidance can
// change its view ID, so locate it by native item before falling back to row ID.
function projectedPrefix(current: Turn, joined: Turn) {
  const first = mobileRows([current])[0]
  const rows = mobileRows([joined])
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

// A latest read replaces its own range. Only a verified prefix outside that
// range can be retained, never withdrawn items or an older copy of the tail.
function restorePrefix(first: Turn, known?: Turn) {
  // A supplied opening identity also covers a deliberately suppressed prompt.
  if (!known || !sameTurn(first, known) || first.clientUserMessageId) return first
  const start = first.position
  const boundary =
    start === undefined ? known.items.findIndex(item => item.id === first.items[0]?.id) : -1
  const prefix =
    start !== undefined
      ? known.items.filter(item => item.position !== undefined && item.position < start)
      : boundary > 0
        ? known.items.slice(0, boundary)
        : []
  if (!prefix.length) return first
  return {
    ...first,
    clientUserMessageId: known.clientUserMessageId,
    items: mergeRuntimeConversationItems(prefix, first.items),
  }
}

export function latestTranscriptPage(page: RuntimeTranscriptResponse, previous?: TranscriptEdges) {
  const native = pageTurns.get(page.messages)
  let latest = native?.byId ?? new Map<string | null, Turn>()
  let first = native?.first
  if (first?.id && previous && (page.beforeCursor || page.hasMoreBefore)) {
    const joined = restorePrefix(first, previous.latest.get(first.id))
    if (joined !== first) {
      first = joined
      latest = new Map(latest).set(joined.id, joined)
      page = {
        ...page,
        messages: [
          ...mobileRows([joined]),
          ...page.messages.filter(row => row.turnId !== joined.id),
        ],
      }
    }
  }
  const oldest = previous?.oldest
  return { page, first, edges: { latest, oldest: sameTurn(oldest, first) ? first : oldest } }
}

// An older page can end inside the first loaded turn. Join native items before
// projecting them, since both fragments can have the very same assistant row ID.
export function olderTranscriptPage(
  page: RuntimeTranscriptResponse,
  previous: TranscriptEdges | undefined,
  superseded: ReadonlySet<string>
) {
  const native = pageTurns.get(page.messages)
  const last = native?.last
  const current = previous?.oldest
  let oldest = native?.first ?? current
  let latest = previous?.latest ?? new Map<string | null, Turn>()
  if (!last?.id || !current || !sameTurn(last, current) || superseded.has(last.id))
    return { edges: { oldest, latest }, messages: page.messages }
  const joined = mergeRuntimeConversationTurn(current, last)
  const { rows, boundary } = projectedPrefix(current, joined)
  if (oldest === last) oldest = joined
  if (sameTurn(latest.get(last.id), last)) latest = new Map(latest).set(last.id, joined)
  return {
    edges: { oldest, latest },
    messages: [...page.messages.filter(row => row.turnId !== last.id), ...rows],
    boundary,
  }
}
