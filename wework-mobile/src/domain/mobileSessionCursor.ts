import { base64urlnopad } from '@scure/base'
import type { RuntimeTranscriptResponse } from '@/types/runtime'
import { parseRecord } from './mobileMessageFields'
import { firstActivePrompt } from './runtimeTranscript'

// RuntimeWorkRpcHandler::read_conversation_transcript wraps an intra-session
// cursor with its native offset. A null offset identifies the adjacent thread.
function startsAfterSession(page: RuntimeTranscriptResponse, previous: string) {
  const prefix = 'wework-session:v1:'
  const cursor = page.beforeCursor
  if (
    page.hasMoreBefore !== true ||
    !('sessionThreadId' in page) ||
    page.sessionThreadId !== page.threadId ||
    typeof cursor !== 'string' ||
    !cursor.startsWith(prefix)
  )
    return false
  try {
    const bytes = base64urlnopad.decode(cursor.slice(prefix.length))
    const boundary = parseRecord(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    return (
      boundary?.task === page.taskId &&
      boundary.thread === previous &&
      boundary.native === null &&
      boundary.ascending === false
    )
  } catch {
    // A malformed cursor cannot prove receipt ownership. The page still renders.
    return false
  }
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
