import { ZoomableImage } from '@/components/chat/image-preview/ZoomableImage'
import { ImageNavigationButtons } from '@/components/chat/image-preview/ImageNavigationButtons'
import { CompositedSpinner } from '@/components/common/CompositedSpinner'
import {
  FilePreviewDialog,
  type FilePreviewDialogTestIds,
} from '@/components/common/FilePreviewDialog'
import { useTranslation } from '@/hooks/useTranslation'
import {
  IssueActivityMarkdown,
  createCollaborationTranslator,
  useAttachmentPreview,
} from '@wegent/collaboration'
import type { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useState, type ComponentProps } from 'react'

const CLOUD_FILE_PREVIEW_TEST_IDS: FilePreviewDialogTestIds = {
  dialog: 'cloud-file-preview-dialog',
  size: 'cloud-file-preview-size',
  download: 'cloud-file-preview-download',
  close: 'cloud-file-preview-close',
  downloadError: 'cloud-file-preview-download-error',
}

export function CloudFilePreviewDialog({
  filename,
  contentType,
  sizeLabel,
  loadFile,
  delivery,
  onDownload,
  onClose,
  finalFocus,
  onNavigate,
}: {
  filename: string
  contentType: string | null
  sizeLabel?: string | null
  loadFile: () => Promise<Blob>
  delivery?: boolean
  onDownload: () => Promise<void>
  onClose: () => void
  onNavigate?: (direction: -1 | 1) => void
  finalFocus?: ComponentProps<typeof DialogSurface>['finalFocus']
}) {
  const { t, i18n } = useTranslation('common')
  const translate = createCollaborationTranslator(i18n.language.startsWith('zh') ? 'zh-CN' : 'en')
  const { preview, failed, errorMessage, loading, markLoaded, markFailed, retry } =
    useAttachmentPreview(loadFile, filename, contentType, delivery)
  const kind = preview?.kind
  const text = preview?.text ?? ''
  const partialNotice = preview?.truncated && (
    <p role="status" className="px-5 pt-3 text-sm text-text-secondary">
      {translate('todo.delivery_file_preview_partial')}
    </p>
  )
  const objectUrl = preview?.url
  const [menuContainer, setMenuContainer] = useState<HTMLDivElement | null>(null)
  const imageUrl = kind === 'image' && !failed ? objectUrl : null

  return (
    <FilePreviewDialog
      filename={filename}
      sizeLabel={sizeLabel}
      downloadKey={loadFile}
      onDownload={onDownload}
      onClose={onClose}
      finalFocus={finalFocus}
      testIds={CLOUD_FILE_PREVIEW_TEST_IDS}
      bodyClassName="min-h-0 flex-1 overflow-auto bg-muted/20"
      headerActions={imageUrl ? <div ref={setMenuContainer} /> : null}
      overlay={
        onNavigate ? (
          <ImageNavigationButtons onPrevious={() => onNavigate(-1)} onNext={() => onNavigate(1)} />
        ) : null
      }
    >
      {({ downloading, download }) =>
        loading && !preview && !failed ? (
          <div className="flex h-full items-center justify-center text-sm text-text-secondary">
            {t('todo.file_preview_loading', '正在加载预览…')}
          </div>
        ) : failed ? (
          <div className="flex h-full items-center justify-center px-6 text-sm text-destructive">
            {errorMessage ?? t('todo.file_preview_failed', '预览失败')}
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="cloud-file-preview-retry"
              className="ml-2 min-h-11 min-w-11 underline md:min-h-0 md:min-w-0"
              onClick={retry}
            >
              {translate('attachment.retry')}
            </ControlButton>
          </div>
        ) : kind === 'markdown' ? (
          <article data-testid="cloud-file-preview-markdown" className="min-h-full p-5">
            {partialNotice}
            <IssueActivityMarkdown content={text} variant="document" translate={translate} />
          </article>
        ) : kind === 'text' ? (
          <>
            {partialNotice}
            <pre
              data-testid="cloud-file-preview-text"
              className="min-h-full whitespace-pre-wrap break-words p-5 font-mono text-code text-text-primary"
            >
              {text}
            </pre>
          </>
        ) : kind === 'image' && objectUrl ? (
          <ZoomableImage
            key={objectUrl}
            controls={menuContainer}
            className="h-full p-5"
            imageTestId="cloud-file-preview-image"
            src={objectUrl}
            alt={filename}
            onLoad={markLoaded}
            onError={markFailed}
          />
        ) : kind === 'pdf' && objectUrl ? (
          <iframe
            data-testid="cloud-file-preview-pdf"
            src={objectUrl}
            title={filename}
            className="h-full w-full border-0"
          />
        ) : (
          <div
            data-testid="cloud-file-preview-unsupported"
            className="flex h-full flex-col items-center justify-center gap-3 px-6 text-sm text-text-secondary"
          >
            <span>{t('todo.file_preview_unsupported', '此文件格式暂不支持预览')}</span>
            <ControlButton
              variant="primary"
              size="sm"
              type="button"
              data-testid="cloud-file-preview-unsupported-download"
              disabled={downloading}
              aria-busy={downloading || undefined}
              aria-label={downloading ? t('todo.file_downloading', '下载中…') : undefined}
              onClick={download}
              className="inline-grid h-11 place-items-center rounded-lg bg-text-primary px-3 text-sm text-background disabled:cursor-not-allowed disabled:opacity-40 md:h-8"
            >
              <span className={downloading ? 'invisible [grid-area:1/1]' : '[grid-area:1/1]'}>
                {t('todo.download_file', '下载')}
              </span>
              {downloading ? <CompositedSpinner className="h-3 w-3 [grid-area:1/1]" /> : null}
            </ControlButton>
          </div>
        )
      }
    </FilePreviewDialog>
  )
}
