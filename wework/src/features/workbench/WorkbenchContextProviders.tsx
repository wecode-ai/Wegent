import {
  RuntimeTaskRemindersContext,
  WorkbenchOwnerLeaseContext,
  WorkbenchQueueActionsContext,
  WorkbenchSidebarRemindersContext,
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
  useRuntimeTaskLifecycleStoreSnapshot,
  type RuntimeTaskLifecycleStore,
  type RuntimeTaskLifecycleStoreSnapshot,
} from './runtimeTaskLifecycle'
import { WorkbenchContext, WorkbenchPaneContext } from './useWorkbench'
import type { WorkbenchContextValue, WorkbenchPaneContextValue } from './workbenchContextTypes'
import type { WorkbenchSessionOperations } from './workbenchSessionOperations'
import {
  createRuntimeTaskForkRecoveryStore,
  RuntimeTaskForkRecoveryContext,
} from './runtimeTaskForkRecoveryStore'
import { memo, useDeferredValue, useMemo, useState, type ReactNode } from 'react'

interface WorkbenchReminderProps {
  runtimeWork: WorkbenchContextValue['state']['runtimeWork']
  lifecycleStore: RuntimeTaskLifecycleStore
  services: WorkbenchPaneContextValue['services']
  publish: (reminders: RuntimeTaskReminderState) => void
  children: ReactNode
}

function WorkbenchReminderProvider(props: WorkbenchReminderProps) {
  const lifecycleSnapshot = useDeferredValue(useRuntimeTaskLifecycleStoreSnapshot())
  return <WorkbenchReminderProjection {...props} lifecycleSnapshot={lifecycleSnapshot} />
}

// The urgent pass of a deferred lifecycle update still has the old snapshot.
// Keep the reminder hooks and context tree out of that pass.
const WorkbenchReminderProjection = memo(function WorkbenchReminderProjection({
  runtimeWork,
  lifecycleStore,
  lifecycleSnapshot,
  services,
  publish,
  children,
}: WorkbenchReminderProps & { lifecycleSnapshot: RuntimeTaskLifecycleStoreSnapshot }) {
  const runtimeTaskReminders = useRuntimeTaskReminders({
    runtimeWork,
    lifecycleStore,
    lifecycleSnapshot,
    standInApi: services.standInApi,
    runtimeApi: services.runtimeWorkApi,
    publish,
  })
  const { unreadTaskKeys, unreadMessageCounts, markRuntimeTaskRead, unreadKeySource } =
    runtimeTaskReminders
  const sidebarReminders = useMemo(
    () => ({ unreadTaskKeys, unreadMessageCounts, markRuntimeTaskRead, unreadKeySource }),
    [unreadTaskKeys, unreadMessageCounts, markRuntimeTaskRead, unreadKeySource]
  )
  return (
    <RuntimeTaskRemindersContext.Provider value={runtimeTaskReminders}>
      <WorkbenchSidebarRemindersContext.Provider value={sidebarReminders}>
        {children}
      </WorkbenchSidebarRemindersContext.Provider>
    </RuntimeTaskRemindersContext.Provider>
  )
})

export function WorkbenchContextProviders({
  value,
  paneValue,
  sharedLifecycleStore,
  lifecycleStore,
  refreshDevicesAfterRestart,
  retainOwner,
  publishTaskReminders,
  children,
}: {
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
  const { forceStartRuntimeTask, reorderQueuedRuntimeTask, setWorkbenchError } = value
  const queueActions = useMemo(
    () => ({ forceStartRuntimeTask, reorderQueuedRuntimeTask, setWorkbenchError }),
    [forceStartRuntimeTask, reorderQueuedRuntimeTask, setWorkbenchError]
  )
  const [forkRecoveries] = useState(createRuntimeTaskForkRecoveryStore)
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
                      <WorkbenchReminderProvider
                        runtimeWork={value.state.runtimeWork}
                        lifecycleStore={lifecycleStore}
                        services={paneValue.services}
                        publish={publishTaskReminders}
                      >
                        <AttachmentPreviewProvider>
                          <RuntimeTaskForkRecoveryContext.Provider value={forkRecoveries}>
                            <QuestionDiscussionScope>{children}</QuestionDiscussionScope>
                          </RuntimeTaskForkRecoveryContext.Provider>
                        </AttachmentPreviewProvider>
                      </WorkbenchReminderProvider>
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
}
