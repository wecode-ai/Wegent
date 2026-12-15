import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Check, Loader2, X } from 'lucide-react'
import { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { createPortal } from 'react-dom'
import type { DrawingCanvasHandle } from './DrawingCanvas'

interface DrawingAttachmentDialogProps {
  disabled?: boolean
  onClose: () => void
  source?: { loadFile: (signal: AbortSignal) => Promise<File>; replaceFilename?: string }
  onAttach?: (file: File, signal: AbortSignal) => void | Promise<void>
}

export function DrawingAttachmentDialog({
  disabled = false,
  source,
  onClose,
  onAttach,
}: DrawingAttachmentDialogProps) {
  const { t } = useTranslation('common')
  const replaceFilename = source?.replaceFilename
  const [canvasResource] = useState(() =>
    createAsyncResource('drawing-canvas', async signal => {
      const { DrawingCanvas } = await import('./DrawingCanvas')
      if (!source) return { DrawingCanvas }
      const { loadFromBlob } = await import('@excalidraw/excalidraw')
      signal.throwIfAborted()
      const file = await source.loadFile(signal)
      signal.throwIfAborted()
      const scene = await loadFromBlob(file, null, null)
      return { DrawingCanvas, scene: { ...scene, scrollToContent: true } }
    })
  )
  const snapshot = useSyncExternalStore(
    canvasResource.subscribe,
    canvasResource.getSnapshot,
    canvasResource.getSnapshot
  )
  const canvasModule = snapshot.data ?? null
  const [operationError, setError] = useState<string | null>(null)
  const error =
    operationError ?? (snapshot.status === 'error' ? t('workbench.drawing.load_error') : null)
  const [hasContent, setHasContent] = useState(false)
  const [exporting, setExporting] = useState(false)
  const busyRef = useRef(false)
  const canvasRef = useRef<DrawingCanvasHandle>(null)
  const dialogLifetime = useRef<AbortController | null>(null)
  const currentAttach = useRef<DrawingAttachmentDialogProps['onAttach']>(undefined)
  const bindConfirm = useCallback(
    (element: HTMLButtonElement | null) => {
      currentAttach.current = element && !disabled ? onAttach : undefined
    },
    [disabled, onAttach]
  )
  const bindDialog = useCallback((element: HTMLDivElement | null) => {
    if (element) {
      dialogLifetime.current = new AbortController()
    } else {
      dialogLifetime.current?.abort()
      dialogLifetime.current = null
    }
  }, [])

  const attachDrawing = async () => {
    const signal = dialogLifetime.current?.signal
    if (!canvasRef.current || !signal || !onAttach || !hasContent || disabled || busyRef.current)
      return
    busyRef.current = true
    setExporting(true)
    setError(null)
    try {
      const file = await canvasRef.current.exportImage()
      const attach = currentAttach.current
      if (signal.aborted || !attach) return
      await attach(file, signal)
      if (!signal.aborted) onClose()
    } catch {
      setError(
        t(replaceFilename ? 'workbench.drawing.save_error' : 'workbench.drawing.export_error')
      )
    } finally {
      busyRef.current = false
      setExporting(false)
    }
  }

  return createPortal(
    <div
      ref={bindDialog}
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/20 p-4 max-md:p-0"
    >
      <DialogSurface
        onClose={() => {
          if (!busyRef.current) onClose()
        }}
        render={
          <div
            aria-labelledby="drawing-attachment-title"
            aria-busy={exporting}
            tabIndex={-1}
            data-testid="drawing-attachment-dialog"
            className="flex h-[min(800px,90dvh)] w-[min(1100px,92vw)] flex-col overflow-hidden rounded-[20px] border border-border bg-background text-text-primary shadow-lg max-md:h-dvh max-md:w-full max-md:rounded-none"
          />
        }
      >
        <div className="flex shrink-0 items-center justify-between px-4 py-2">
          <h2 id="drawing-attachment-title" className="text-base font-medium">
            {t(source ? 'workbench.drawing.edit' : 'workbench.drawing.title')}
          </h2>
          <Tooltip label={t('workbench.drawing.cancel')}>
            <Button
              variant="ghost"
              size="icon"
              data-testid="drawing-cancel-button"
              aria-label={t('workbench.drawing.cancel')}
              disabled={exporting}
              onClick={onClose}
              className="h-8 w-8 max-md:h-11 max-md:w-11"
            >
              <X aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
        <div
          className="relative min-h-0 flex-1"
          data-testid="drawing-canvas-container"
          inert={exporting}
        >
          {canvasModule ? (
            <canvasModule.DrawingCanvas
              ref={canvasRef}
              filename={replaceFilename}
              scene={canvasModule.scene}
              onContentChange={setHasContent}
            />
          ) : !error ? (
            <div
              role="status"
              data-testid="drawing-loading"
              className="flex h-full items-center justify-center gap-2 text-sm text-text-secondary"
            >
              <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
              {t('workbench.drawing.loading')}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center justify-end gap-3 px-4 py-3">
          {error ? (
            <p
              role="alert"
              data-testid="drawing-error"
              className="mr-auto text-sm text-destructive"
            >
              {error}
            </p>
          ) : null}
          <Button
            ref={bindConfirm}
            data-testid="drawing-confirm-button"
            onClick={() => void attachDrawing()}
            disabled={!hasContent || !onAttach || disabled || exporting}
            className="max-md:min-h-11"
          >
            {exporting ? (
              <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <Check aria-hidden="true" />
            )}
            {t(replaceFilename ? 'workbench.drawing.save' : 'workbench.drawing.attach')}
          </Button>
        </div>
      </DialogSurface>
    </div>,
    document.body
  )
}
