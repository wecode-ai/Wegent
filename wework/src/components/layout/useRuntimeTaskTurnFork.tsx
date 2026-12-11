import { useState } from 'react'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { isLocalPendingForkRepairToken } from '@/features/workbench/runtimeTaskForkOperation'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { RuntimeTaskForkRecoveryError } from '@/features/workbench/useWorkbenchRuntimeTasks'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import { useTranslation } from '@/hooks/useTranslation'
import type { RuntimeTaskForkRequest } from '@/types/api'

interface ForkRecovery {
  scopeKey: string
  request: RuntimeTaskForkRecoveryError['request']
  replyPreview?: string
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
  const [recoveries, setRecoveries] = useState<ForkRecovery[]>([])
  const recovery = recoveries[0]?.scopeKey === scopeKey ? recoveries[0] : null
  const reportFailure = useStableEvent(
    (
      attemptScope: string,
      request: RuntimeTaskForkRequest,
      replyPreview: string | undefined,
      error: unknown
    ) => {
      if (attemptScope !== scopeKey) return
      if (!(error instanceof RuntimeTaskForkRecoveryError)) {
        onError(error)
        return
      }
      setRecoveries(current => {
        const scoped = current.filter(item => item.scopeKey === attemptScope)
        const next: ForkRecovery = {
          scopeKey,
          request: error.request,
          replyPreview,
          pending: false,
        }
        // Only a retry of the displayed request may replace its recovery token.
        if (scoped.some(item => item.request === request)) {
          return scoped.map(item => (item.request === request ? next : item))
        }
        if (scoped.some(item => item.request.lastTurnId === next.request.lastTurnId)) return scoped
        return [...scoped, next]
      })
    }
  )

  const forkTurn = async (request: RuntimeTaskForkRequest, replyPreview?: string) => {
    const { target, ...options } = request
    try {
      await forkCurrentRuntimeTask(target, options)
    } catch (error) {
      reportFailure(scopeKey, request, replyPreview, error)
    } finally {
      if (request.forkRecoveryToken) {
        setRecoveries(current => current.filter(item => item.request !== request))
      }
    }
  }

  const forkRecoveryDialog = enabled && recovery && (
    <ConfirmDialog
      open
      title={t('workbench.task_fork_recovery_title')}
      description={
        <>
          <span className="mb-2 block">
            {t('workbench.task_fork_recovery_reply', {
              reply: recovery.replyPreview || recovery.request.lastTurnId,
            })}
          </span>
          {t(
            isLocalPendingForkRepairToken(recovery.request.forkRecoveryToken)
              ? 'workbench.task_fork_repair_description'
              : 'workbench.task_fork_recovery_description'
          )}
        </>
      }
      cancelLabel={t('workbench.cancel')}
      confirmLabel={t('workbench.task_fork_recovery_confirm')}
      dialogTestId="fork-recovery-dialog"
      cancelTestId="fork-recovery-cancel"
      confirmTestId="fork-recovery-confirm"
      focusCancel
      pending={recovery.pending}
      onClose={() => setRecoveries(current => current.filter(item => item !== recovery))}
      onConfirm={() => {
        if (recovery.pending) return
        setRecoveries(current =>
          current.map(item => (item === recovery ? { ...item, pending: true } : item))
        )
        void forkTurn(recovery.request, recovery.replyPreview)
      }}
    />
  )

  return { forkTurn, forkRecoveryDialog }
}
