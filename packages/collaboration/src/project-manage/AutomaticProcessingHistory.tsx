// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { History, RefreshCw, X } from 'lucide-react'
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { DialogSurface } from '../controls/DialogSurface'
import { IconButton } from '../controls/IconButton'
import type { CollaborationTranslate } from '../i18n'
import { executionDisplayStatus } from '../issue-detail/executionStatus'
import { formatIssueFullTimestamp } from '../issue-detail/issueTimestamp'
import { taskExecutionStatusLabel } from '../issue-detail/taskBindingPresentation'
import { Button } from '../markdown/Button'
import type {
  SharedWorkspaceAutomationsApi,
  WorkspaceAutomationRule,
  WorkspaceAutomationRun,
} from '../ports/SharedWorkspaceApi'

interface HistoryProps {
  api: SharedWorkspaceAutomationsApi
  projectId: string
  local: boolean
  rule: WorkspaceAutomationRule
  targetName: string
  translate: CollaborationTranslate
}

// Match the cloud history window and keep the number of mounted rows bounded.
const RECENT_RUN_LIMIT = 100

export function AutomaticProcessingHistory(props: HistoryProps) {
  const { api, rule, translate } = props
  const [session, setSession] = useState<SharedWorkspaceAutomationsApi>()
  if (session && session !== api) setSession(undefined)
  return (
    <>
      <IconButton
        type="button"
        aria-label={translate('todo.automatic_processing_runs', '最近运行记录')}
        aria-haspopup="dialog"
        showTooltip
        data-testid={`automatic-processing-history-${rule.id}`}
        onClick={() => setSession(api)}
      >
        <History aria-hidden="true" />
      </IconButton>
      {session === api && <HistoryDialog {...props} onClose={() => setSession(undefined)} />}
    </>
  )
}

function HistoryDialog({
  api,
  projectId,
  local,
  rule,
  targetName,
  translate,
  onClose,
}: HistoryProps & { onClose(): void }) {
  const ruleId = rule.id
  const resource = useMemo(
    () =>
      createAsyncResource('automatic-processing-runs', async () => {
        const runs = await api.listRuns(projectId, ruleId)
        return runs
          .slice(0, RECENT_RUN_LIMIT)
          .filter(run => run.projectId === projectId && run.automationId === ruleId)
      }),
    [api, projectId, ruleId]
  )
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot
  )
  const loading = snapshot.status === 'idle' || snapshot.status === 'loading'
  const lock = useRef(false)
  const [pending, setPending] = useState<string>()
  const [result, setResult] = useState<'submitted' | 'failed'>()

  async function retry(run: WorkspaceAutomationRun) {
    if (
      lock.current ||
      run.retryable !== true ||
      !resource.hasSubscribers() ||
      resource.getSnapshot().status !== 'ready'
    )
      return
    lock.current = true
    setPending(run.id)
    setResult(undefined)
    try {
      await api.retryRun(projectId, run.id)
      if (resource.hasSubscribers()) setResult('submitted')
    } catch {
      if (resource.hasSubscribers()) setResult('failed')
    } finally {
      // A rejected choice can mean that another manager has already assigned the issue.
      lock.current = false
      if (resource.hasSubscribers()) {
        setPending(undefined)
        void resource.reload()
      }
    }
  }

  return (
    <div className="collaboration-dialog-backdrop !bg-black/20">
      <DialogSurface
        onClose={pending ? undefined : onClose}
        render={
          <div
            tabIndex={-1}
            aria-labelledby="automatic-processing-history-title"
            data-testid="automatic-processing-history-dialog"
            className="collaboration-dialog flex max-h-[calc(100dvh-48px)] flex-col overflow-hidden !rounded-2xl !p-0 !shadow-lg"
          />
        }
      >
        <header className="flex shrink-0 items-center gap-1 border-b border-border px-5 py-3">
          <h2 className="heading-small !m-0 min-w-0 flex-1" id="automatic-processing-history-title">
            {translate('todo.automatic_processing_runs', '最近运行记录')}
            <span className="block break-words text-xs font-normal text-text-secondary">
              {rule.name}
              {targetName && ` · ${targetName}`}
            </span>
          </h2>
          <IconButton
            type="button"
            aria-label={translate('todo.automatic_processing_refresh_runs', '刷新运行记录')}
            data-testid="automatic-processing-history-refresh"
            showTooltip
            pending={loading}
            disabled={Boolean(pending)}
            onClick={() => {
              setResult(undefined)
              void resource.reload()
            }}
          >
            <RefreshCw aria-hidden="true" />
          </IconButton>
          <IconButton
            type="button"
            aria-label={translate('common.close', '关闭')}
            data-testid="automatic-processing-history-close"
            disabled={Boolean(pending)}
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </IconButton>
        </header>
        <div className="min-h-0 overflow-y-auto px-5 py-3 text-sm text-text-secondary">
          {result === 'submitted' && (
            <p role="status">
              {translate('todo.automatic_processing_retry_submitted', '已提交重试。')}
            </p>
          )}
          {result === 'failed' && (
            <p role="alert" className="text-destructive">
              {translate(
                'todo.automatic_processing_retry_failed',
                '重试失败，请查看最新运行状态。'
              )}
            </p>
          )}
          {loading && !snapshot.data ? (
            <p role="status">{translate('common.loading', '加载中…')}</p>
          ) : snapshot.status === 'error' ? (
            <p role="alert" className="text-destructive">
              {translate('todo.automatic_processing_runs_failed', '无法加载运行记录，请刷新重试。')}
            </p>
          ) : snapshot.data?.length ? (
            <ul className="divide-y divide-border">
              {snapshot.data.map(run => (
                <RunRow
                  key={run.id}
                  run={run}
                  local={local}
                  translate={translate}
                  pending={pending}
                  refreshing={loading}
                  retry={retry}
                />
              ))}
            </ul>
          ) : (
            <p>{translate('todo.automatic_processing_no_runs', '该规则暂无运行记录。')}</p>
          )}
        </div>
      </DialogSurface>
    </div>
  )
}

