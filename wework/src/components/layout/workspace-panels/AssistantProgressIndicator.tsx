import { memo, useSyncExternalStore } from 'react'
import { AssistantThinkingIndicator } from '@wegent/collaboration/conversation'
import { useDocumentEvent } from '@wegent/collaboration/dom-events'
import type { AssistantProgress } from './assistantProgress'

export const AssistantProgressIndicator = memo(function AssistantProgressIndicator({
  progress,
  turnId,
  waiting,
}: {
  progress: AssistantProgress
  turnId: string | null
  waiting: boolean
}) {
  const current = useSyncExternalStore(progress.subscribe, progress.getSnapshot)
  useDocumentEvent('visibilitychange', () => {
    if (document.hidden) progress.clear()
  })
  if (!current || (turnId !== null && current.turnId !== turnId)) return null

  return (
    <div data-testid={waiting ? 'message-assistant-waiting' : undefined} className="mb-4">
      <AssistantThinkingIndicator
        variant="icon-dots"
        activity={current.activity}
        testId={waiting ? 'thinking-indicator' : 'assistant-progress'}
        className="assistant-progress rounded-2xl"
      />
    </div>
  )
})
