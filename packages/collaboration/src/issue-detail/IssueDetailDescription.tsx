import { useContext } from 'react'
import { ChevronDown, GitBranchPlus, Paperclip, Pencil } from 'lucide-react'
import { Button as ControlButton } from '../markdown/Button'
import { Textarea as ControlTextarea } from '../controls/Textarea'
import { IssueDescriptionLoadContext, IssueDescriptionLoadNotice } from './IssueDescriptionLoad'
import { IssueSaveButton } from './IssueSaveButton'
import { stripLocalFileUrlsFromClipboardText } from './clipboardText'
import { cn } from './issueEditorSupport'
import type { IssueDetailViewModel } from './IssueDetailMainView'

export function IssueDetailDescription({
  model,
  openAttachmentPicker,
  addChild,
}: {
  model: IssueDetailViewModel
  openAttachmentPicker?: () => void
  addChild?: () => void
}) {
  const descriptionLoad = useContext(IssueDescriptionLoadContext)
  const {
    props,
    item,
    t,
    extensions,
    editorPort,
    isCreate,
    isAITableEdit,
    editable,
    attachmentBusy,
    childItems,
    workspacePanel,
    twoColumn,
    readFirst,
    editingContent,
    description,
    setDescription,
    beginContentEditing,
    setInlinePreviewAttachmentIds,
    pasteAttachments,
    descriptionExpanded,
    setDescriptionExpanded,
    descriptionCanExpand,
    descriptionId,
    descriptionWidget,
    repeatedDescriptionHeading,
    descriptionOverflowing,
    savingDescription,
    descriptionDirty,
    notificationSaveLabels,
    saveDetails,
    cancelContentEditing,
  } = model
  const loadNotice = descriptionLoad?.issueId === item?.id ? descriptionLoad : null
  const draftForm = props.mode === 'create' ? props.draftForm : undefined
  const showBody = !loadNotice?.bodyMissing && !isAITableEdit
  const showEdit = workspacePanel && showBody && editable && !editingContent
  const createChild =
    props.onOpenRelatedIssue && childItems.some(child => child.can_view_detail !== false)
      ? undefined
      : addChild
  const showDisclosure =
    twoColumn && !editingContent && (descriptionCanExpand || descriptionExpanded)
  const showHint = workspacePanel ? editingContent : !twoColumn
  if (!showBody && !loadNotice) return null

  return (
    <section
      className={workspacePanel ? 'task-detail-description-section' : 'contents'}
      aria-labelledby={workspacePanel ? `${descriptionId}-heading` : undefined}
    >
      {workspacePanel ? (
        <div className="task-detail-workspace-section-head task-detail-description-heading">
          <h3 id={`${descriptionId}-heading`} className="task-detail-workspace-section-title">
            {t('todo.issue_description_heading')}
          </h3>
          {showEdit || openAttachmentPicker || createChild ? (
            <div className="task-detail-description-actions">
              {showEdit ? (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  className="task-detail-workspace-ghost-action min-h-11 min-w-11 justify-center rounded-md text-text-secondary hover:bg-muted hover:text-text-primary md:min-h-8 md:min-w-8"
                  data-testid="issue-description-edit"
                  aria-label={t('todo.edit_description')}
                  title={t('todo.edit_description')}
                  onClick={() => beginContentEditing('description')}
                >
                  <Pencil aria-hidden="true" size={14} />
                </ControlButton>
              ) : null}
              {openAttachmentPicker ? (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  className="task-detail-description-icon"
                  data-testid="issue-add-attachment"
                  aria-label={t('todo.add_attachment')}
                  title={t('todo.add_attachment')}
                  disabled={attachmentBusy}
                  onClick={openAttachmentPicker}
                >
                  <Paperclip aria-hidden="true" size={14} />
                </ControlButton>
              ) : null}
              {createChild ? (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  className="task-detail-description-icon"
                  data-testid="issue-add-child"
                  aria-label={t('todo.parent_board_add_child')}
                  title={t('todo.parent_board_add_child')}
                  onClick={createChild}
                >
                  <GitBranchPlus aria-hidden="true" size={14} />
                </ControlButton>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {loadNotice ? (
        <IssueDescriptionLoadNotice
          className="task-detail-workspace-description flex items-center gap-3 text-sm text-text-secondary"
          translate={t}
          retry={loadNotice.retry}
        />
      ) : null}
      {showBody ? (
        <div
          onClick={event => {
            if (event.target instanceof Element && event.target.closest('button, a')) {
              return
            }
            const selection = event.currentTarget.ownerDocument.getSelection()
            if (selection && !selection.isCollapsed) return
            beginContentEditing('description')
          }}
          className={cn(
            !twoColumn && 'mt-3',
            !twoColumn && !isCreate && 'min-h-[240px]',
            workspacePanel && 'task-detail-workspace-description',
            readFirst && !editingContent && 'task-detail-content-readonly',
            readFirst && editable && !editingContent && 'task-detail-content-clickable'
          )}
        >
          <div
            id={descriptionId}
            ref={workspacePanel ? descriptionWidget.ref : undefined}
            data-repeated-heading={repeatedDescriptionHeading || undefined}
            data-overflowing={descriptionOverflowing ? 'true' : 'false'}
            className={cn(
              isCreate && 'task-detail-create-description',
              twoColumn && 'task-detail-desc',
              twoColumn && !editingContent && !descriptionExpanded && 'is-collapsed'
            )}
          >
            {extensions?.renderDescriptionEditor?.({
              testId: draftForm?.descriptionTestId,
              value: description,
              editable: editable && (!readFirst || editingContent),
              placeholder: t(
                editable ? 'todo.issue_description_placeholder' : 'todo.no_issue_description'
              ),
              onChange: setDescription,
              onPasteFiles: pasteAttachments,
              readAttachment: attachmentId => editorPort.attachments.read(attachmentId),
              onInlineAttachmentIdsChange: attachmentIds =>
                setInlinePreviewAttachmentIds(new Set(attachmentIds)),
            }) ?? (
              <ControlTextarea
                data-testid={draftForm?.descriptionTestId ?? 'cloud-todo-detail-description'}
                aria-label={t('todo.issue_description', '任务描述')}
                value={description}
                placeholder={t(
                  editable ? 'todo.issue_description_placeholder' : 'todo.no_issue_description'
                )}
                onChange={event => setDescription(event.target.value)}
                readOnly={!editable || (readFirst && !editingContent)}
                onPaste={event => {
                  if (!editable || draftForm) return
                  const files = Array.from(event.clipboardData.files)
                  if (files.length === 0) return
                  const pastedText = stripLocalFileUrlsFromClipboardText(
                    event.clipboardData.getData('text/plain')
                  )
                  event.preventDefault()
                  if (pastedText) {
                    const target = event.currentTarget
                    target.setRangeText(
                      pastedText,
                      target.selectionStart,
                      target.selectionEnd,
                      'end'
                    )
                    setDescription(target.value)
                  }
                  void pasteAttachments(files)
                }}
                className={cn(
                  'w-full resize-y rounded-lg border border-border bg-transparent p-3 text-sm text-text-primary outline-none focus:border-text-muted',
                  !isCreate && 'min-h-[240px]',
                  readFirst && !editingContent && 'task-detail-description-readonly'
                )}
              />
            )}
          </div>
          {showDisclosure || showHint || (workspacePanel && editingContent) ? (
            <div className={cn('task-detail-desc-footer', isCreate && 'mt-1.5')}>
              {showDisclosure ? (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="issue-description-toggle"
                  aria-expanded={descriptionExpanded}
                  aria-controls={descriptionId}
                  onClick={() => setDescriptionExpanded(current => !current)}
                  className="task-detail-desc-toggle"
                >
                  <span>
                    {descriptionExpanded
                      ? t('todo.collapse', '收起')
                      : workspacePanel
                        ? t('todo.issue_read_full_description')
                        : t('todo.expand_description', '展开描述')}
                  </span>
                  <ChevronDown
                    aria-hidden="true"
                    className={cn(
                      'h-3.5 w-3.5 transition-transform',
                      descriptionExpanded && 'rotate-180'
                    )}
                  />
                </ControlButton>
              ) : null}
              {showHint ? (
                <p
                  className={cn(
                    'text-xs text-text-secondary',
                    workspacePanel && 'task-detail-desc-hint'
                  )}
                >
                  {t('todo.issue_markdown_hint')}
                </p>
              ) : null}
              {workspacePanel && editingContent ? (
                <span
                  className="task-detail-desc-actions"
                  onClick={event => event.stopPropagation()}
                >
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid="cloud-todo-cancel-content-edit"
                    disabled={savingDescription}
                    onClick={cancelContentEditing}
                  >
                    {t('common.cancel', '取消')}
                  </ControlButton>
                  <IssueSaveButton
                    testId="cloud-todo-save"
                    className="task-detail-assignment-save"
                    saving={savingDescription}
                    notificationAvailable={false}
                    labels={notificationSaveLabels}
                    disabled={!descriptionDirty || savingDescription}
                    onSave={saveDetails}
                  >
                    {savingDescription ? t('todo.saving', '保存中…') : t('common.save', '保存')}
                  </IssueSaveButton>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
