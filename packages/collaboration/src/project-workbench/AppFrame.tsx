import { useWorkbenchLeave } from './leave'
import { useMemo, useRef, useState } from 'react'
import { useDocumentEvent, useWindowEvent } from '../dom-events'
import { Button } from '../markdown/Button'
import { WorkbenchBridge } from './bridge'
import { messages } from './messages'
import { useConnectorApproval } from './ConnectorApproval'
import type { Installation } from './client'
import type { ProjectWorkbenchHostProps } from './ProjectWorkbenchHost'

export function AppFrame(
  props: Omit<
    ProjectWorkbenchHostProps,
    'children' | 'onManage' | 'onNativeView' | 'nativeViews' | 'currentView'
  > & {
    frameTestId?: string
    installation: Installation
    issueId?: string
    retry(): void
  },
) {
  const { client, locale, installation } = props
  const labels = messages(locale)
  const approval = useConnectorApproval(installation.name, locale)
  const [status, setStatus] = useState<'loading' | 'active' | 'failed'>('loading')
  const [bridge] = useState(() => new WorkbenchBridge(client, installation, setStatus))
  const leave = useWorkbenchLeave(
    client.projectId,
    locale,
    status === 'active' && props.active !== false,
    status === 'failed',
    props.issueId,
  )
  const frame = useRef<HTMLIFrameElement | null>(null)
  useWindowEvent('message', event => bridge.connect(event, frame.current?.contentWindow ?? null))
  useDocumentEvent('visibilitychange', () => bridge.updateVisibility())
  const attach = useMemo(
    () => (node: HTMLIFrameElement | null) => {
      frame.current = node
      return bridge.attach(node)
    },
    [bridge],
  )
  if (status === 'failed')
    return (
      <div className="m-auto flex flex-col items-center gap-3 p-6 text-sm">
        <span role="alert">
          {labels[bridge.failure.reason]}
          {bridge.failure.status && ' (HTTP ' + bridge.failure.status + ')'}
        </span>
        <Button data-testid="workbench-retry" variant="outline" onClick={props.retry}>
          {labels.retry}
        </Button>
      </div>
    )
  return (
    <div
      className="relative flex min-h-0 min-w-0 flex-1"
      ref={node => {
        if (node)
          bridge.sync({ ...props, setDirty: leave.setDirty, confirmConnector: approval.confirm })
      }}
    >
      {status === 'loading' && (
        <span
          role="status"
          className="absolute inset-0 grid place-items-center bg-background text-sm text-text-secondary"
        >
          {labels.loading}
        </span>
      )}
      {leave.dialogs}
      {approval.dialog}
      <iframe
        ref={attach}
        title={installation.name}
        data-status={status}
        data-testid={props.frameTestId ?? 'project-workbench-frame'}
        className="min-h-0 w-full flex-1 border-0"
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        onLoad={() => bridge.loadedDocument()}
      />
    </div>
  )
}
