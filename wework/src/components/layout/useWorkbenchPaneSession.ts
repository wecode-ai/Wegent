import { useRuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'
import { useScopedComposerAttachments } from '@/features/workbench/useScopedComposerAttachments'
import { useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { WorkbenchOwnerLeaseContext } from '@/features/workbench/workbenchContexts'
import { useTranslation } from '@/hooks/useTranslation'
import { useCallback, useContext, useMemo, useState, useSyncExternalStore } from 'react'
import { resolvePaneInputScopeKey } from './workbenchPaneSessionHelpers'
import { createWorkbenchPaneSessionSource } from './workbenchPaneSessionSource'
import type { WorkbenchPaneSessionOptions } from './workbenchPaneSessionTypes'

export { runtimeTurnNavigationLoadOptions } from '@wegent/chat-core/runtime-transcript-page'
export { RUNTIME_RETRY_CONTINUATION_PROMPT } from './runtimeRetry'
export {
  resolveRuntimeTranscriptPageSize,
  rollbackRejectedRuntimeConversationTurn,
  runtimeTranscriptHasMoreBefore,
} from './workbenchPaneSessionHelpers'

export function useWorkbenchPaneSession({
  currentRuntimeTask,
  scopeKey,
  projectId,
  debugSnapshotEnabled = true,
  presentationActive = true,
  separateTranscript = false,
  projectChatOverride,
}: WorkbenchPaneSessionOptions) {
  const { t } = useTranslation('common')
  const [draftEditVersions] = useState(() => new Map<string, number>())
  const baseWorkbench = useWorkbenchPaneContext()
  const workbench = useMemo(
    () =>
      projectChatOverride ? { ...baseWorkbench, projectChat: projectChatOverride } : baseWorkbench,
    [baseWorkbench, projectChatOverride]
  )
  const retainOwner = useContext(WorkbenchOwnerLeaseContext)
  const lifecycleStore = useRuntimeTaskLifecycleStore()
  const inputScopeKey = resolvePaneInputScopeKey(
    currentRuntimeTask,
    scopeKey,
    workbench.projectChat.scopeKey
  )
  const attachmentState = useScopedComposerAttachments(workbench.projectChat, inputScopeKey)
  const external = useMemo(
    () => ({
      t,
      draftEditVersions,
      currentRuntimeTask,
      inputScopeKey,
      projectId,
      debugSnapshotEnabled,
      presentationActive,
      workbench,
      lifecycleStore,
      attachmentState,
    }),
    [
      t,
      draftEditVersions,
      currentRuntimeTask,
      inputScopeKey,
      projectId,
      debugSnapshotEnabled,
      presentationActive,
      workbench,
      lifecycleStore,
      attachmentState,
    ]
  )
  const [owner, setOwner] = useState(() =>
    createWorkbenchPaneSessionSource(external, separateTranscript)
  )
  let source = owner
  if (!source.matches(external)) {
    source = createWorkbenchPaneSessionSource(external, separateTranscript)
    setOwner(source)
  }
  const subscribe = useCallback(
    (listener: () => void) => {
      const releaseOwner = retainOwner?.()
      const unsubscribe = source.subscribe(external, listener)
      return () => {
        unsubscribe()
        releaseOwner?.()
      }
    },
    [external, retainOwner, source]
  )
  const snapshot = useSyncExternalStore(subscribe, source.getSnapshot, source.getSnapshot)
  return useMemo(
    () => ({
      ...snapshot,
      transcript: source.transcript,
      subscribeTaskSummary: source.subscribeTaskSummary,
    }),
    [snapshot, source]
  )
}
export type WorkbenchPaneSession = ReturnType<typeof useWorkbenchPaneSession>
