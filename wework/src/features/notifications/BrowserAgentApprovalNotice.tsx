import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import {
  formatBrowserAgentActionLabel,
  formatBrowserAgentApprovalPage,
  formatBrowserAgentApprovalReason,
  formatBrowserAgentApprovalTarget,
} from '@/lib/browser-agent-approval'
import { navigateTo } from '@/lib/navigation'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { CircleAlert, Globe2, Settings, ShieldAlert, X } from 'lucide-react'
import { memo, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  browserAgentApprovalSource,
  type BrowserAgentApprovalNoticeItem,
} from './browserAgentApprovalSource'
import { Tooltip } from '@/components/ui/tooltip'

const BROWSER_SETTINGS_PATH = '/settings/browser'

export const BrowserAgentApprovalNotice = memo(function BrowserAgentApprovalNotice() {
  const { t } = useTranslation('common')
  const snapshot = useSyncExternalStore(
    browserAgentApprovalSource.subscribe,
    browserAgentApprovalSource.getSnapshot,
    browserAgentApprovalSource.getSnapshot
  )
  const item = snapshot.activeNotice
  const title =
    item?.kind === 'pending'
      ? t('workbench.browser_agent_approval_required', {
          action: formatBrowserAgentActionLabel(t, item.approval.actionKind),
        })
      : item
        ? t('workbench.browser_agent_approval_expired_title')
        : ''
  const reason =
    item?.kind === 'pending'
      ? (formatBrowserAgentApprovalReason(t, item.approval, item.event.message) ?? '')
      : item
        ? t('workbench.browser_agent_approval_expired_hint')
        : ''
  return (
    <>
      <span className="sr-only" role="status">
        {item ? `${title}. ${reason}` : ''}
      </span>
      {item ? (
        <BrowserAgentApprovalNoticeCard key={item.id} item={item} title={title} reason={reason} />
      ) : null}
    </>
  )
})

function BrowserAgentApprovalNoticeCard({
  item,
  title,
  reason,
}: {
  item: BrowserAgentApprovalNoticeItem
  title: string
  reason: string
}) {
  const { t } = useTranslation('common')
  const [submitting, setSubmitting] = useState<'approve' | 'reject' | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const openBrowserSettings = () => {
    navigateTo(BROWSER_SETTINGS_PATH)
  }

  if (item.kind === 'expired') {
    return createPortal(
      <aside
        data-testid="browser-agent-approval-notice"
        data-notice-kind="expired"
        data-embedded-browser-occlusion
        aria-label={title}
        className="fixed right-4 top-24 z-popover w-96 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-background p-4 text-text-primary shadow-lg"
      >
        <div className="flex items-start gap-2.5">
          <CircleAlert
            className="mt-0.5 h-4 w-4 shrink-0 text-warning wework:text-amber-600"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-text-primary">{title}</p>
            <p className="mt-1 text-sm text-text-secondary">{reason}</p>
          </div>
          <ControlButton
            variant="unstyled"
            size="sm"
            type="button"
            data-testid="browser-agent-approval-dismiss-button"
            aria-label={t('workbench.browser_agent_approval_dismiss')}
            onClick={() => browserAgentApprovalSource.dismissExpired(item.label)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-muted"
          >
            <X className="h-4 w-4" />
          </ControlButton>
        </div>
        <div className="mt-3 flex items-center justify-end gap-2">
          <Button
            variant="secondary"
            size="sm"
            type="button"
            data-testid="browser-agent-approval-settings-button"
            className="gap-1"
            onClick={() => {
              browserAgentApprovalSource.dismissExpired(item.label)
              openBrowserSettings()
            }}
          >
            <Settings className="h-3.5 w-3.5" aria-hidden="true" />
            {t('workbench.browser_agent_approval_settings')}
          </Button>
        </div>
      </aside>,
      document.body
    )
  }

  const { approval } = item
  const page = formatBrowserAgentApprovalPage(approval)
  const targetName = formatBrowserAgentApprovalTarget(approval.target)

  const handleDecision = async (approved: boolean) => {
    if (submitting) return
    setSubmitting(approved ? 'approve' : 'reject')
    setErrorMessage(null)
    try {
      await browserAgentApprovalSource.resolveApproval(item.label, approval.approvalId, approved)
    } catch (error) {
      console.error('[Wework] Failed to resolve browser agent approval:', error)
      setErrorMessage(t('workbench.browser_control_failed'))
    } finally {
      setSubmitting(null)
    }
  }

  return createPortal(
    <aside
      data-testid="browser-agent-approval-notice"
      data-notice-kind="pending"
      data-approval-id={approval.approvalId}
      data-embedded-browser-occlusion
      aria-labelledby="browser-agent-approval-title"
      aria-describedby="browser-agent-approval-desc"
      className="fixed right-4 top-24 z-popover w-96 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-background p-4 text-text-primary shadow-lg"
    >
      <div className="flex items-start gap-2.5">
        <ShieldAlert
          className="mt-0.5 h-4 w-4 shrink-0 text-warning wework:text-amber-600"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <p id="browser-agent-approval-title" className="text-base font-medium text-text-primary">
            {title}
          </p>
          {page ? (
            <div className="mt-1 flex items-center gap-1.5 text-xs text-text-secondary">
              <Globe2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <Tooltip label={page.fullUrl ?? page.display ?? ''} onlyWhenTruncated="not-full">
                <span className="min-w-0 truncate">{page.display}</span>
              </Tooltip>
            </div>
          ) : null}
          <p
            id="browser-agent-approval-desc"
            className="mt-2 max-h-48 overflow-y-auto whitespace-pre-line break-words text-sm text-text-primary"
          >
            {reason}
          </p>
          {targetName && !reason?.includes(targetName) ? (
            <Tooltip label={targetName ?? ''} onlyWhenTruncated="not-full">
              <p className="mt-1 truncate text-xs text-text-secondary">
                {t('workbench.browser_agent_approval_target', { target: targetName })}
              </p>
            </Tooltip>
          ) : null}
          <p className="mt-2 text-xs text-text-secondary">
            {t('workbench.browser_agent_approval_protection_hint')}
          </p>
          {errorMessage ? <p className="mt-2 text-xs text-destructive">{errorMessage}</p> : null}
        </div>
      </div>
      <div className="mt-3.5 flex items-center justify-between gap-2">
        <Button
          variant="secondary"
          size="sm"
          type="button"
          data-testid="browser-agent-approval-settings-button"
          onClick={openBrowserSettings}
          className="gap-1 text-xs font-medium text-text-primary"
        >
          <Settings className="h-3.5 w-3.5" aria-hidden="true" />
          {t('workbench.browser_agent_approval_settings')}
        </Button>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            type="button"
            disabled={submitting !== null}
            data-testid="browser-agent-approval-reject-button"
            data-approval-id={approval.approvalId}
            onClick={() => void handleDecision(false)}
          >
            {t('workbench.browser_agent_approval_cancel')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            type="button"
            disabled={submitting !== null}
            data-testid="browser-agent-approval-approve-button"
            data-approval-id={approval.approvalId}
            onClick={() => void handleDecision(true)}
          >
            {t('workbench.browser_agent_approval_allow_once')}
          </Button>
        </div>
      </div>
    </aside>,
    document.body
  )
}
