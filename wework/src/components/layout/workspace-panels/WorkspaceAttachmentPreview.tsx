import { formatOperationError } from '@/lib/operation-error'
import { useTranslation } from '@/hooks/useTranslation'
import { saveBlobToDownloads } from '@/lib/blobDownload'
import type {
  WorkspaceAttachmentPreviewSource,
  WorkspaceTextFileResponse,
} from '@/types/workspace-files'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Download } from 'lucide-react'
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { InlineDesktopImagePreview } from '@/components/chat/image-preview/DesktopImagePreview'
import { useScopedImageEditor } from '@/components/chat/image-preview/ImageEditContext'
import { useSavedImageMarkup } from '@/components/chat/image-preview/savedImageMarkupStore'
import { WorkspaceFilePreview } from './WorkspaceFilePreview'
import { workspaceFilePreviewKind } from './workspaceFileTypes'
import { Tooltip } from '@/components/ui/tooltip'

export function WorkspaceAttachmentPreview({
  source,
  showHeader = true,
}: {
  source: WorkspaceAttachmentPreviewSource
  showHeader?: boolean
}) {
  const { t } = useTranslation('common')
  const [revision, setRevision] = useState(0)
  const viewerContainer = useRef<HTMLElement>(null)
  const [focusRequest, setFocusRequest] = useState(0)
  useFocusRequest(viewerContainer, focusRequest, {
    enabled: focusRequest > 0,
    preventScroll: true,
  })
  const [failedImage, setFailedImage] = useState<File | null>(null)
  const originalDraftAttachmentId = source.image?.draftAttachmentId
  const saved = useSavedImageMarkup(originalDraftAttachmentId)
  const resource = useMemo(
    () =>
      createAsyncResource(
        'attachment-preview:' + revision,
        () =>
          saved
            ? Promise.resolve({
                file: saved.file,
                text: null,
                imageUrl: URL.createObjectURL(saved.file),
                downloadError: undefined,
              })
            : loadAttachmentPreview(source),
        {
          release: result => {
            if (result.imageUrl) URL.revokeObjectURL(result.imageUrl)
          },
        }
      ),
    [source, revision, saved]
  )
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot
  )
  const file = snapshot.data?.file ?? null
  const draftAttachmentId = saved?.attachmentId ?? source.image?.draftAttachmentId
  const scopedEditor = useScopedImageEditor(source.image?.editorScope)
  const editor =
    draftAttachmentId === undefined ||
    scopedEditor?.hasDraftAttachment?.(draftAttachmentId) !== false
      ? scopedEditor
      : null
  const text = snapshot.data?.text ?? null
  const binaryFile = useMemo(
    () => (file && !text ? { file, name: file.name, path: file.name, size: file.size } : null),
    [file, text]
  )
  const retry = useCallback(() => setRevision(value => value + 1), [])
  const error =
    snapshot.status === 'error'
      ? formatOperationError(snapshot.error, t('workbench.workspace_file_preview_failed'))
      : file && failedImage === file
        ? t('image_preview.load_failed')
        : (snapshot.data?.downloadError ?? null)

  return (
    <section
      ref={viewerContainer}
      tabIndex={-1}
      data-testid="composer-attachment-preview-panel"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {file && snapshot.data?.imageUrl && failedImage !== file ? (
        <InlineDesktopImagePreview
          attachment={{
            mime_type: file.type,
            id: draftAttachmentId,
            image_markup_comments: saved?.comments ?? source.image?.comments ?? [],
          }}
          fromComposer={draftAttachmentId !== undefined}
          sourceDraftAttachmentId={originalDraftAttachmentId}
          filename={file.name}
          localPath={saved ? null : source.image?.localPath}
          editorScope={editor?.scope}
          onEditCompleted={() => setFocusRequest(value => value + 1)}
          url={snapshot.data.imageUrl}
          loading={false}
          loadFile={async () => file}
          onDownload={async () => {
            await saveBlobToDownloads(file, file.name)
          }}
          onError={() => setFailedImage(file)}
        />
      ) : (
        <>
          {showHeader ? (
            <header className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
              <Tooltip label={source.filename ?? ''} onlyWhenTruncated="not-full">
                <span className="min-w-0 flex-1 truncate text-sm">{source.filename}</span>
              </Tooltip>
              <ControlButton
                type="button"
                data-testid="composer-attachment-preview-download"
                disabled={!file}
                aria-label={t('todo.download_file')}
                className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted disabled:opacity-50"
                onClick={() => {
                  if (file)
                    void saveBlobToDownloads(file, file.name).catch(cause => {
                      resource.update(previous =>
                        previous ? { ...previous, downloadError: String(cause) } : previous
                      )
                    })
                }}
              >
                <Download className="h-4 w-4" />
              </ControlButton>
            </header>
          ) : null}
          <WorkspaceFilePreview
            file={text}
            binaryFile={binaryFile}
            loading={!file && !error}
            error={error}
            onRetry={retry}
          />
        </>
      )}
    </section>
  )
}

async function loadAttachmentPreview(source: WorkspaceAttachmentPreviewSource): Promise<{
  file: File
  text: WorkspaceTextFileResponse | null
  downloadError?: string
  imageUrl?: string
}> {
  const blob = await source.loadFile()
  const file = new File([blob], source.filename, { type: source.contentType || blob.type })
  if (source.image) return { file, text: null, imageUrl: URL.createObjectURL(file) }
  // Attachments use a read-only table viewer; workspace CSV/TSV files remain editable text.
  const content =
    !/\.(csv|tsv)$/i.test(file.name) && workspaceFilePreviewKind(file.name, file.type) === 'text'
      ? await file.text()
      : null
  return {
    file,
    text:
      content !== null
        ? {
            path: file.name,
            name: file.name,
            content,
            editable: false,
            revision: '',
            truncated: false,
            size: file.size,
          }
        : null,
  }
}
