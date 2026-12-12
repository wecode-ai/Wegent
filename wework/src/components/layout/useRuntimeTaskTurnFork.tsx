import { useCallback, useState, useSyncExternalStore } from 'react'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { TransientNotice } from '@/components/common/TransientNotice'
import {
  isLocalPendingForkCloseToken,
  isLocalPendingForkRepairToken,
} from '@/features/workbench/runtimeTaskForkOperation'
import { useRuntimeTaskForkRecoveryStore } from '@/features/workbench/runtimeTaskForkRecoveryStore'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { RuntimeTaskForkRecoveryError } from '@/features/workbench/useWorkbenchRuntimeTasks'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import { useTranslation } from '@/hooks/useTranslation'
import type { RuntimeTaskForkRequest } from '@/types/api'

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
  const [closedScope, setClosedScope] = useState<string | null>(null)
  const clearClosedNotice = useCallback(() => setClosedScope(null), [])
  const recoveries = useRuntimeTaskForkRecoveryStore()
  const subscribe = useCallback(
    (listener: () => void) => recoveries.subscribe(scopeKey, listener),
    [recoveries, scopeKey]
  )
  const read = useCallback(() => recoveries.read(scopeKey), [recoveries, scopeKey])
  const recovery = useSyncExternalStore(subscribe, read, read)
  const reportFailure = useStableEvent((attemptScope: string, error: unknown) => {
    if (attemptScope === scopeKey) onError(error)
  })
  const reportClosed = useStableEvent((attemptScope: string) => {
    if (attemptScope === scopeKey) setClosedScope(attemptScope)
  })

  const forkTurn = async (request: RuntimeTaskForkRequest, replyPreview?: string) => {
    const { target, ...options } = request
    clearClosedNotice()
    try {
      const outcome = await forkCurrentRuntimeTask(target, options)
      if (outcome === 'closed') reportClosed(scopeKey)
    } catch (error) {
      if (error instanceof RuntimeTaskForkRecoveryError) {
        recoveries.report(scopeKey, request, error.request, replyPreview)
      } else {
        reportFailure(scopeKey, error)
      }
    } finally {
      if (request.forkRecoveryToken) recoveries.settle(scopeKey, request)
    }
  }

  const abandon = recovery?.request.forkRecoveryAbandon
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
          {abandon && (
            <span className="mt-2 block">
              {t(
                isLocalPendingForkCloseToken(recovery.request.forkRecoveryToken)
                  ? 'workbench.task_fork_recovery_legacy'
                  : 'workbench.task_fork_recovery_unavailable'
              )}
            </span>
          )}
        </>
      }
      cancelLabel={t('workbench.cancel')}
      confirmLabel={t(
        abandon ? 'workbench.task_fork_recovery_abandon' : 'workbench.task_fork_recovery_confirm'
      )}
      dialogTestId="fork-recovery-dialog"
      cancelTestId="fork-recovery-cancel"
      confirmTestId="fork-recovery-confirm"
      focusCancel
      pending={recovery.pending}
      onClose={() => recoveries.cancel(scopeKey, recovery)}
      onConfirm={() => {
        if (recoveries.confirm(scopeKey, recovery)) {
          void forkTurn(recovery.request, recovery.replyPreview)
        }
      }}
    />
  )

  const forkRecoveryNotice = (
    <TransientNotice
      message={closedScope === scopeKey ? t('workbench.task_fork_recovery_closed') : null}
      tone="success"
      visible={enabled}
      onClear={clearClosedNotice}
    />
  )

  return { forkTurn, forkRecoveryDialog, forkRecoveryNotice }
}
