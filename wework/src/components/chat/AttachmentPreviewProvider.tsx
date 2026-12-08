import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import { saveBlobToDownloads } from '@/lib/blobDownload'
import { formatOperationError } from '@/lib/operation-error'
import type { WorkspaceAttachmentPreviewSource } from '@/types/workspace-files'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { createBodyFlagRef } from '@wegent/collaboration/dom-events'
import { Download, X } from 'lucide-react'
import { lazy, memo, Suspense, useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AttachmentPreviewContext, createDialogAttachmentPreview } from './AttachmentPreviewContext'

const markFilePreviewOpen = createBodyFlagRef('data-wework-file-preview-open')

const LazyWorkspaceAttachmentPreview = lazy(() =>
  import('@/components/layout/workspace-panels/WorkspaceAttachmentPreview').then(module => ({
    default: module.WorkspaceAttachmentPreview,
  }))
)

function createCachedAttachmentPreviewSource(source: WorkspaceAttachmentPreviewSource) {
  let pending: Promise<Blob> | null = null
  const loadFile = () => {
    if (!pending) {
      pending = source.loadFile().catch(cause => {
        pending = null
        throw cause
      })
    }
    return pending
  }
  return {
    source: { ...source, loadFile },
    loadFile,
  }
}

const AttachmentPreviewDialog = memo(function AttachmentPreviewDialog({
  source,
  onClose,
}: {
  source: WorkspaceAttachmentPreviewSource
  onClose: () => void
}) {
  const { t } = useTranslation('common')
  const [cached] = useState(() => createCachedAttachmentPreviewSource(source))
  const downloadingRef = useRef(false)
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState<string | null>(null)
  const downloadLabel = t('todo.download_file')
  const closeLabel = t('common.close')

  async function download() {
    if (downloadingRef.current) return
    downloadingRef.current = true
    setDownloading(true)
    setDownloadError(null)
    try {
      await saveBlobToDownloads(await cached.loadFile(), source.filename)
    } catch (cause) {
      setDownloadError(formatOperationError(cause, t('workbench.workspace_file_preview_failed')))
    } finally {
      downloadingRef.current = false
      setDownloading(false)
    }
  }

  return createPortal(
    <div
      ref={markFilePreviewOpen}
      data-wework-file-preview
      className="fixed inset-0 z-system flex items-center justify-center bg-black/35 p-6 backdrop-blur-sm"
      onMouseDown={event => event.currentTarget === event.target && onClose()}
    >
      <DialogSurface
        onClose={onClose}
        initialFocus={'[data-testid="attachment-preview-dialog-close"]'}
        render={
          <section
            tabIndex={-1}
            aria-label={source.filename}
            data-testid="attachment-preview-dialog"
            className="relative flex h-[calc(100vh-72px)] w-[min(960px,calc(100vw-48px))] flex-col overflow-hidden rounded-[20px] bg-background shadow-lg ring-1 ring-border"
          />
        }
      >
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
          <h2 className="min-w-0 flex-1 truncate text-sm font-medium text-text-primary">
            {source.filename}
          </h2>
          <Tooltip label={downloadLabel}>
            <Button
              variant="ghost"
              size="icon"
              type="button"
              data-testid="attachment-preview-dialog-download"
              aria-disabled={downloading}
              aria-label={downloadLabel}
              className="flex h-11 w-11 items-center justify-center rounded-lg text-text-secondary hover:bg-muted aria-disabled:opacity-50 md:h-8 md:w-8"
              onClick={() => void download()}
            >
              <Download className="h-4 w-4" aria-hidden="true" />
            </Button>
          </Tooltip>
          <Tooltip label={closeLabel}>
            <Button
              variant="ghost"
              size="icon"
              type="button"
              data-testid="attachment-preview-dialog-close"
              aria-label={closeLabel}
              className="flex h-11 w-11 items-center justify-center rounded-lg text-text-secondary hover:bg-muted md:h-8 md:w-8"
              onClick={onClose}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          </Tooltip>
        </header>
        {downloadError ? (
          <p
            role="alert"
            data-testid="attachment-preview-dialog-download-error"
            className="border-b border-border px-4 py-2 text-sm text-destructive"
          >
            {downloadError}
          </p>
        ) : null}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <Suspense
            fallback={
              <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-text-secondary">
                {t('todo.file_preview_loading')}
              </div>
            }
          >
            <LazyWorkspaceAttachmentPreview source={cached.source} showHeader={false} />
          </Suspense>
        </div>
      </DialogSurface>
    </div>,
    document.body
  )
})

/** Provides a modal attachment viewer for surfaces without a docked file preview panel. */
export function AttachmentPreviewProvider({ children }: { children: ReactNode }) {
  const [preview, setPreview] = useState<{
    id: number
    source: WorkspaceAttachmentPreviewSource
  } | null>(null)
  const openPreview = useMemo(
    () =>
      createDialogAttachmentPreview(source => {
        setPreview(current => ({ id: (current?.id ?? 0) + 1, source }))
      }),
    []
  )
  const closePreview = useCallback(() => setPreview(null), [])

  return (
    <AttachmentPreviewContext.Provider value={openPreview}>
      {children}
      {preview ? (
        <AttachmentPreviewDialog key={preview.id} source={preview.source} onClose={closePreview} />
      ) : null}
    </AttachmentPreviewContext.Provider>
  )
}
