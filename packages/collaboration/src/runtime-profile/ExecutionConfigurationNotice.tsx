import { useState } from 'react'
import { Settings } from 'lucide-react'
import { Button as ControlButton } from '../markdown/Button'
import type { CollaborationIssue } from '../types'
import { useExecutionRuntimeConfiguration } from './context'

export function ExecutionConfigurationNotice({
  issue,
  translate: t,
  compact = false,
}: {
  issue: Pick<
    CollaborationIssue,
    'id' | 'execution_id' | 'execution_state' | 'assignee_agent_id' | 'assignee_agent_name'
  >
  translate: (key: string, fallback?: string) => string
  compact?: boolean
}) {
  const configure = useExecutionRuntimeConfiguration()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [configuredId, setConfiguredId] = useState<number | null>(null)
  if (issue.execution_state !== 'waiting_runtime') return null
  if (configuredId === issue.execution_id)
    return <p role="status">{t('runtimeSettings.executionSaved')}</p>

  async function open() {
    if (!configure || busy) return
    setBusy(true)
    setError('')
    try {
      await configure(issue, execution => setConfiguredId(execution.id))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('runtimeSettings.loadFailed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      role="alert"
      className={
        compact ? 'desktop-issue-work-action' : 'my-3 rounded-lg border border-border p-3 text-sm'
      }
      data-testid={`execution-configuration-notice-${issue.id}`}
    >
      {compact ? (
        <>
          <span>
            <Settings size={15} aria-hidden="true" />
            {t('runtimeSettings.executionNotConfigured', '执行环境未配置')}
          </span>
          <p className="desktop-issue-work-task-name">{t('runtimeSettings.executionBlocked')}</p>
        </>
      ) : (
        <p>
          {issue.assignee_agent_name ? `${issue.assignee_agent_name}：` : ''}
          {t('runtimeSettings.executionBlocked')}
        </p>
      )}
      {configure && issue.execution_id ? (
        <ControlButton
          variant="unstyled"
          type="button"
          className={
            compact
              ? 'desktop-issue-open-conversation'
              : 'collaboration-primary-button mt-2 min-h-11'
          }
          data-testid={`execution-configure-${issue.id}`}
          disabled={busy}
          onClick={() => void open()}
        >
          {busy ? t('common.loading') : t('runtimeSettings.executionConfigure')}
        </ControlButton>
      ) : (
        <p className={compact ? 'w-full text-xs text-text-secondary' : undefined}>
          {t('runtimeSettings.ownerRequired')}
        </p>
      )}
      {error ? (
        <p role="alert" className="mt-2">
          {error}
        </p>
      ) : null}
    </div>
  )
}
