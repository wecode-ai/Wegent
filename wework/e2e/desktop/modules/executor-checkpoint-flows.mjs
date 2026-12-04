import {
  verifyLastUserMessageEdit,
  verifyPausedQueueLifecycle,
} from './conversation-navigation.mjs'
import { verifyShortConversationLayout } from './conversation-layout.mjs'
import { verifyRetryFailureRestoration } from './desktop-build-flows.mjs'
import { verifyActiveGoalIdleUnreadLifecycle, verifyBusyTurnGoalHandoff } from './goal-flows.mjs'
import { verifyPastedZipAttachment } from './path-attachment-flows.mjs'
import {
  verifyFollowUpSendRejectionNotice,
  verifyModelServiceConnectionError,
  verifyRateLimitRecovery,
  verifyReconnectRecovery,
} from './resilience-flows.mjs'
import {
  verifyAttachmentComposerClearsOnSubmit,
  verifyAttachmentOnlySidebarLifecycle,
} from './window-attachment-flows.mjs'

export async function verifyExecutorGoalLifecycle({
  conversation,
  executorLogPath,
  nativeCompletionRace,
  restart,
  setPhase,
  phases,
}) {
  setPhase(phases.busyHandoff)
  await verifyBusyTurnGoalHandoff({ ...conversation, executorLogPath })
  setPhase(phases.idleUnread)
  await verifyActiveGoalIdleUnreadLifecycle({
    ...conversation,
    executorLogPath,
    nativeCompletionRace,
  })
  setPhase(phases.restartRecovery)
  await restart()
}

export async function verifyExecutorResilience({
  conversation,
  setPhase,
  phases,
  afterRejection,
  afterQueue,
  afterRetry,
  afterContinuation,
  beforeReconnect,
}) {
  const { control, composerSelector } = conversation
  setPhase(phases.rejection)
  await verifyFollowUpSendRejectionNotice({ composerSelector, control })
  await afterRejection?.()
  setPhase(phases.queue)
  await verifyPausedQueueLifecycle(conversation)
  await afterQueue?.()
  setPhase(phases.retry)
  await verifyRetryFailureRestoration(control, composerSelector)
  const retryTask = await afterRetry?.()
  setPhase(phases.rateLimit)
  await verifyRateLimitRecovery({ composerSelector, control })
  await afterContinuation?.(retryTask, 'rate limit recovery')
  setPhase(phases.connectionError)
  await verifyModelServiceConnectionError({ composerSelector, control })
  await afterContinuation?.(retryTask, 'model connection failure')
  await beforeReconnect?.()
  setPhase(phases.reconnect)
  await verifyReconnectRecovery({ composerSelector, control })
  await afterContinuation?.(retryTask, 'stream reconnect')
}

export async function verifyExecutorConversationEditing({
  conversation,
  phases,
  setPhase,
  open,
  afterEdit,
}) {
  const { composerSelector, control, restartDesktopApp, newChatSelector } = conversation
  setPhase(phases.open)
  control.setScenario('fresh_chat')
  await open()
  const previousRow = await verifyShortConversationLayout(conversation)
  setPhase(phases.edit)
  const editedTaskId = await verifyLastUserMessageEdit({
    composerSelector,
    control,
    restartDesktopApp,
    newChatSelector,
  })
  await afterEdit(previousRow, editedTaskId)
  return previousRow
}

export async function verifyExecutorAttachmentLifecycle({
  conversation,
  sidebar,
  setPhase,
  phases,
  beforeSidebar,
  prepareConversation,
}) {
  const { control, composerSelector } = conversation
  setPhase(phases.submit)
  await verifyAttachmentComposerClearsOnSubmit({ composerSelector, control })
  await beforeSidebar()
  setPhase(phases.sidebar)
  await verifyAttachmentOnlySidebarLifecycle({ ...conversation, ...sidebar })
  setPhase(phases.pastedZip)
  await verifyPastedZipAttachment({ composerSelector, control, prepareConversation })
}
