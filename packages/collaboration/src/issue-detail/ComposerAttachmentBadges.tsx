import { Button as ControlButton } from '../markdown/Button'
import { ChevronRight, File, FileText, Loader2, ScanText, X } from 'lucide-react'
import { useMemo, useSyncExternalStore, type ReactNode } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { canRestorePastedText, isPastedTextFile } from '../composer/pastedTextAttachment'
import {
  AttachmentImageView,
  type AttachmentImageServices,
  type ImageAttachment,
} from './AttachmentImageView'
import {
  getAttachmentTextPreview,
  isImageAttachment,
  type ComposerAttachmentMetadata,
} from './attachmentPresentation'
import { Tooltip } from '../controls/Tooltip'

export interface ComposerAttachment extends ComposerAttachmentMetadata, ImageAttachment {
  id: string | number
  text_content?: string | null
  ui_group_role?: string
  ui_kind?: string
  text_length?: number | null
}
export interface ComposerAttachmentBadgesProps<T extends ComposerAttachment> {
  attachments: T[]
  uploadingFiles: ReadonlyMap<string, { file: File; progress?: number; previewUrl?: string }>
  errors: ReadonlyMap<string, string>
  onRemoveAttachment(id: T['id']): void
  onDismissAttachmentError?(filename: string): void
  onOpenAttachment?(attachment: T): void
  onShowTextAttachment?(attachment: T): void
  imageServices: AttachmentImageServices<T>
  labels: {
    removeAttachment: string
    showText: string
    appshot: string
    pastedText: string
    addingText: string
    dismissError?: string
  }
  leading?: ReactNode
}

const attachmentTileClassName = 'group/attachment relative h-[122px] w-40 shrink-0'
const attachmentImageTileClassName = 'group/attachment relative h-[84px] w-28 shrink-0'

function AttachmentTileBorder() {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 rounded-2xl ring-1 ring-inset ring-border"
    />
  )
}

