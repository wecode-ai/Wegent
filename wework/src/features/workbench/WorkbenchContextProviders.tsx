import { useStableEvent } from './useStableEvent'
import { ProjectBridge } from './ProjectControl'
import {
  ComposerPreferencesContext,
  RuntimeTaskRemindersContext,
  SidebarUnreadReaderContext,
  WorkbenchOwnerLeaseContext,
  WorkbenchQueueActionsContext,
  WorkbenchSidebarRemindersContext,
  WorkbenchTaskStatusContext,
} from './workbenchContexts'
import { recordComponentRenderDiagnostic } from '@wegent/collaboration/conversation/conversationDiagnostics'
import { useRuntimeTaskReminders, type RuntimeTaskReminderState } from './runtimeTaskReminders'
import { AttachmentDownloadProvider } from '@/components/chat/AttachmentDownloadProvider'
import { AttachmentPreviewProvider } from '@/components/chat/AttachmentPreviewProvider'
import { WorkspaceFileReaderProvider } from '@/components/chat/WorkspaceFileReaderProvider'
import { DesktopGitAccountConfigurationProvider } from '@/components/settings/DesktopGitAccountConfigurationProvider'
import { QuestionDiscussionScope } from '@/features/notifications/QuestionDiscussionScope'
import { WorkbenchCloudDeviceRestarts } from '@/features/cloud-devices/WorkbenchCloudDeviceRestarts'
import {
  RuntimeTaskLifecycleProvider,
  useRuntimeTaskLifecycleReadStore,
  type RuntimeTaskLifecycleStore,
} from './runtimeTaskLifecycle'
import { WorkbenchContext, WorkbenchPaneContext } from './useWorkbench'
import type { WorkbenchContextValue, WorkbenchPaneContextValue } from './workbenchContextTypes'
import type { WorkbenchSessionOperations } from './workbenchSessionOperations'
import { memo, useCallback, useMemo, useSyncExternalStore, type ReactNode } from 'react'

interface WorkbenchReminderProps {
  cloudInventoryReady: boolean
  devices: WorkbenchContextValue['state']['devices']
  userId: number | undefined
  runtimeWork: WorkbenchContextValue['state']['runtimeWork']
  lifecycleStore: RuntimeTaskLifecycleStore
  services: WorkbenchPaneContextValue['services']
  publish: (reminders: RuntimeTaskReminderState) => void
  children: ReactNode
}

// Defer the projection notification itself. Deferring the value still forces
// a synchronous React commit with the old snapshot on each native update.
// Completion events and pending interactions keep their live subscriptions.
function useReminderSnapshot() {
  const store = useRuntimeTaskLifecycleReadStore()
  const subscribe = useCallback(
    (notify: () => void) => {
      const { port1, port2 } = new MessageChannel()
      let pending = false
      port1.onmessage = () => {
        pending = false
        notify()
      }
      const stop = store.subscribe(() => {
        if (pending) return
        pending = true
        port2.postMessage(null)
      })
      return () => {
        stop()
        port1.onmessage = null
        port1.close()
        port2.close()
      }
    },
    [store]
  )
  return useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot)
}

const WorkbenchReminderProvider = memo(function WorkbenchReminderProvider({
  cloudInventoryReady,
  runtimeWork,
  devices,
  userId,
  lifecycleStore,
  services,
  publish,
  children,
}: WorkbenchReminderProps) {
  const lifecycleSnapshot = useReminderSnapshot()
  const runtimeTaskReminders = useRuntimeTaskReminders({
    cloudInventoryReady,
    runtimeWork,
    devices,
    userId,
    lifecycleStore,
    lifecycleSnapshot,
    services,
    publish,
  })
  const { unreadTaskKeys, unreadByView, markRuntimeTaskRead, unreadKeySource } =
    runtimeTaskReminders
  const readUnread = useStableEvent(() => unreadByView, lifecycleStore)
  const sidebarReminders = useMemo(
    () => ({
      unreadTaskKeys,
      unreadByView,
      markRuntimeTaskRead,
      unreadKeySource,
    }),
    [unreadTaskKeys, unreadByView, markRuntimeTaskRead, unreadKeySource]
  )
  return (
    <RuntimeTaskRemindersContext.Provider value={runtimeTaskReminders}>
      <WorkbenchSidebarRemindersContext.Provider value={sidebarReminders}>
        <SidebarUnreadReaderContext.Provider value={readUnread}>
          {children}
        </SidebarUnreadReaderContext.Provider>
      </WorkbenchSidebarRemindersContext.Provider>
    </RuntimeTaskRemindersContext.Provider>
  )
})

