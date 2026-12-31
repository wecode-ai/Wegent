import { useCallback, useContext, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Globe2, Minimize2, Minus, Plus } from 'lucide-react'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import {
  OpenPaneBrowserContext,
  useWorkbenchPaneVisible,
} from '@/components/layout/workbenchPanePresentation'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import {
  BROWSER_ZOOM_DEFAULT_PERCENT,
  canZoomIn,
  canZoomOut,
  stepZoomPercent,
  zoomPercentToScaleFactor,
} from '@/lib/browser-zoom'
import { cn } from '@/lib/utils'

export function VisualizationBrowserButton({
  sourceUrl,
  onClose,
}: {
  sourceUrl: string
  onClose?: () => void
}) {
  const { t } = useTranslation('chat')
  const openBrowser = useContext(OpenPaneBrowserContext)
  if (!openBrowser) return null
  return (
    <IconButton
      density="compact"
      aria-label={t('visualization.open_browser')}
      data-testid="codex-inline-visualization-open-browser"
      onClick={() => {
        onClose?.()
        openBrowser(sourceUrl)
      }}
    >
      <Globe2 aria-hidden="true" />
    </IconButton>
  )
}

interface VisualizationDialogProps {
  frameRef: RefObject<HTMLIFrameElement | null>
  title: string
  sourceUrl: string
  onClose: () => void
}

export function VisualizationDialog({
  frameRef,
  title,
  sourceUrl,
  onClose,
}: VisualizationDialogProps) {
  const { t } = useTranslation('chat')
  const visible = useWorkbenchPaneVisible()
  const [zoom, setZoom] = useState(BROWSER_ZOOM_DEFAULT_PERCENT)
  const scale = zoomPercentToScaleFactor(zoom)
  const viewport = `${100 / scale}%`
  const mountFrame = useCallback(
    (slot: HTMLDivElement | null) => {
      const frame = frameRef.current
      const inline = frame?.parentElement
      if (!slot || !inline || !frame) return
      // A state-preserving move keeps the sandbox, form values and running scripts alive.
      slot.moveBefore(frame, null)
      return () => {
        if (inline.isConnected && frame.isConnected) inline.moveBefore(frame, null)
      }
    },
    [frameRef]
  )

  return createPortal(
    <div
      className={cn(
        'fixed inset-0 z-modal bg-black/15 p-4 pt-12 max-md:px-0 max-md:pb-0',
        visible ? 'flex' : 'hidden'
      )}
    >
      <DialogSurface
        suspended={!visible}
        onClose={onClose}
        onOutsidePress={onClose}
        initialFocus='[data-testid="codex-inline-visualization-close"]'
        render={
          <div
            aria-label={title}
            data-testid="codex-inline-visualization-dialog"
            className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-[20px] border border-border bg-background text-text-primary shadow-lg max-md:rounded-none"
          />
        }
      >
        <div className="flex shrink-0 items-center gap-1 px-3 py-1.5">
          <Tooltip label={title} onlyWhenTruncated>
            <span className="min-w-0 flex-1 truncate text-base font-medium">{title}</span>
          </Tooltip>
          <IconButton
            density="compact"
            aria-label={t('visualization.zoom_out')}
            data-testid="codex-inline-visualization-zoom-out"
            disabled={!canZoomOut(zoom)}
            onClick={() => setZoom(value => stepZoomPercent(value, -1))}
          >
            <Minus aria-hidden="true" />
          </IconButton>
          <Button
            variant="ghost"
            size="sm"
            className="min-w-14 px-1 tabular-nums md:min-h-7"
            aria-label={t('visualization.reset_zoom', { zoom })}
            showTooltip
            data-testid="codex-inline-visualization-zoom-reset"
            onClick={() => setZoom(BROWSER_ZOOM_DEFAULT_PERCENT)}
          >
            {zoom}%
          </Button>
          <IconButton
            density="compact"
            aria-label={t('visualization.zoom_in')}
            data-testid="codex-inline-visualization-zoom-in"
            disabled={!canZoomIn(zoom)}
            onClick={() => setZoom(value => stepZoomPercent(value, 1))}
          >
            <Plus aria-hidden="true" />
          </IconButton>
          <VisualizationBrowserButton sourceUrl={sourceUrl} onClose={onClose} />
          <IconButton
            density="compact"
            aria-label={t('visualization.close')}
            data-testid="codex-inline-visualization-close"
            onClick={onClose}
          >
            <Minimize2 aria-hidden="true" />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          <div
            ref={mountFrame}
            className="origin-top-left"
            style={{ width: viewport, height: viewport, transform: `scale(${scale})` }}
          />
        </div>
      </DialogSurface>
    </div>,
    document.body
  )
}