function historyStatus(run: WorkspaceAutomationRun, translate: CollaborationTranslate) {
  switch (run.executionState) {
    case 'reassigned':
      return translate('todo.automatic_processing_reassigned', '已被新分工替代')
    case 'reassigning':
      return translate('todo.automatic_processing_reassigning', '分工已更换，等待设备确认停止')
    case 'stopping':
      return translate('todo.automatic_processing_stopping', '等待设备确认停止')
    case 'unconfirmed':
      return translate('todo.automatic_processing_unconfirmed', '设备暂未确认执行状态')
    default:
      return taskExecutionStatusLabel(run.status, translate)
  }
}

function RunRow({
  run,
  local,
  translate,
  pending,
  refreshing,
  retry,
}: Pick<HistoryProps, 'local' | 'translate'> & {
  run: WorkspaceAutomationRun
  pending?: string
  refreshing: boolean
  retry(run: WorkspaceAutomationRun): Promise<void>
}) {
  // A local taskId identifies the runtime task, not the issue.
  const id = local ? run.issueId : run.taskId
  const issue =
    run.taskTitle?.trim() ||
    (typeof id === 'string' && id && translate('todo.issue_with_id', '事项 · {{id}}', { id }))
  const selection =
    run.error === 'automation_selection_required' ||
    run.error?.startsWith('automation_selection_required:')
  const status = executionDisplayStatus(run.status)
  return (
    <li className="flex flex-wrap items-center gap-2 py-3">
      <div className="min-w-0 flex-1 basis-52 space-y-1">
        {issue && <p className="break-words font-medium text-text-primary">{issue}</p>}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className={`collaboration-run-status ${status ?? 'unknown'}`}>
            {historyStatus(run, translate)}
          </span>
          {run.createdAt && <time>{formatIssueFullTimestamp(run.createdAt)}</time>}
        </div>
        {selection && (
          <p className="text-xs">
            {run.retryable === true
              ? translate(
                  'todo.automatic_processing_selection_required',
                  '此事项匹配了多条规则。请选择一条规则，或手动指派事项。'
                )
              : translate(
                  'todo.automatic_processing_selection_stale',
                  '事项或规则已变更，无法再选择此规则。'
                )}
          </p>
        )}
      </div>
      {run.retryable === true && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid={`automatic-processing-retry-${run.id}`}
          disabled={refreshing || Boolean(pending)}
          onClick={() => void retry(run)}
        >
          {pending === run.id
            ? translate('todo.automatic_processing_retrying', '正在重试…')
            : selection
              ? translate('todo.automatic_processing_choose_rule', '选择此规则并重试')
              : translate('common.retry', '重试')}
        </Button>
      )}
    </li>
  )
}