function PendingImageAttachment({ file, previewUrl }: { file: File; previewUrl?: string }) {
  const resource = useMemo(
    () =>
      createAsyncResource(file.name, async () => URL.createObjectURL(file), {
        release: url => URL.revokeObjectURL(url),
      }),
    [file]
  )
  const query = useSyncExternalStore(
    previewUrl ? subscribeIdleResource : resource.subscribe,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const src = previewUrl ?? query.data
  return (
    <div
      data-testid="pending-image-attachment"
      className={`${attachmentImageTileClassName} flex items-center justify-center overflow-hidden rounded-2xl bg-muted`}
    >
      {src ? (
        <img
          data-testid="pending-image-attachment-preview"
          src={src}
          alt={file.name}
          className="h-full w-full object-cover"
        />
      ) : (
        <Loader2 className="h-5 w-5 animate-spin" />
      )}
      <AttachmentTileBorder />
    </div>
  )
}

function RemoveAttachmentButton<Id extends string | number>({
  attachmentId,
  onRemoveAttachment,
  label,
  tile = false,
}: {
  attachmentId: Id
  onRemoveAttachment: (attachmentId: Id) => void
  label: string
  tile?: boolean
}) {
  return (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid="remove-attachment-button"
      onClick={() => onRemoveAttachment(attachmentId)}
      className={`absolute flex h-11 w-11 items-center justify-center rounded-full transition-opacity hover:opacity-80 focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary keyboard:focus-visible:ring-offset-2 md:h-6 md:w-6 ${tile ? '-right-1.5 -top-1.5 [@media(hover:hover)]:opacity-0 group-hover/attachment:opacity-100 group-focus-within/attachment:opacity-100 focus-visible:opacity-100' : 'right-1 top-1'}`}
      aria-label={label}
    >
      <X
        className={`h-4 w-4 rounded-full bg-text-primary p-0.5 text-background ${tile ? 'ring-2 ring-background' : ''}`}
      />
    </ControlButton>
  )
}

function DocumentAttachmentCard({
  filename,
  uploading = false,
  progress,
  children,
  onOpen,
}: {
  filename: string
  uploading?: boolean
  progress?: number
  children?: ReactNode
  onOpen?: () => void
}) {
  return (
    <div
      data-testid={uploading ? 'uploading-attachment-badge' : 'attachment-badge'}
      aria-busy={uploading || undefined}
      className={attachmentTileClassName}
    >
      <div className="flex h-full w-full flex-col overflow-hidden rounded-2xl bg-muted text-text-primary">
        <span
          data-testid="attachment-document-icon"
          className="flex h-[90px] shrink-0 items-center justify-center gap-2 text-text-secondary"
        >
          {uploading ? (
            <>
              <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
              {progress !== undefined && <span className="text-xs">{progress}%</span>}
            </>
          ) : (
            <File className="h-6 w-6" aria-hidden="true" strokeWidth={1.5} />
          )}
        </span>
        <span className="flex h-8 min-w-0 shrink-0 items-center gap-1 bg-background px-2 text-xs leading-4">
          <FileText className="h-4 w-4 shrink-0 text-focus" aria-hidden="true" />
          <Tooltip label={filename ?? ''} onlyWhenTruncated="not-full">
            <span className="truncate">{filename}</span>
          </Tooltip>
        </span>
      </div>
      <AttachmentTileBorder />
      {onOpen && (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="attachment-document-preview-button"
          aria-label={filename}
          onClick={event => {
            event.currentTarget.focus({ preventScroll: true })
            onOpen()
          }}
          className="absolute inset-0 cursor-pointer rounded-2xl hover:bg-text-primary/5 focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-primary"
        />
      )}
      {children}
    </div>
  )
}

function TextAttachmentCard({
  preview,
  pending = false,
  onOpen,
  onShowText,
  labels,
  children,
}: {
  preview: string
  pending?: boolean
  onOpen?: () => void
  onShowText?: () => void
  labels: ComposerAttachmentBadgesProps<ComposerAttachment>['labels']
  children?: ReactNode
}) {
  return (
    <div
      data-testid={pending ? 'uploading-attachment-badge' : 'attachment-badge'}
      aria-busy={pending || undefined}
      className="relative inline-flex w-fit max-w-64 shrink-0 items-center gap-2.5 rounded-lg border border-border bg-background p-3 pr-14 text-left md:pr-8"
    >
      <span
        data-testid="attachment-text-icon"
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted text-text-secondary"
      >
        <ScanText className="h-6 w-6" strokeWidth={1.8} aria-hidden="true" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <Tooltip label={preview ?? ''} onlyWhenTruncated="not-full">
          <span
            data-testid="attachment-text-preview"
            className="truncate text-sm font-medium leading-5 text-text-primary"
          >
            {preview || labels.pastedText}
          </span>
        </Tooltip>
        <span className="truncate text-sm leading-5 text-text-secondary">
          {pending ? (
            labels.addingText
          ) : onShowText ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="show-text-attachment-button"
              className="relative z-10 inline-flex min-h-11 min-w-11 max-w-full items-center gap-1 underline underline-offset-2 hover:text-text-primary focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary md:min-h-0 md:min-w-0"
              onClick={onShowText}
            >
              <span className="truncate">{labels.showText}</span>
              <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            </ControlButton>
          ) : (
            labels.pastedText
          )}
        </span>
      </span>
      {onOpen && (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="attachment-text-open-button"
          aria-label={preview || labels.pastedText}
          onClick={onOpen}
          className="absolute inset-0 cursor-pointer rounded-lg hover:bg-text-primary/5 focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-primary"
        />
      )}
      {children}
    </div>
  )
}

function PendingTextAttachment({
  file,
  labels,
}: {
  file: File
  labels: ComposerAttachmentBadgesProps<ComposerAttachment>['labels']
}) {
  const resource = useMemo(
    () =>
      createAsyncResource(
        file.name,
        async () => (await file.slice(0, 512).text()).trim().split(/\r?\n/, 1)[0]
      ),
    [file]
  )
  const query = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const preview = query.data ?? ''
  return <TextAttachmentCard preview={preview} pending labels={labels} />
}

