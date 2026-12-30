import { useMemo, useRef, useState } from 'react'
import { useWindowEvent } from '../dom-events'
import { Button } from '../markdown/Button'
import { WorkbenchBridge, type WorkbenchLocation } from './bridge'
import type { Manifest } from './client'
import type { Labels } from './messages'
import { previewRuntime } from './preview'

interface PreviewProps {
  labels: Labels
  manifest: Manifest
  prepare(signal?: AbortSignal): Promise<unknown>
}

function Sandbox({ labels, manifest, prepare }: PreviewProps) {
  const [status, setStatus] = useState<'loading' | 'active' | 'failed'>(
    'loading',
  )
  const [location, setLocation] = useState<WorkbenchLocation>({})
  const [bridge] = useState(() => {
    const { installation, client } = previewRuntime(
      manifest,
      prepare,
      labels.sample,
    )
    return new WorkbenchBridge(client, installation, setStatus)
  })
  const frame = useRef<HTMLIFrameElement | null>(null)
  useWindowEvent('message', (event) =>
    bridge.connect(event, frame.current?.contentWindow ?? null),
  )
  const attach = useMemo(
    () => (node: HTMLIFrameElement | null) => {
      frame.current = node
      return bridge.attach(node)
    },
    [bridge],
  )
  if (status === 'failed') {
    const { reason, status: code } = bridge.failure
    return (
      <p role="alert">
        {labels[reason]}
        {code && ' (HTTP ' + code + ')'}
      </p>
    )
  }
  return (
    <div
      ref={(node) => {
        if (node)
          bridge.sync({
            theme: document.documentElement.classList.contains('dark')
              ? 'dark'
              : 'light',
            locale: document.documentElement.lang || navigator.language,
            location,
            onNavigate: setLocation,
            setDirty: () => {},
            onHostAction: async () => {
              throw new Error('PREVIEW_ONLY')
            },
          })
      }}
    >
      {status === 'loading' && <span role="status">{labels.loading}</span>}
      <iframe
        ref={attach}
        data-testid="workbench-preview-frame"
        data-status={status}
        title={labels.sample}
        className="h-[55vh] w-full border-0"
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        onLoad={() => bridge.loadedDocument()}
      />
    </div>
  )
}

export function WorkbenchPreview(props: PreviewProps) {
  const [open, setOpen] = useState(false)
  return (
    <div className="grid w-full min-w-0 gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-expanded={open}
          data-testid="workbench-preview"
          onClick={() => setOpen(!open)}
        >
          {open ? props.labels.closePreview : props.labels.preview}
        </Button>
        <span className="text-text-secondary">{props.labels.previewHint}</span>
      </div>
      {open && <Sandbox {...props} />}
    </div>
  )
}
