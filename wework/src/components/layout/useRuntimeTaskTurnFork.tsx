import { useState } from 'react'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { RuntimeTaskForkRecoveryError } from '@/features/workbench/useWorkbenchRuntimeTasks'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import { useTranslation } from '@/hooks/useTranslation'
import type { RuntimeTaskForkRequest } from '@/types/api'

interface ForkRecovery {
  scopeKey: string
  request: RuntimeTaskForkRecoveryError['request']
  pending: boolean
}

export function useRuntimeTaskTurnFork({
  scopeKey,
  enabled,
  forkCurrentRuntimeTask,
  onError,
}: {
  scopeKey: string
  enabled: boolean
  forkCurrentRuntimeTask: WorkbenchContextValue['forkCurrentRuntimeTask']
  onError: (error: unknown) => void
}) {
  const { t } = useTranslation('common')
  const [recovery, setRecovery] = useState<ForkRecovery | null>(null)
  const reportFailure = useStableEvent((attemptScope: string, error: unknown) => {
    if (attemptScope !== scopeKey) return
    if (error instanceof RuntimeTaskForkRecoveryError) {
      setRecovery({ scopeKey, request: error.request, pending: false })
    } else {
      onError(error)
    }
  })

  const forkTurn = async (request: RuntimeTaskForkRequest) => {
    const { target, ...options } = request
    try {
      await forkCurrentRuntimeTask(target, options)
    } catch (error) {
      reportFailure(scopeKey, error)
    } finally {
      if (request.forkRecoveryToken) {
        setRecovery(current => (current?.request === request ? null : current))
      }
    }
  }

  const forkRecoveryDialog = enabled && recovery?.scopeKey === scopeKey && (
    <ConfirmDialog
      open
      title={t('workbench.task_fork_recovery_title')}
      description={t('workbench.task_fork_recovery_description')}
      cancelLabel={t('workbench.cancel')}
      confirmLabel={t('workbench.task_fork_recovery_confirm')}
      dialogTestId="fork-recovery-dialog"
      cancelTestId="fork-recovery-cancel"
      confirmTestId="fork-recovery-confirm"
      focusCancel
      pending={recovery.pending}
      onClose={() => setRecovery(null)}
      onConfirm={() => {
        if (recovery.pending) return
        setRecovery({ ...recovery, pending: true })
        void forkTurn(recovery.request)
      }}
    />
  )

  return { forkTurn, forkRecoveryDialog }
}
