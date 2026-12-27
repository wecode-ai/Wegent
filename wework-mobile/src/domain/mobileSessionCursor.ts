import { base64urlnopad } from '@scure/base'
import type { RuntimeTranscriptResponse } from '@/types/runtime'
import { parseRecord } from './mobileMessageFields'
import { firstActivePrompt, type TranscriptEdges } from './runtimeTranscript'

// RuntimeWorkRpcHandler::read_conversation_transcript wraps an intra-session
// cursor with its native offset. A null offset identifies the adjacent thread.
function sessionBoundary(page: RuntimeTranscriptResponse, cursor: string | null | undefined) {
  const prefix = 'wework-session:v1:'
  if (
    page.hasMoreBefore !== true ||
    !('sessionThreadId' in page) ||
    page.sessionThreadId !== page.threadId ||
    typeof cursor !== 'string' ||
    !cursor.startsWith(prefix) ||
    cursor.length - prefix.length > 16384
  )
    return
  try {
    const bytes = base64urlnopad.decode(cursor.slice(prefix.length))
    const boundary = parseRecord(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (boundary?.task === page.taskId && boundary.ascending === false) return boundary
  } catch {
    // Malformed cursors prove neither receipt ownership nor history continuity.
    return
  }
}

function startsAfterSession(page: RuntimeTranscriptResponse, previous: string) {
  const boundary = sessionBoundary(page, page.beforeCursor)
  return boundary?.thread === previous && boundary.native === null
}

// The executor reclaims the oldest closed session first. A cursor at the
// adjacent thread is also proof that the entire active session was loaded.
export function retainedSessionBoundary(
  page: RuntimeTranscriptResponse,
  edges: TranscriptEdges,
  cursor?: string | null
) {
  const oldest = edges.closed ? edges.closed.activeOldest : edges.oldest
  if (!oldest || oldest.sessionOffset || !page.threadId) return
  const boundary = sessionBoundary(page, edges.closed?.cursor ?? edges.invalidCursor ?? cursor)
  if (!boundary || typeof boundary.thread !== 'string' || !boundary.thread) return
  if (boundary.thread === page.threadId) {
    if (
      !edges.closed &&
      !edges.invalidCursor &&
      typeof boundary.native === 'string' &&
      boundary.native
    )
      return 'active'
    return
  }
  if (boundary.native !== null || (edges.closed && boundary.thread !== edges.closed.thread)) return
  if (!edges.closed && !edges.invalidCursor) return 'active'
  // An explicitly retired immediate neighbor leaves no older session.
  return { oldest, cursor: edges.closed?.cursor ?? null }
}

// Only a native opening with an explicit client ID can stand in for a lost start.
export function confirmedSegmentOpening(
  page: RuntimeTranscriptResponse,
  previousThreadId?: string | null
) {
  const prompt = firstActivePrompt(page)
  if (
    !prompt ||
    !previousThreadId ||
    previousThreadId === prompt.threadId ||
    ((page.beforeCursor != null || page.hasMoreBefore) &&
      !startsAfterSession(page, previousThreadId))
  )
    return
  return { ...prompt, previousThreadId }
}
