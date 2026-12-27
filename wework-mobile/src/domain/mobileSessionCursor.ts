import { base64urlnopad } from '@scure/base'
import type { RuntimeTranscriptResponse } from '@/types/runtime'
import { parseRecord } from './mobileMessageFields'
import { firstActivePrompt, type TranscriptEdges } from './runtimeTranscript'

// RuntimeWorkRpcHandler::read_conversation_transcript wraps an intra-session
// cursor with its native offset. A null offset identifies the adjacent thread.
function decodeCursor(task: string, cursor: string | null | undefined) {
  const prefix = 'wework-session:v1:'
  if (
    typeof cursor !== 'string' ||
    !cursor.startsWith(prefix) ||
    cursor.length - prefix.length > 16384
  )
    return
  try {
    const bytes = base64urlnopad.decode(cursor.slice(prefix.length))
    const boundary = parseRecord(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (
      boundary?.task === task &&
      boundary.ascending === false &&
      typeof boundary.thread === 'string' &&
      boundary.thread &&
      (boundary.native === null || (typeof boundary.native === 'string' && boundary.native))
    )
      return boundary
  } catch {
    // Malformed cursors prove neither receipt ownership nor history continuity.
    return
  }
}

function sessionBoundary(page: RuntimeTranscriptResponse, cursor: string | null | undefined) {
  if (
    page.hasMoreBefore !== true ||
    !('sessionThreadId' in page) ||
    page.sessionThreadId !== page.threadId
  )
    return
  return decodeCursor(page.taskId, cursor)
}

export function cursorTargetsSession(task: string, cursor: string, thread: string) {
  return decodeCursor(task, cursor)?.thread === thread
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
  if (!boundary) return
  if (boundary.thread === page.threadId) {
    if (!edges.closed && !edges.invalidCursor && boundary.native !== null) return 'active'
    return
  }
  if (boundary.native !== null || (edges.closed && boundary.thread !== edges.closed.thread)) return
  if (!edges.closed && !edges.invalidCursor) return 'active'
  // An explicitly retired immediate neighbor leaves no older session.
  const retired =
    edges.invalidCursor &&
    edges.closed &&
    cursorTargetsSession(page.taskId, edges.invalidCursor, edges.closed.thread)
  return { oldest, cursor: retired ? null : (edges.closed?.cursor ?? null) }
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
