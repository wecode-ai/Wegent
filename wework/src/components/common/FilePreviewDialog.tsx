import { CompositedSpinner } from '@/components/common/CompositedSpinner'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import { formatOperationError } from '@/lib/operation-error'
import { captureError } from '@/telemetry/client'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { createBodyFlagRef } from '@wegent/collaboration/dom-events'
import { Download, X } from 'lucide-react'
import { Component, useReducer, useState, type ComponentProps, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const markFilePreviewOpen = createBodyFlagRef('data-wework-file-preview-open')

interface FilePreviewErrorBoundaryProps {
  resetKey: object
  onRetry?: () => void
  fallback: (error: unknown, retry: () => void) => ReactNode
  children: ReactNode
}

interface FilePreviewErrorBoundaryState {
  failure: { error: unknown } | null
  resetKey: object
}

class FilePreviewErrorBoundary extends Component<
  FilePreviewErrorBoundaryProps,
  FilePreviewErrorBoundaryState
> {
  state: FilePreviewErrorBoundaryState = {
    failure: null,
    resetKey: this.props.resetKey,
  }

  static getDerivedStateFromProps(
    props: FilePreviewErrorBoundaryProps,
    state: FilePreviewErrorBoundaryState
  ): Partial<FilePreviewErrorBoundaryState> | null {
    if (state.resetKey !== props.resetKey) {
      return { failure: null, resetKey: props.resetKey }
    }
    return null
  }

  static getDerivedStateFromError(error: unknown): Partial<FilePreviewErrorBoundaryState> {
    return { failure: { error } }
  }

  componentDidCatch(error: Error) {
    console.error('[Wework] File preview failed', error)
    captureError(error)
  }

  private readonly retry = () => {
    this.setState({ failure: null })
    this.props.onRetry?.()
  }

  render() {
    return this.state.failure
      ? this.props.fallback(this.state.failure.error, this.retry)
      : this.props.children
  }
}

export interface FilePreviewDialogTestIds {
  dialog: string
  size?: string
  download: string
  close: string
  downloadError: string
}

export interface FilePreviewDialogRenderState {
  downloading: boolean
  download: () => void
}

export interface FilePreviewDialogProps {
  filename: string
  sizeLabel?: string | null
  downloadKey: object
  onDownload: () => Promise<void>
  formatDownloadError?: (cause: unknown) => string
  onRetryPreview?: () => void
  onClose: () => void
  finalFocus?: ComponentProps<typeof DialogSurface>['finalFocus']
  testIds: FilePreviewDialogTestIds
  bodyClassName?: string
  overlay?: ReactNode
  children: ReactNode | ((state: FilePreviewDialogRenderState) => ReactNode)
}

/** Shared modal frame, body preview flag counter, and per-source download state for file previews. */
export function FilePreviewDialog({
  filename,
  sizeLabel,
  downloadKey,
  onDownload,
  formatDownloadError,
  onRetryPreview,
  onClose,
  finalFocus,
  testIds,
  bodyClassName = 'flex min-h-0 flex-1 flex-col overflow-hidden',
  overlay,
  children,
}: FilePreviewDialogProps) {
  const { t } = useTranslation('common')
  const [downloads] = useState(() => new WeakMap<object, 'pending' | Error>())
  const [, refreshDownloads] = useReducer(revision => revision + 1, 0)
  const downloadState = downloads.get(downloadKey)
  const downloading = downloadState === 'pending'
  const downloadError = downloadState instanceof Error ? downloadState.message : undefined
  const downloadLabel = downloading
    ? t('todo.file_downloading', '下载中…')
    : t('todo.download_file', '下载')
  const closeLabel = t('common.close')

  async function runDownload() {
    const key = downloadKey
    if (downloads.get(key) === 'pending') return
    downloads.set(key, 'pending')
    refreshDownloads()
    try {
      await onDownload()
      downloads.delete(key)
    } catch (cause) {
      const message = formatDownloadError
        ? formatDownloadError(cause)
        : cause instanceof Error
          ? cause.message
          : t('todo.file_preview_failed', '预览失败')
      downloads.set(key, new Error(message))
    }
    refreshDownloads()
  }

  const download = () => {
    void runDownload()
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
        finalFocus={finalFocus}
        initialFocus={`[data-testid="${testIds.close}"]`}
        render={
          <section
            tabIndex={-1}
            aria-label={filename}
            data-testid={testIds.dialog}
            className="relative flex h-[calc(100vh-72px)] w-[min(960px,calc(100vw-48px))] flex-col overflow-hidden rounded-[20px] bg-background shadow-lg ring-1 ring-border"
          />
        }
      >
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-medium text-text-primary">{filename}</h2>
            {sizeLabel ? (
              <span data-testid={testIds.size} className="text-xs text-text-secondary">
                {sizeLabel}
              </span>
            ) : null}
          </div>
          <Tooltip label={downloadLabel}>
            <span className="inline-flex">
              <Button
                variant="ghost"
                size="icon"
                type="button"
                data-testid={testIds.download}
                disabled={downloading}
                aria-busy={downloading || undefined}
                aria-label={downloadLabel}
                className="flex h-11 w-11 items-center justify-center rounded-lg text-text-secondary hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40 md:h-8 md:w-8"
                onClick={download}
              >
                {downloading ? (
                  <CompositedSpinner
                    className="h-3 w-3"
                    data-testid={`${testIds.download}-spinner`}
                  />
                ) : (
                  <Download className="h-4 w-4" aria-hidden="true" />
                )}
              </Button>
            </span>
          </Tooltip>
          <span role="status" aria-live="polite" className="sr-only">
            {downloading ? downloadLabel : ''}
          </span>
          <Tooltip label={closeLabel}>
            <Button
              variant="ghost"
              size="icon"
              type="button"
              data-testid={testIds.close}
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
            data-testid={testIds.downloadError}
            className="border-b border-border px-4 py-2 text-sm text-destructive"
          >
            {downloadError}
          </p>
        ) : null}
        <div className={bodyClassName}>
          <FilePreviewErrorBoundary
            resetKey={downloadKey}
            onRetry={onRetryPreview}
            fallback={(error, retry) => (
              <div
                role="alert"
                data-testid={`${testIds.dialog}-error`}
                className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-sm text-destructive"
              >
                <p>{formatOperationError(error, t('todo.file_preview_failed', '预览失败'))}</p>
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  data-testid={`${testIds.dialog}-retry`}
                  onClick={retry}
                >
                  {t('workbench.workspace_file_retry', '重试')}
                </Button>
              </div>
            )}
          >
            {typeof children === 'function' ? children({ downloading, download }) : children}
          </FilePreviewErrorBoundary>
        </div>
        {overlay}
      </DialogSurface>
    </div>,
    document.body
  )
}