export function ComposerAttachmentBadges<T extends ComposerAttachment>({
  imageServices,
  labels,
  leading,
  attachments,
  uploadingFiles,
  errors,
  onRemoveAttachment,
  onShowTextAttachment,
  onOpenAttachment,
  onDismissAttachmentError,
}: ComposerAttachmentBadgesProps<T>) {
  const visibleAttachments = attachments.filter(
    attachment => attachment.ui_group_role !== 'companion'
  )
  if (attachments.length === 0 && uploadingFiles.size === 0 && errors.size === 0 && !leading) {
    return null
  }

  return (
    <div
      className="mb-3 flex min-w-0 items-end gap-3 overflow-x-auto py-2 pr-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      data-testid="attachment-badge-list"
    >
      {leading}
      {visibleAttachments
        .filter(attachment => attachment.ui_kind !== 'pasted-text')
        .map(attachment =>
          isImageAttachment(attachment) ? (
            <div
              key={attachment.id}
              data-testid="attachment-badge"
              className={attachmentImageTileClassName}
            >
              <AttachmentImageView
                services={imageServices}
                attachment={attachment}
                fromComposer
                buttonTestId="attachment-image-preview-button"
                imageTestId="attachment-image-preview"
                loadingTestId="attachment-image-preview-loading"
                errorTestId="attachment-image-preview-error"
                imageClassName="h-full w-full rounded-2xl object-cover"
                placeholderClassName="flex h-full w-full items-center justify-center rounded-2xl bg-muted text-text-muted"
                buttonClassName="block h-full w-full cursor-zoom-in rounded-2xl p-0 text-left focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-primary"
              />
              <AttachmentTileBorder />
              {attachment.ui_kind === 'appshot' && (
                <span
                  data-testid="attachment-appshot-label"
                  className="pointer-events-none absolute bottom-1 left-1 rounded-md bg-black/70 px-1.5 py-0.5 text-xs font-medium text-white"
                >
                  {labels.appshot}
                </span>
              )}
              <RemoveAttachmentButton
                label={labels.removeAttachment}
                attachmentId={attachment.id}
                onRemoveAttachment={onRemoveAttachment}
                tile
              />
            </div>
          ) : (
            <DocumentAttachmentCard
              key={attachment.id}
              filename={attachment.filename}
              onOpen={onOpenAttachment ? () => onOpenAttachment(attachment) : undefined}
            >
              <RemoveAttachmentButton
                label={labels.removeAttachment}
                attachmentId={attachment.id}
                onRemoveAttachment={onRemoveAttachment}
                tile
              />
            </DocumentAttachmentCard>
          )
        )}
      {Array.from(uploadingFiles.entries())
        .filter(([, upload]) => !isPastedTextFile(upload.file))
        .map(([fileId, upload]) =>
          upload.file.type.toLowerCase().startsWith('image/') ||
          /\.(apng|avif|bmp|gif|jpe?g|png|svg|webp)$/i.test(upload.file.name) ? (
            <PendingImageAttachment
              key={fileId}
              file={upload.file}
              previewUrl={upload.previewUrl}
            />
          ) : (
            <DocumentAttachmentCard
              key={fileId}
              filename={upload.file.name}
              uploading
              progress={upload.progress}
            />
          )
        )}
      {visibleAttachments
        .filter(attachment => attachment.ui_kind === 'pasted-text')
        .map(attachment => (
          <TextAttachmentCard
            key={attachment.id}
            preview={getAttachmentTextPreview(attachment) ?? attachment.filename}
            labels={labels}
            onOpen={onOpenAttachment ? () => onOpenAttachment(attachment) : undefined}
            onShowText={
              attachment.text_content &&
              onShowTextAttachment &&
              canRestorePastedText(attachment.text_length ?? attachment.text_content.length)
                ? () => onShowTextAttachment(attachment)
                : undefined
            }
          >
            <RemoveAttachmentButton
              label={labels.removeAttachment}
              attachmentId={attachment.id}
              onRemoveAttachment={onRemoveAttachment}
            />
          </TextAttachmentCard>
        ))}
      {Array.from(uploadingFiles.entries())
        .filter(([, upload]) => isPastedTextFile(upload.file))
        .map(([fileId, upload]) => (
          <PendingTextAttachment key={fileId} file={upload.file} labels={labels} />
        ))}

      {Array.from(errors.entries()).map(([fileId, error]) => (
        <span
          key={fileId}
          data-testid="attachment-error-badge"
          className="inline-flex max-w-[260px] items-center gap-2 rounded-full border border-destructive/20 bg-destructive/5 px-3 py-1.5 text-xs text-destructive"
        >
          <Tooltip label={`${fileId}: ${error}`} onlyWhenTruncated="not-full">
            <span className="inline-flex min-w-0 items-center gap-2">
              <FileText className="h-4 w-4 shrink-0" />
              <span className="min-w-0 truncate">{fileId}</span>
              <span className="min-w-0 truncate">{error}</span>
            </span>
          </Tooltip>
          {onDismissAttachmentError && (
            <ControlButton
              variant="destructive"
              size="sm"
              type="button"
              data-testid="dismiss-attachment-error-button"
              aria-label={labels.dismissError}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus md:h-6 md:w-6"
              onClick={() => onDismissAttachmentError(fileId)}
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </ControlButton>
          )}
        </span>
      ))}
    </div>
  )
}
