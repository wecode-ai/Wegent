import { useRef, type ReactNode } from 'react'
import { Paperclip, Pencil, Plus } from 'lucide-react'
import { Button as ControlButton } from '../markdown/Button'
import type { CollaborationTranslate } from '../i18n'
import { AvatarMark } from './IssueEditorControls'
import { formatIssueFullTimestamp } from './issueTimestamp'

export function IssueDetailDescriptionSection({
  t,
  displayCreator,
  descriptionTimestamp,
  editable,
  readFirst,
  editingContent,
  bodyMissing,
  canUploadAttachments,
  attachmentBusy,
  onBeginEdit,
  onAddAttachments,
  onAddChild,
  children,
}: {
  t: CollaborationTranslate
  displayCreator: string | null
  descriptionTimestamp: { at: string; label: string } | null
  editable: boolean
  readFirst: boolean
  editingContent: boolean
  bodyMissing: boolean
  canUploadAttachments: boolean
  attachmentBusy: boolean
  onBeginEdit(): void
  onAddAttachments(files: FileList): void
  onAddChild?: () => void
  children: ReactNode
}) {
  const descriptionFiles = useRef<HTMLInputElement>(null)
  return (
    <section className="desktop-issue-description-card">
      <div className="desktop-issue-section-heading desktop-issue-description-card-head">
        {displayCreator ? (
          <div className="desktop-issue-description-meta">
            <h2 className="sr-only">{t('todo.issue_description_heading', '描述')}</h2>
            <AvatarMark name={displayCreator} size="xs" />
            <span className="desktop-issue-description-author">{displayCreator}</span>
            {descriptionTimestamp ? (
              <time
                className="desktop-issue-description-time"
                dateTime={descriptionTimestamp.at}
                title={formatIssueFullTimestamp(descriptionTimestamp.at)}
              >
                {descriptionTimestamp.label}
              </time>
            ) : null}
          </div>
        ) : (
          <h2>{t('todo.issue_description_heading', '描述')}</h2>
        )}
        <div className="desktop-issue-description-actions flex shrink-0 items-center gap-0.5">
          {editable && readFirst && !editingContent && !bodyMissing ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="issue-description-edit"
              aria-label={t('todo.edit_description', '编辑描述')}
              title={t('todo.edit_description', '编辑描述')}
              onClick={onBeginEdit}
            >
              <Pencil aria-hidden="true" size={14} />
            </ControlButton>
          ) : null}
          {editable && canUploadAttachments ? (
            <>
              <input
                ref={descriptionFiles}
                type="file"
                multiple
                hidden
                data-testid="issue-description-attachment-input"
                onChange={event => {
                  const files = event.currentTarget.files
                  if (files?.length) onAddAttachments(files)
                  event.currentTarget.value = ''
                }}
              />
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="issue-description-add-attachment"
                aria-label={t('todo.add_attachment', '添加附件')}
                title={t('todo.add_attachment', '添加附件')}
                onClick={() => descriptionFiles.current?.click()}
                disabled={attachmentBusy}
              >
                <Paperclip aria-hidden="true" size={14} />
              </ControlButton>
            </>
          ) : null}
          {editable && onAddChild ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="issue-hierarchy-add-child"
              aria-label={t('todo.create_child_issue', '创建子 Issue')}
              title={t('todo.create_child_issue', '创建子 Issue')}
              className="desktop-issue-section-labeled-action"
              onClick={onAddChild}
            >
              <Plus aria-hidden="true" size={14} />
              <span>{t('todo.sub_issues_short', '子 Issue')}</span>
            </ControlButton>
          ) : null}
        </div>
      </div>
      <div className="desktop-issue-description-card-body">{children}</div>
    </section>
  )
}
