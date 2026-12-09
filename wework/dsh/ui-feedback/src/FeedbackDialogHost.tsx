import { createFeedbackApi } from './feedbackApi'
import { TaskFeedbackDialog } from './TaskFeedbackDialog'
import { useCallback, useRef, useSyncExternalStore } from 'react'
import {
  captureActivePaneDiagnostics,
  type ActivePaneDiagnostics,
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
  const title = t('workbench.feedback_button')
  const active = useRef<ActivePaneDiagnostics | null>(null)
  const changed = useRef<(() => void) | null>(null)
  const subscribe = useCallback(
    (notify: () => void) => {
      changed.current = notify
      const dispose = registerDshCommand(context, { id: 'feedback.open', title }, () => {
        if (active.current) return
        active.current = captureActivePaneDiagnostics()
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
      hasActiveTask={request.hasActiveTask}
      getTaskContext={request.getTaskContext}
      feedbackApi={createFeedbackApi()}
      conversationReference={request.conversationReference}
      onClose={() => {
        active.current = null
        changed.current?.()
      }}
    />
  )
}
