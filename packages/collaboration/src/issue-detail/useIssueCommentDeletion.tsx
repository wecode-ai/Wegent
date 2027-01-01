import type { ProjectChatMessage } from '@wegent/chat-core'
import { Trash2 } from 'lucide-react'
import { useState } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'
import { canDeleteIssueComment } from '../permissions'
import { ConfirmDialog } from '../platform/ConfirmDialog'

export function useIssueCommentDeletion(
  project: Parameters<typeof canDeleteIssueComment>[0],
  viewer: string | number | null | undefined,
  remove: ((id: string) => Promise<void>) | undefined,
  t: CollaborationTranslate
) {
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteFailed, setDeleteFailed] = useState(false)
  const renderDelete = (message: ProjectChatMessage) =>
    remove && canDeleteIssueComment(project, message, viewer) ? (
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid={`issue-comment-delete-${message.messageId}`}
        aria-label={t('todo.task_activity_delete')}
        onClick={() => {
          setDeleteFailed(false)
          setDeleteId(message.messageId)
        }}
      >
        <Trash2 className="size-4" aria-hidden="true" />
      </ControlButton>
    ) : null

  const deleteDialog = deleteId && remove && (
    <ConfirmDialog
      open
      destructive
      pending={deleting}
      title={t('todo.task_activity_delete_title')}
      description={t(
        deleteFailed ? 'todo.task_activity_delete_failed' : 'todo.task_activity_delete_description'
      )}
      cancelLabel={t('todo.cancel_action')}
      confirmLabel={t('todo.task_activity_delete')}
      cancelTestId="issue-comment-delete-cancel"
      confirmTestId="issue-comment-delete-confirm"
      onClose={() => setDeleteId(null)}
      onConfirm={async () => {
        setDeleting(true)
        try {
          await remove(deleteId)
          setDeleteId(null)
        } catch {
          setDeleteFailed(true)
        } finally {
          setDeleting(false)
        }
      }}
    />
  )
  return { renderDelete, deleteDialog }
}
