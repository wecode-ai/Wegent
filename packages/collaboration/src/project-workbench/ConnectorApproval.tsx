import { useCallback, useRef, useState } from 'react'
import { ConfirmationDialog } from '../controls/ConfirmationDialog'
import type { ConfirmConnector, ConnectorReview } from './connector'
import { messages } from './messages'

type Pending = { review: ConnectorReview; settle: (approved: boolean) => void }

export function useConnectorApproval(appName: string, locale: string) {
  const labels = messages(locale)
  const active = useRef<Pending | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)
  const confirm = useCallback<ConfirmConnector>((review, signal) => {
    if (signal.aborted || active.current) return Promise.resolve(false)
    return new Promise(resolve => {
      const abort = () => settle(false)
      const expiresAt = Date.now() + 90_000
      const timeout = setTimeout(abort, 90_000)
      function settle(approved: boolean) {
        if (active.current?.settle !== settle) return
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
        active.current = null
        setPending(null)
        resolve(approved && Date.now() < expiresAt && !signal.aborted)
      }
      signal.addEventListener('abort', abort, { once: true })
      active.current = { review, settle }
      setPending(active.current)
    })
  }, [])
  const dialog = pending && (
    <ConfirmationDialog
      title={labels.reviewExternal}
      subject={<bdi>{appName}</bdi>}
      description={
        <>
          {labels.externalWarning}
          <code
            className="mt-2 block max-h-[42vh] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs text-text-primary"
            dir="ltr"
          >
            {JSON.stringify(pending.review, null, 2).replace(
              /[\u202a-\u202e\u2066-\u2069]/gi,
              c => '\\u' + c.charCodeAt(0).toString(16),
            )}
          </code>
        </>
      }
      labels={{
        confirm: labels.approveExternal,
        cancel: labels.cancel,
        pending: labels.loading,
        failed: labels.failed,
      }}
      testIdPrefix="workbench-connector-approval"
      onConfirm={async () => pending.settle(true)}
      onClose={() => pending.settle(false)}
    />
  )
  return { confirm, dialog }
}
