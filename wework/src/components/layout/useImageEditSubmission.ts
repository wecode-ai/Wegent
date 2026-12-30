import { useMemo } from 'react'
import type { ImageEditActions } from '@/components/chat/image-preview/ImageEditContext'
import {
  imageEditPrompt,
  renderImageEditSelection,
} from '@/components/chat/image-preview/imageEdit'
import { useTranslation } from '@/hooks/useTranslation'
import { prepareAttachmentFile } from '@/lib/runtime-attachments'
import { reportImageCommentStage } from '@/lib/file-preview-diagnostics'
import type { Attachment } from '@/types/api'
import type { RuntimePaneSendOptions } from './workbenchPaneSessionTypes'

export function useImageEditSubmission({
  enabled,
  scope,
  attachmentScope = scope,
  upload,
  submit,
  addDraftAttachment,
  deleteAttachment,
  replaceImageAttachment,
  releaseDraftAttachment,
  getDraftAttachment,
}: {
  enabled: boolean
  scope?: string
  attachmentScope?: string
  upload?: (file: File) => Promise<Attachment>
  addDraftAttachment?: (scope: string, attachment: Attachment) => void
  deleteAttachment?: (attachmentId: number) => Promise<void>
  releaseDraftAttachment?: (scope: string, attachmentId: number) => void
  getDraftAttachment?: (attachmentId: number) => Attachment | undefined
  replaceImageAttachment?: (
    scope: string,
    id: number,
    file: File,
    comments: NonNullable<Attachment['image_markup_comments']>,
    signal: AbortSignal
  ) => Promise<Attachment | null>
  submit(
    text: string,
    options: Pick<RuntimePaneSendOptions, 'standaloneAttachments' | 'draftAttachmentSourceId'>
  ): Promise<boolean>
}) {
  const { t, i18n } = useTranslation('common')
  const locale = i18n.resolvedLanguage ?? i18n.language
  const actions = useMemo<ImageEditActions | null>(() => {
    if (!enabled || !upload) return null
    return {
      scope,
      hasDraftAttachment: attachmentId =>
        getDraftAttachment ? Boolean(getDraftAttachment(attachmentId)) : true,
      insertDrawing:
        attachmentScope && addDraftAttachment && deleteAttachment
          ? async (file, signal) => {
              signal.throwIfAborted()
              const attachment = await upload(file)
              if (signal.aborted || attachment.status === 'failed') {
                if (attachment.id > 0) await deleteAttachment(attachment.id)
                throw new Error('The edited drawing was not added to the draft')
              }
              addDraftAttachment(attachmentScope, attachment)
            }
          : undefined,
      saveDrawing:
        attachmentScope && replaceImageAttachment
          ? async (attachmentId, file, signal) =>
              Boolean(await replaceImageAttachment(attachmentScope, attachmentId, file, [], signal))
          : undefined,
      saveMarkup:
        attachmentScope && replaceImageAttachment
          ? async (attachmentId, loadFile, edit, signal) => {
              const source = await loadFile()
              signal.throwIfAborted()
              const image = await renderImageEditSelection(source, edit)
              const name = source.name.replace(/\.[^.]+$/, '') || 'image'
              const file = new File([image], `${name}.png`, { type: 'image/png' })
              const attachment = await replaceImageAttachment(
                attachmentScope,
                attachmentId,
                file,
                edit.comments ?? [],
                signal
              )
              const comments = attachment?.image_markup_comments ?? edit.comments ?? []
              reportImageCommentStage('attachment_replaced', {
                accepted: Boolean(attachment),
                pinCount: comments.length,
              })
              return attachment && { attachmentId: attachment.id, file, comments }
            }
          : undefined,
      async submit(source, edit) {
        let sourceFile: Promise<File> | undefined
        const loadImage = () => {
          if (!sourceFile) {
            sourceFile = source.loadFile().catch(error => {
              sourceFile = undefined
              throw error
            })
          }
          return sourceFile
        }
        const existingDraftAttachment =
          source.draftAttachmentId === undefined
            ? undefined
            : getDraftAttachment?.(source.draftAttachmentId)
        const reuseExistingSource =
          edit.kind === 'comment' && existingDraftAttachment?.status === 'ready'
        const attachments = []
        let admitted = false
        let sourcePrepared = reuseExistingSource
        let sourceReleased = false
        const releaseSource = () => {
          if (
            !admitted ||
            !sourcePrepared ||
            sourceReleased ||
            edit.kind !== 'comment' ||
            !attachmentScope ||
            source.draftAttachmentId === undefined ||
            !releaseDraftAttachment
          )
            return
          sourceReleased = true
          releaseDraftAttachment(attachmentScope, source.draftAttachmentId)
        }
        if (edit.kind !== 'markup') {
          if (reuseExistingSource) {
            attachments.push({ ...existingDraftAttachment, image_markup_comments: undefined })
          } else {
            attachments.push(
              prepareAttachmentFile(source.name, source.mimeType, loadImage, upload, () => {
                sourcePrepared = true
                releaseSource()
              })
            )
          }
        }
        if (edit.kind === 'markup' || edit.kind === 'erase') {
          const name = edit.kind === 'markup' ? 'annotated-image.png' : 'selection-mask.png'
          attachments.push(
            prepareAttachmentFile(
              name,
              'image/png',
              async () => renderImageEditSelection(await loadImage(), edit),
              upload
            )
          )
        }
        const accepted = await submit(imageEditPrompt(edit, t, locale), {
          standaloneAttachments: attachments,
          ...(edit.kind === 'comment' && source.draftAttachmentId !== undefined
            ? { draftAttachmentSourceId: source.draftAttachmentId }
            : {}),
        })
        if (!accepted) return false
        admitted = true
        releaseSource()
        return true
      },
    }
  }, [
    enabled,
    scope,
    attachmentScope,
    submit,
    upload,
    addDraftAttachment,
    deleteAttachment,
    replaceImageAttachment,
    releaseDraftAttachment,
    getDraftAttachment,
    t,
    locale,
  ])
  return actions
}
