import { formatOperationError } from '@/lib/operation-error'
import { useTranslation } from '@/hooks/useTranslation'
import { isTextAttachment } from '@/lib/attachments'
import { openLocalFileInWorkspaceApp } from '@/lib/local-terminal'
import type { Attachment, AttachmentUploadProgress } from '@/types/api'
import type { CodeCommentContext } from '@/types/workspace-files'
import { ComposerAttachmentBadges } from '@wegent/collaboration'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { MessageSquare, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { CodeCommentPreview } from '../CodeCommentPreview'
import { useAttachmentImageServices } from '../useAttachmentImageServices'
import { useAttachmentPreview } from '../useAttachmentPreview'

// Text and supported rich formats use the shared attachment preview.
const previewFileExtension = /\.(csv|docx|ipynb|pdf|pptx|tex|tsv|xlsm|xlsx|mp4|ogv|webm)$/i

interface AttachmentBadgesProps {
  workspacePath?: string
  attachments: Attachment[]
  uploadingFiles: Map<string, AttachmentUploadProgress>
  errors: Map<string, string>
  codeComments?: CodeCommentContext[]
  onRemoveAttachment: (attachmentId: number) => void
  onDismissAttachmentError?: (filename: string) => void
  onShowTextAttachment?: (attachment: Attachment) => void
  onClearCodeComments?: () => void
}

function CodeCommentBadge({
  comments,
  onRemove,
}: {
  comments: CodeCommentContext[]
  onRemove?: () => void
}) {
  const { t } = useTranslation('common')
  const count = comments.length

  return (
    <CodeCommentPreview comments={comments} testId="code-comment-context-preview">
      <div
        data-testid="code-comment-context-badge"
        tabIndex={0}
        className="relative inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 pr-7 text-xs font-medium text-text-primary shadow-sm focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary keyboard:focus-visible:ring-offset-2"
      >
        <MessageSquare className="h-3.5 w-3.5 text-text-secondary" />
        <span>{t('workbench.code_comment_count', { count })}</span>
        {onRemove && (
          <ControlButton
            variant="primary"
            size="sm"
            type="button"
            data-testid="remove-code-comment-context-button"
            onClick={event => {
              event.stopPropagation()
              onRemove()
            }}
            className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-text-primary text-background shadow-sm transition-opacity hover:opacity-80 focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary keyboard:focus-visible:ring-offset-2"
            aria-label={t('workbench.remove_code_comments')}
          >
            <X className="h-2.5 w-2.5" />
          </ControlButton>
        )}
      </div>
    </CodeCommentPreview>
  )
}

export function AttachmentBadges({
  workspacePath,
  codeComments = [],
  onClearCodeComments,
  ...props
}: AttachmentBadgesProps) {
  const { t } = useTranslation('common')
  const imageServices = useAttachmentImageServices()
  const openPreview = useAttachmentPreview()
  const [openError, setOpenError] = useState<{ filename: string; message: string } | null>(null)
  const labels = useMemo(
    () => ({
      removeAttachment: t('workbench.task_activity_attachment_remove'),
      showText: t('workbench.show_text_attachment_in_composer'),
      addingText: t('workbench.adding_pasted_text_attachment'),
      dismissError: t('workbench.dismiss_attachment_error'),
      pastedText: t('workbench.pasted_text_attachment'),
      appshot: t('workbench.appshot_attachment_label', '应用快照'),
    }),
    [t]
  )
  const openAttachment = async (attachment: Attachment) => {
    setOpenError(null)
    if (
      attachment.local_path &&
      !attachment.workspace_file &&
      !isTextAttachment(attachment) &&
      !previewFileExtension.test(attachment.filename)
    ) {
      try {
        await openLocalFileInWorkspaceApp(attachment.local_path, workspacePath)
      } catch (error) {
        setOpenError({
          filename: attachment.filename,
          message: formatOperationError(error, t('workbench.workspace_file_preview_failed')),
        })
      }
      return
    }
    try {
      if (!openPreview) throw new Error(t('todo.file_preview_failed', '预览失败'))
      openPreview(attachment)
    } catch (error) {
      setOpenError({
        filename: attachment.filename,
        message: formatOperationError(error, t('workbench.workspace_file_preview_failed')),
      })
    }
  }
  return (
    <>
      <ComposerAttachmentBadges<Attachment>
        {...props}
        onRemoveAttachment={id => {
          if (
            props.attachments.find(attachment => attachment.id === id)?.filename ===
            openError?.filename
          ) {
            setOpenError(null)
          }
          props.onRemoveAttachment(id)
        }}
        onDismissAttachmentError={filename => {
          setOpenError(current => (current?.filename === filename ? null : current))
          props.onDismissAttachmentError?.(filename)
        }}
        imageServices={imageServices}
        onOpenAttachment={attachment => void openAttachment(attachment)}
        errors={
          openError
            ? new Map([...props.errors, [openError.filename, openError.message]])
            : props.errors
        }
        labels={labels}
        leading={
          codeComments.length ? (
            <CodeCommentBadge comments={codeComments} onRemove={onClearCodeComments} />
          ) : undefined
        }
      />
    </>
  )
}
