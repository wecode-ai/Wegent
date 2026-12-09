import {
  FilePreviewDialog,
  type FilePreviewDialogTestIds,
} from '@/components/common/FilePreviewDialog'
import { useTranslation } from '@/hooks/useTranslation'
import { saveBlobToDownloads } from '@/lib/blobDownload'
import { formatOperationError } from '@/lib/operation-error'
import type { WorkspaceAttachmentPreviewSource } from '@/types/workspace-files'
import {
  createElement,
  lazy,
  memo,
  Suspense,
  useCallback,
  useMemo,
  useState,
  type ComponentType,
  type LazyExoticComponent,
  type ReactNode,
} from 'react'
import { AttachmentPreviewContext, createDialogAttachmentPreview } from './AttachmentPreviewContext'

const ATTACHMENT_PREVIEW_TEST_IDS: FilePreviewDialogTestIds = {
  dialog: 'attachment-preview-dialog',
  download: 'attachment-preview-dialog-download',
  close: 'attachment-preview-dialog-close',
  downloadError: 'attachment-preview-dialog-download-error',
}

type PreviewComponent = ComponentType<{
  source: WorkspaceAttachmentPreviewSource
  showHeader?: boolean
}>

export type AttachmentPreviewLoader = () => Promise<{ default: PreviewComponent }>

const loadWorkspaceAttachmentPreview: AttachmentPreviewLoader = () =>
  import('@/components/layout/workspace-panels/WorkspaceAttachmentPreview').then(module => ({
    default: module.WorkspaceAttachmentPreview,
  }))

function createRecoverableLazyPreview(loadPreview: AttachmentPreviewLoader) {
  let cached: LazyExoticComponent<PreviewComponent> | null = null
  return () => {
    if (!cached) {
      const next = lazy(() =>
        loadPreview().catch(error => {
          if (cached === next) cached = null
          throw error
        })
      )
      cached = next
    }
    return cached
  }
}

const getDefaultWorkspaceAttachmentPreview = createRecoverableLazyPreview(
  loadWorkspaceAttachmentPreview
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
  getPreviewComponent,
  onClose,
}: {
  source: WorkspaceAttachmentPreviewSource
  getPreviewComponent: () => LazyExoticComponent<PreviewComponent>
  onClose: () => void
}) {
  const { t } = useTranslation('common')
  const [cached] = useState(() => createCachedAttachmentPreviewSource(source))
  const [previewAttempt, setPreviewAttempt] = useState(() => ({
    revision: 0,
    Component: getPreviewComponent(),
  }))
  const retryPreview = useCallback(() => {
    setPreviewAttempt(current => ({
      revision: current.revision + 1,
      Component: getPreviewComponent(),
    }))
  }, [getPreviewComponent])

  return (
    <FilePreviewDialog
      filename={source.filename}
      downloadKey={cached.loadFile}
      onDownload={async () => {
        await saveBlobToDownloads(await cached.loadFile(), source.filename)
      }}
      formatDownloadError={cause =>
        formatOperationError(cause, t('workbench.workspace_file_preview_failed'))
      }
      onRetryPreview={retryPreview}
      onClose={onClose}
      testIds={ATTACHMENT_PREVIEW_TEST_IDS}
    >
      <Suspense
        key={previewAttempt.revision}
        fallback={
          <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-text-secondary">
            {t('todo.file_preview_loading')}
          </div>
        }
      >
        {createElement(previewAttempt.Component, {
          source: cached.source,
          showHeader: false,
        })}
      </Suspense>
    </FilePreviewDialog>
  )
})

/** Provides a modal attachment viewer for surfaces without a docked file preview panel. */
export function AttachmentPreviewProvider({
  children,
  loadPreview,
}: {
  children: ReactNode
  loadPreview?: AttachmentPreviewLoader
}) {
  const [preview, setPreview] = useState<{
    id: number
    source: WorkspaceAttachmentPreviewSource
  } | null>(null)
  const getPreviewComponent = useMemo(
    () =>
      loadPreview
        ? createRecoverableLazyPreview(loadPreview)
        : getDefaultWorkspaceAttachmentPreview,
    [loadPreview]
  )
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
        <AttachmentPreviewDialog
          key={preview.id}
          source={preview.source}
          getPreviewComponent={getPreviewComponent}
          onClose={closePreview}
        />
      ) : null}
    </AttachmentPreviewContext.Provider>
  )
}
