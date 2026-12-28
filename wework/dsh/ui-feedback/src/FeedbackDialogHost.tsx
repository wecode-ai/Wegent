import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { feedbackApi } from './feedbackApi'
import { TaskFeedbackDialog } from './TaskFeedbackDialog'
import { useCallback, useRef, useSyncExternalStore } from 'react'
import {
  captureActivePaneDiagnostics,
  captureFeedbackRemoteRuntimeProvider,
  type ActivePaneDiagnostics,
  type FeedbackRemoteDevice,
  type FeedbackRemoteRuntimeProvider,
} from '@/components/layout/activePaneDiagnostics'
import { useDshClientContext } from '@/features/dsh-runtime/DshClientContext'
import { registerDshCommand } from '@/features/dsh-runtime/dshExtensions'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { reportApplicationMenuCapabilities } from '@/desktop/applicationMenu'
import { useTranslation } from '@/hooks/useTranslation'

function reportFeedbackAvailable(available: boolean) {
  if (isElectronRuntime()) {
    void reportApplicationMenuCapabilities({ feedback: available }).catch(error =>
      console.error('[feedback] Failed to update the native menu:', error)
    )
  }
}

const noSnapshot = () => null

export default function FeedbackDialogHost() {
  const context = useDshClientContext()
  const { t } = useTranslation('common')
  useWindowEvent('online', () => {
    if (isElectronRuntime()) {
      void feedbackApi
        .destination()
        .catch(() => console.warn('[feedback] Availability check failed'))
    }
  })
  const title = t('workbench.feedback_button')
  const active = useRef<{
    pane: ActivePaneDiagnostics
    remoteDevices: FeedbackRemoteDevice[]
    tailRemoteDeviceLogs?: FeedbackRemoteRuntimeProvider['tailDeviceLogs']
  } | null>(null)
  const changed = useRef<(() => void) | null>(null)
  const subscribe = useCallback(
    (notify: () => void) => {
      changed.current = notify
      const dispose = registerDshCommand(context, { id: 'feedback.open', title }, () => {
        if (active.current) return
        const pane = captureActivePaneDiagnostics()
        const remoteProvider = captureFeedbackRemoteRuntimeProvider()
        const remoteDevices = (remoteProvider?.getDevices() ?? []).filter(
          device =>
            !device.isLocal && (device.deviceType === 'cloud' || device.deviceType === 'remote')
        )
        active.current = {
          pane,
          remoteDevices,
          tailRemoteDeviceLogs: remoteProvider?.tailDeviceLogs,
        }
        notify()
      })
      reportFeedbackAvailable(Boolean(context))
      return () => {
        changed.current = null
        dispose()
        reportFeedbackAvailable(false)
      }
    },
    [context, title]
  )
  const request = useSyncExternalStore(subscribe, () => active.current, noSnapshot)
  if (!request) return null

  return (
    <TaskFeedbackDialog
      open
      hasActiveTask={request.pane.hasActiveTask}
      activeDeviceId={request.pane.deviceId ?? null}
      remoteDevices={request.remoteDevices}
      tailRemoteDeviceLogs={request.tailRemoteDeviceLogs}
      getTaskContext={request.pane.getTaskContext}
      conversationReference={request.pane.conversationReference}
      onClose={() => {
        active.current = null
        changed.current?.()
      }}
    />
  )
}
