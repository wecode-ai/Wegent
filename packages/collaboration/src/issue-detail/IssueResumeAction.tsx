// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState } from 'react'
import {
  isRunnerSelectionCancelled,
  runnerEnvironmentError,
} from '../execution-environment/runnerEnvironmentError'
import type { CollaborationTranslate } from '../i18n'
import { Button } from '../markdown/Button'
import type { IssueCoordination } from '../types'
import { taskExecutionStatusLabel } from './taskBindingPresentation'

export function IssueResumeAction({
  round,
  onResume,
  t,
}: {
  round: IssueCoordination
  onResume(dispatchId: string): Promise<void>
  t: CollaborationTranslate
}) {
  const [confirming, setConfirming] = useState(false)
  const stages = useMemo(
    () => confirming && new Map(round.stages.map(stage => [stage.id, stage.name])),
    [confirming, round.stages]
  )
  const members = useMemo(
    () =>
      confirming && new Map(round.members.map(member => [member.kind + member.id, member.name])),
    [confirming, round.members]
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function resume() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onResume(round.dispatchId)
    } catch (cause) {
      const status = cause && typeof cause === 'object' && 'status' in cause && cause.status
      setError(
        runnerEnvironmentError(cause, t) ??
          (isRunnerSelectionCancelled(cause)
            ? t('workbench.runner_selection_cancelled', '已取消执行配置选择')
            : status === 403
              ? t('todo.resume_forbidden')
              : status === 409
                ? t('todo.resume_changed')
                : status === 423
                  ? t('todo.resume_stopping')
                  : t('todo.resume_failed'))
      )
      setBusy(false)
    }
  }

  if (!stages || !members) {
    return (
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="issue-resume"
        onClick={() => setConfirming(true)}
      >
        {t('todo.resume_group')}
      </Button>
    )
  }

  return (
    <section className="space-y-2 rounded-md border border-border p-3 text-sm">
      <h3 className="font-semibold">{t('todo.resume_last_round')}</h3>
      <ul>
        {round.assignments?.map(row => (
          <li key={row.assignmentId}>
            {[
              row.workflowStageId && stages.get(row.workflowStageId),
              members.get(row.assigneeType + row.assigneeId) || row.assigneeId,
              taskExecutionStatusLabel(row.status, t),
            ]
              .filter(Boolean)
              .join(' · ')}
          </li>
        ))}
      </ul>
      <p>{t('todo.resume_warning')}</p>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="issue-resume-cancel"
          disabled={busy}
          onClick={() => {
            setConfirming(false)
            setError('')
          }}
        >
          {t('common.cancel', '取消')}
        </Button>
        <Button
          type="button"
          size="sm"
          data-testid="issue-resume-confirm"
          disabled={busy}
          onClick={() => void resume()}
        >
          {t('todo.resume_confirm')}
        </Button>
      </div>
    </section>
  )
}
