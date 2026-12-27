import { base64urlnopad } from '@scure/base'
import type { RuntimeTranscriptResponse } from '@/types/runtime'
import { parseRecord } from './mobileMessageFields'
import { firstActivePrompt } from './runtimeTranscript'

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

export function continuesCurrentSession(page: RuntimeTranscriptResponse, cursor?: string | null) {
  const boundary = sessionBoundary(page, cursor)
  return Boolean(
    page.threadId &&
    boundary?.thread === page.threadId &&
    typeof boundary.native === 'string' &&
    boundary.native.length > 0
  )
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