export const WorkbenchContextProviders = memo(function WorkbenchContextProviders({
  syncRuntimeTaskLifecycle,
  value,
  paneValue,
  sharedLifecycleStore,
  lifecycleStore,
  refreshDevicesAfterRestart,
  retainOwner,
  publishTaskReminders,
  children,
}: {
  syncRuntimeTaskLifecycle: boolean
  value: WorkbenchContextValue
  paneValue: WorkbenchPaneContextValue
  sharedLifecycleStore: RuntimeTaskLifecycleStore
  lifecycleStore: RuntimeTaskLifecycleStore
  refreshDevicesAfterRestart: WorkbenchSessionOperations['refreshDevicesAfterRestart']
  retainOwner: () => () => void
  publishTaskReminders: (reminders: RuntimeTaskReminderState) => void
  children: ReactNode
}) {
  recordComponentRenderDiagnostic('workbench-context-providers')
  const { send_key, follow_up_behavior } = value.state.user?.preferences ?? {}
  const composerPreferences = useMemo(
    () => ({ send_key, follow_up_behavior }),
    [send_key, follow_up_behavior]
  )
  const { forceStartRuntimeTask, reorderQueuedRuntimeTask, setWorkbenchError } = value
  const queueActions = useMemo(
    () => ({ forceStartRuntimeTask, reorderQueuedRuntimeTask, setWorkbenchError }),
    [forceStartRuntimeTask, reorderQueuedRuntimeTask, setWorkbenchError]
  )
  const {
    services: { deviceApi },
    setWorkbenchError: setPaneWorkbenchError,
    sendRuntimePaneGuidance,
    sendRuntimePaneMessage,
  } = paneValue
  const taskStatusActions = useMemo(
    () => ({
      deviceApi,
      setWorkbenchError: setPaneWorkbenchError,
      sendRuntimePaneGuidance,
      sendRuntimePaneMessage,
    }),
    [deviceApi, setPaneWorkbenchError, sendRuntimePaneGuidance, sendRuntimePaneMessage]
  )
  return (
    <RuntimeTaskLifecycleProvider store={sharedLifecycleStore} writerStore={lifecycleStore}>
      <AttachmentDownloadProvider
        fetchAttachmentBlob={paneValue.services.attachmentApi?.fetchAttachmentBlob}
      >
        <WorkspaceFileReaderProvider
          readWorkspaceFileChunk={paneValue.workspaceFileApi.readWorkspaceFileChunk}
        >
          <WorkbenchContext.Provider value={value}>
            <WorkbenchPaneContext.Provider value={paneValue}>
              <WorkbenchOwnerLeaseContext.Provider value={retainOwner}>
                <DesktopGitAccountConfigurationProvider>
                  <WorkbenchCloudDeviceRestarts
                    devices={value.state.devices}
                    refreshDevices={refreshDevicesAfterRestart}
                  >
                    <WorkbenchQueueActionsContext.Provider value={queueActions}>
                      <WorkbenchTaskStatusContext.Provider value={taskStatusActions}>
                        <WorkbenchReminderProvider
                          cloudInventoryReady={
                            !paneValue.services.cloudBackgroundApi?.listRuntimeWork ||
                            value.cloudWorkStatus.checks.runtimeWork === 'available'
                          }
                          runtimeWork={value.state.runtimeWork}
                          devices={value.state.devices}
                          userId={value.state.user?.id}
                          lifecycleStore={lifecycleStore}
                          services={paneValue.services}
                          publish={publishTaskReminders}
                        >
                          <ComposerPreferencesContext.Provider value={composerPreferences}>
                            <AttachmentPreviewProvider>
                              <QuestionDiscussionScope>
                                {syncRuntimeTaskLifecycle && <ProjectBridge />}
                                {children}
                              </QuestionDiscussionScope>
                            </AttachmentPreviewProvider>
                          </ComposerPreferencesContext.Provider>
                        </WorkbenchReminderProvider>
                      </WorkbenchTaskStatusContext.Provider>
                    </WorkbenchQueueActionsContext.Provider>
                  </WorkbenchCloudDeviceRestarts>
                </DesktopGitAccountConfigurationProvider>
              </WorkbenchOwnerLeaseContext.Provider>
            </WorkbenchPaneContext.Provider>
          </WorkbenchContext.Provider>
        </WorkspaceFileReaderProvider>
      </AttachmentDownloadProvider>
    </RuntimeTaskLifecycleProvider>
  )
})
