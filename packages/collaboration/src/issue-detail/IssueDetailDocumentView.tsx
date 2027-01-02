import { ChildIssueStatus } from './ChildIssueStatus'
import { IssueWorkbenchPanel } from '../project-workbench/IssueWorkbenchPanel'
import { WaitingForPersonIcon } from '../issue-card/CollaborationIssueCard'
import { pendingIssueReplyRecipients } from '../issueParticipation'
import { useContext } from 'react'
import { IssueDescriptionLoadContext, IssueDescriptionLoadNotice } from './IssueDescriptionLoad'
import { Button as ControlButton } from '../markdown/Button'
import { Textarea as ControlTextarea } from '../controls/Textarea'
import { CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from '../controls/Collapsible'
import { runnerEnvironmentError } from '../execution-environment/runnerEnvironmentError'
import { IssueDetailMetadata } from './IssueDetailMetadata'
import { IssueDetailWorkSummary } from './IssueDetailWorkSummary'
import { IssueHierarchySummary } from './IssueHierarchySummary'
import { IssueAssigneeSaveError } from './useIssueAssigneeController'
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  Link2,
  LockKeyhole,
  Plus,
  Tag,
  Waypoints,
  X,
} from 'lucide-react'
import { IssueDetailCollaboratorPicker, IssueStatusHistoryList } from './index'
import { stripLocalFileUrlsFromClipboardText } from './clipboardText'
import { IssueSaveButton } from './IssueSaveButton'
import { localizeStandardStatusName } from '../i18n'
import { taskDeviceLabel } from './taskBindingPresentation'
import { cn, columnDotClasses, memberNameById } from './issueEditorSupport'
import { compareIssueTimestamps, formatIssueTimestamp } from './issueTimestamp'
import { IssueResumeAction } from './IssueResumeAction'
import { IssueCoordinationActions } from './IssueCoordinationActions'
import { IssueDetailDescriptionSection } from './IssueDetailDescriptionSection'
import { IssueTitleField, TodoAttachmentSection } from './IssueEditorControls'
import type { IssueDetailViewModel } from './IssueDetailMainView'
import { Tooltip } from '../controls/Tooltip'
export function IssueDetailDocumentView({ model }: { model: IssueDetailViewModel }) {
  const descriptionLoad = useContext(IssueDescriptionLoadContext)
  const {
    props,
    editorPort,
    extensions,
    t,
    showChildren,
    showAssignee,
    editProps,
    isCreate,
    createModal,
    editable,
    workspacePanel,
    readFirst,
    item,
    isAITableEdit,
    project,
    fieldSaves,
    editingContent,
    title,
    description,
    setTitle,
    setDescription,
    deliveries,
    collaborators,
    projectMembers,
    openDelivery,
    setInlinePreviewAttachmentIds,
    addingCollaborator,
    setAddingCollaborator,
    collaboratorAvailabilityId,
    collaboratorEditingSupported,
    canEditCollaborators,
    collaboratorAvailabilityNote,
    collaboratorBusy,
    collaboratorError,
    setCollaboratorError,
    attachmentBusy,
    attachmentError,
    downloadingAttachmentId,
    descriptionExpanded,
    setDescriptionExpanded,
    saveError,
    descriptionDirty,
    savingDescription,
    titleInvalid,
    titleErrorId,
    saveTitle,
    assignmentChainOpen,
    setAssignmentChainOpen,
    setAssignmentChainTrigger,
    detailScrollRef,
    titleRef,
    descriptionWidget,
    descriptionOverflowing,
    descriptionId,
    repeatedDescriptionHeading,
    descriptionCanExpand,
    beginContentEditing,
    allAttachments,
    effectiveTasks,
    visibleAttachments,
    parentItem,
    childItems,
    creator,
    pendingAttachmentRows,
    readPendingAttachment,
    saveDetails,
    cancelContentEditing,
    removeCollaborator,
    stageFiles,
    removePendingFile,
    addAttachments,
    pasteAttachments,
    openAttachment,
    downloadAttachment,
    removeAttachment,
    activityView,
    twoColumn,
    assigneeSelect,
    notificationSaveLabels,
    scheduleRangeControl,
    statusChip,
    statusHistoryTrigger,
    priorityChip,
    tagControls,
    parentChip,
    propChips,
    resourceParticipants,
    collaboratorPickerProps,
    completedChildCount,
    fullScreenReadingColumn,
    fullScreenSectionPadding,
    milestonePicker,
  } = model
  const loadNotice = descriptionLoad?.issueId === item?.id ? descriptionLoad : null
  const draftForm = props.mode === 'create' ? props.draftForm : undefined
  const showStandaloneTags = !twoColumn && (!draftForm || Boolean(project))
  const showInlineCreateTags = isCreate && showStandaloneTags && !draftForm?.propertiesDisclosure
  const replyRecipients = item ? pendingIssueReplyRecipients(item) : []
  const coordinationPanel = editProps &&
    item?.coordination &&
    (item.coordination.canCoordinate || item.coordination.waitingForMembers) &&
    editorPort.issues.submitRound &&
    editorPort.issues.decideRound && (
      <IssueCoordinationActions
        key={JSON.stringify([item.id, item.coordination.dispatchId, item.coordination.roundId])}
        issue={item}
        round={item.coordination}
        submitRound={editorPort.issues.submitRound}
        decideRound={editorPort.issues.decideRound}
        t={t}
        refresh={async () => editProps.onUpdated(await editorPort.issues.get(item.id))}
      />
    )
  const saveNotice = !saveError && !fieldSaves.error ? (
    fieldSaves.assignmentCancelled && (
      <p role="status" className="mt-2 text-xs text-text-secondary" data-testid="issue-assignment-cancelled">
        {t('todo.assignment_cancelled')}
      </p>
    )
  ) : (
    <p
      role="alert"
      data-testid="cloud-todo-save-error"
      className={workspacePanel ? 'desktop-issue-save-error' : 'mt-2 text-xs text-destructive'}
    >
      {workspacePanel ? <AlertCircle size={16} aria-hidden="true" /> : null}
      <span className="flex-1">
        {saveError ??
          runnerEnvironmentError(fieldSaves.error, t) ??
          (fieldSaves.error instanceof IssueAssigneeSaveError
            ? fieldSaves.error.message
            : fieldSaves.error instanceof Error &&
                fieldSaves.error.name === 'RunnerSelectionCancelled'
              ? t('workbench.runner_selection_cancelled', '已取消执行配置选择')
              : t('todo.save_issue_failed', '保存任务失败'))}
      </span>
      {fieldSaves.canRetry ? (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="cloud-todo-field-retry"
          onClick={fieldSaves.retry}
          className="ml-2 underline"
        >
          {t('todo.milestone_retry', '重试')}
        </ControlButton>
      ) : null}
    </p>
  )
  const displayCreator = creator && creator !== '—' ? creator : null
  const descriptionTimestamp = (() => {
    if (!item) return null
    const updatedFormatted = item.updated_at ? formatIssueTimestamp(item.updated_at) : '--'
    const createdFormatted = item.created_at ? formatIssueTimestamp(item.created_at) : '--'
    if (
      updatedFormatted !== '--' &&
      (createdFormatted === '--' || compareIssueTimestamps(item.updated_at, item.created_at) !== 0)
    ) {
      return {
        at: item.updated_at,
        label: t('todo.issue_updated_at', '更新于 {{time}}', {
          time: updatedFormatted,
        }),
      }
    }
    if (createdFormatted !== '--') {
      return {
        at: item.created_at,
        label: t('todo.issue_created_at_inline', '创建于 {{time}}', {
          time: createdFormatted,
        }),
      }
    }
    return null
  })()
  const descriptionSectionBody = (
    <>
      {loadNotice ? (
        <IssueDescriptionLoadNotice
          className="task-detail-workspace-description flex items-center gap-3 text-sm text-text-secondary"
          translate={t}
          retry={loadNotice.retry}
          desktop={workspacePanel}
        />
      ) : null}
      {!loadNotice?.bodyMissing && !isAITableEdit ? (
        <div
          onClick={event => {
            if (event.target instanceof Element && event.target.closest('button, a')) {
              return
            }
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
                  readFirst && !editingContent
                    ? 'task-detail-description-readonly desktop-issue-description-preview'
                    : 'w-full resize-y rounded-lg border border-border bg-transparent p-3 text-sm text-text-primary outline-none focus:border-text-muted',
                  !isCreate && !(readFirst && !editingContent) && 'min-h-[240px]'
                )}
              />
            )}
          </div>
          {!readFirst || editingContent || descriptionCanExpand || descriptionExpanded ? (
            <div className={cn('task-detail-desc-footer', isCreate && 'mt-1.5')}>
              {twoColumn && !editingContent && (descriptionCanExpand || descriptionExpanded) ? (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="issue-description-toggle"
                  aria-expanded={descriptionExpanded}
                  aria-controls={descriptionId}
                  onClick={event => {
                    const card = descriptionExpanded
                      ? event.currentTarget.closest('.desktop-issue-description-card')
                      : null
                    const scroller = card?.closest('.task-detail-left')
                    setDescriptionExpanded(current => !current)
                    if (
                      card &&
                      scroller &&
                      card.getBoundingClientRect().top < scroller.getBoundingClientRect().top
                    ) {
                      card.scrollIntoView({
                        block: 'start',
                        behavior: 'instant',
                      })
                    }
                  }}
                  className="task-detail-desc-toggle"
                >
                  <span>
                    {descriptionExpanded
                      ? t('todo.collapse', '收起')
                      : t('todo.expand_description', '展开全文')}
                  </span>
                  <ChevronDown
                    className={cn(
                      'h-3.5 w-3.5 transition-transform',
                      descriptionExpanded && 'rotate-180'
                    )}
                  />
                </ControlButton>
              ) : null}
              <p
                className={cn(
                  'text-xs text-text-secondary',
                  twoColumn && !workspacePanel && 'hidden',
                  workspacePanel && 'task-detail-desc-hint'
                )}
              >
                {t('todo.issue_markdown_hint')}
              </p>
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
    </>
  )
  return (
    <div
      ref={twoColumn ? detailScrollRef : undefined}
      data-testid={twoColumn ? 'cloud-todo-detail-scroll' : undefined}
      className={cn(
        'pb-6 pt-2.5',
        twoColumn
          ? 'task-detail-left md:min-h-0'
          : draftForm?.renderParticipants
            ? 'min-w-0'
            : isCreate
              ? fullScreenSectionPadding
              : 'px-14',
        workspacePanel && 'task-detail-workspace-panel'
      )}
    >
      <div
        data-testid={isCreate ? 'cloud-todo-create-content' : 'cloud-todo-detail-content'}
        className={cn(twoColumn && 'task-detail-left-inner', fullScreenReadingColumn)}
      >
        {twoColumn && item && !workspacePanel ? (
          <div className="task-detail-id-row">
            <span>{item.id}</span>
            <span>·</span>
            <span>
              {t('todo.created_at_short', undefined, {
                date: item.created_at.slice(5, 10),
              })}
            </span>
            {item.automation ? (
              <>
                <span>·</span>
                <span data-testid="cloud-todo-automation-source">
                  {t('todo.automation_source')} ·{' '}
                  {item.automation.trigger === 'manual'
                    ? t('todo.manual_trigger', '手动触发')
                    : t('todo.scheduled_trigger', '定时触发')}
                </span>
              </>
            ) : null}
          </div>
        ) : null}
        <div
          className="task-detail-title-properties space-y-2"
          data-testid="issue-title-properties"
        >
          <div className="min-w-0 flex-1">
            <IssueTitleField
              ref={titleRef}
              data-testid={
                draftForm?.titleTestId ??
                (isCreate ? 'cloud-todo-title' : 'cloud-todo-detail-title')
              }
              aria-label={t('todo.issue_title', '任务标题')}
              aria-invalid={titleInvalid || undefined}
              aria-describedby={titleInvalid ? titleErrorId : undefined}
              autoFocus={isCreate && !createModal}
              value={title}
              onChange={event => setTitle(event.target.value)}
              onBlur={() => void saveTitle()}
              onKeyDown={event => {
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229
                ) {
                  event.preventDefault()
                  if (draftForm) void model.submitCreate()
                  else void saveTitle()
                }
              }}
              readOnly={!editable}
              placeholder={t('todo.issue_title_placeholder', '目标或事项标题')}
              className={cn(
                twoColumn ? 'task-detail-title' : 'py-1.5 text-heading-lg',
                isCreate && 'min-h-0 px-0 md:min-h-0',
                readFirst && !editingContent && 'task-detail-content-readonly',
                readFirst && editable && !editingContent && 'task-detail-content-clickable'
              )}
            />
            {titleInvalid ? (
              <p
                id={titleErrorId}
                data-testid="issue-title-error"
                role="alert"
                className="mt-2 text-sm text-destructive"
              >
                {t('todo.title_required', '请输入事项标题')}
              </p>
            ) : null}
          </div>
          {workspacePanel && item ? (
            <>
              <IssueDetailMetadata model={model} />
              {item.execution_state === 'waiting_approval' ? (
                <dl className="task-detail-property-grid">
                  <div className="task-detail-property">
                    <dt>{t('todo.execution_status')}</dt>
                    <dd className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1.5">
                        <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        {t('activity.queue_state_pending_approval')}
                      </span>
                      {extensions?.executionApprovalTargetRef ? (
                        <div ref={extensions.executionApprovalTargetRef} className="empty:hidden" />
                      ) : null}
                    </dd>
                  </div>
                </dl>
              ) : null}
            </>
          ) : !isCreate ? (
            milestonePicker
          ) : null}
        </div>
        {!workspacePanel && !draftForm?.propertiesDisclosure ? (
          <div
            className={cn(
              'flex flex-wrap items-center gap-2',
              twoColumn ? 'task-detail-pill-row' : 'mt-3'
            )}
          >
            {twoColumn &&
            (!readFirst || editingContent || descriptionOverflowing || descriptionExpanded) ? (
              <>
                {statusChip}
                {statusHistoryTrigger}
                {priorityChip}
                {tagControls}
              </>
            ) : (
              <>
                {propChips}
                {isCreate ? milestonePicker : null}
                {showInlineCreateTags ? tagControls : null}
              </>
            )}
          </div>
        ) : null}

        {showStandaloneTags && !showInlineCreateTags ? (
          <div className="mt-2.5 flex items-center gap-2">
            <span className="flex shrink-0 select-none items-center gap-1.5 text-xs text-text-secondary">
              <Tag className="h-3.5 w-3.5" />
              {t('todo.project_tags', '标签')}
            </span>
            {tagControls}
          </div>
        ) : null}

        {twoColumn && !workspacePanel ? (
          <div className="task-detail-meta-line">
            {parentChip}
            {showAssignee ? (
              <span className="task-detail-meta-item relative cursor-pointer">
                {assigneeSelect}
                {item?.assignment_history?.length ? (
                  <ControlButton
                    variant="unstyled"
                    ref={setAssignmentChainTrigger}
                    type="button"
                    data-testid="cloud-todo-assignment-chain-trigger"
                    aria-label={t('todo.assignment_chain_trigger', '查看指派详情')}
                    aria-expanded={assignmentChainOpen}
                    onClick={() => setAssignmentChainOpen(current => !current)}
                    className="relative z-10 flex h-4 w-4 shrink-0 items-center justify-center rounded text-text-secondary transition hover:bg-muted hover:text-text-primary"
                  >
                    <Waypoints className="h-3.5 w-3.5" />
                  </ControlButton>
                ) : null}
              </span>
            ) : null}
            {scheduleRangeControl('task-detail-meta-item relative cursor-pointer')}
          </div>
        ) : null}

        {workspacePanel && !editable ? (
          <p className="desktop-issue-readonly">
            <LockKeyhole size={14} aria-hidden="true" />
            {t('todo.issue_readonly', '此事项为只读')}
          </p>
        ) : null}
        {workspacePanel && saveNotice}
        {item?.status === 'in_review' &&
          item.execution_state === 'succeeded' &&
          item.assignee_agent_id &&
          !item.current_delivery_id &&
          !deliveries.length && (
            <p
              role="status"
              data-testid="issue-review-no-delivery"
              className="py-1 text-sm text-text-secondary"
            >
              {t('todo.review_no_delivery')}
            </p>
          )}
        {model.notice && (
          <p role="status" className="truncate py-1 text-sm text-text-secondary">
            {model.notice}
          </p>
        )}
        {replyRecipients.length > 0 && (
          <p role="status" className="flex items-center gap-1.5 py-1 text-sm text-text-secondary">
            <WaitingForPersonIcon />
            {t('todo.round_waiting_for_reply', undefined, {
              name: replyRecipients
                .map(person => person.name)
                .join(t('todo.round_recipient_separator')),
            })}
          </p>
        )}
        {editProps && editable && item?.coordination?.canResume && item.assignee_group_id && (
          <IssueResumeAction
            key={JSON.stringify([item.id, item.coordination.dispatchId, item.coordination.roundId])}
            round={item.coordination}
            t={t}
            onResume={async dispatchId => {
              const updated = await editorPort.issues.update(item.id, {
                version: item.version,
                assignee_group_id: item.assignee_group_id,
                resume_dispatch_id: dispatchId,
              })
              editProps.onUpdated(updated)
            }}
          />
        )}
        {workspacePanel ? (
          <IssueDetailWorkSummary model={model} coordination={coordinationPanel} />
        ) : null}
        {draftForm?.beforeDescription}
        {props.detailActions}
        {workspacePanel && !isAITableEdit ? (
          <IssueDetailDescriptionSection
            t={t}
            displayCreator={item ? displayCreator : null}
            descriptionTimestamp={descriptionTimestamp}
            editable={editable}
            readFirst={readFirst}
            editingContent={editingContent}
            bodyMissing={Boolean(loadNotice?.bodyMissing)}
            canUploadAttachments={editorPort.attachments.canUpload !== false}
            attachmentBusy={attachmentBusy}
            onBeginEdit={() => beginContentEditing('description')}
            onAddAttachments={files => void addAttachments(files)}
            onAddChild={editProps?.onAddChild}
            linkChild={model.linkChild}
          >
            {descriptionSectionBody}
          </IssueDetailDescriptionSection>
        ) : (
          descriptionSectionBody
        )}
        {item?.cloud_project_id && item.can_view_detail !== false && !item.invited_only && (
          <IssueWorkbenchPanel issueId={item.id} projectId={String(item.cloud_project_id)} />
        )}
        {draftForm?.propertiesDisclosure ? (
          <CollapsibleRoot className="min-w-0">
            <CollapsibleTrigger
              data-testid={draftForm.propertiesDisclosure.testId}
              className="flex min-h-11 items-center gap-1 rounded-md text-sm text-text-secondary hover:text-text-primary md:min-h-8"
            >
              {draftForm.propertiesDisclosure.label}
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="flex flex-wrap items-center gap-2 py-2">
                {propChips}
                {milestonePicker}
              </div>
            </CollapsiblePanel>
          </CollapsibleRoot>
        ) : null}
        {draftForm?.afterDescription}
        {!workspacePanel && item && props.onOpenRelatedIssue ? (
          <IssueHierarchySummary
            parentItem={parentItem}
            project={project}
            childItems={childItems}
            childProgress={model.childProgress}
            linkChild={model.linkChild}
            unlinkChild={model.unlinkChild}
            onOpen={props.onOpenRelatedIssue}
            onAddChild={editable ? editProps?.onAddChild : undefined}
            translate={t}
          />
        ) : !workspacePanel && item && parentItem && props.onOpenChildTask ? (
          <IssueHierarchySummary
            parentItem={parentItem}
            childItems={[]}
            childProgress={model.childProgress}
            onOpen={props.onOpenChildTask}
            translate={t}
          />
        ) : null}
        {!workspacePanel && saveNotice}
        {workspacePanel &&
        item &&
        (visibleAttachments.length > 0 ||
          attachmentError ||
          (editingContent && editorPort.attachments.canUpload !== false)) ? (
          <section
            className="task-detail-context-attachments"
            data-testid={
              item.cloud_project_id
                ? 'cloud-todo-attachment-footer'
                : 'independent-issue-attachments'
            }
          >
            <TodoAttachmentSection
              attachments={visibleAttachments}
              busy={attachmentBusy}
              error={attachmentError}
              editable={editable && editingContent && editorPort.attachments.canUpload !== false}
              compactRail
              openTestId={
                item.cloud_project_id ? undefined : id => `independent-issue-attachment-${id}`
              }
              openLabel={
                extensions?.openAttachment
                  ? undefined
                  : name => t('todo.download_name', '下载 {{name}}', { name })
              }
              totalCount={visibleAttachments.length}
              downloadingId={downloadingAttachmentId}
              onAdd={addAttachments}
              onReadPreview={editorPort.attachments.read}
              onOpen={openAttachment}
              onDownload={extensions?.openAttachment ? downloadAttachment : undefined}
              onRemove={removeAttachment}
              translate={t}
            />
          </section>
        ) : null}

        {!workspacePanel ? coordinationPanel : null}
        {twoColumn && item && editProps?.project?.task_provider !== 'dingtalk_aitable'
          ? (activityView ?? (
              <section
                data-testid="cloud-todo-detail-activity-rail-empty"
                className="task-detail-comments"
              >
                <header className="task-detail-comments-head">
                  <span className="font-semibold text-text-primary">
                    {t('todo.activity', '动态')}
                  </span>
                </header>
                <div className="task-detail-comments-list text-sm text-text-secondary">
                  {workspacePanel &&
                    item.status_history?.map((entry, index) => (
                      <div
                        key={`${entry.at}-${index}`}
                        data-testid={`cloud-task-status-event-${index}`}
                        className="border-b border-border/60 px-3 py-3"
                      >
                        <IssueStatusHistoryList
                          entries={[entry]}
                          startIndex={index}
                          memberName={userId => memberNameById(projectMembers, userId)}
                          labels={{
                            system: t('todo.status_history_system', '系统/机器人'),
                            unset: t('todo.status_history_unset', '未设置'),
                            initial: t('todo.status_history_initial', '初始状态'),
                            statusName: (id, name) => localizeStandardStatusName(id, name, t),
                            accept: t('todo.status_action_accept', '验收'),
                            action: trigger => t(`todo.status_action_${trigger}`, trigger),
                          }}
                        />
                      </div>
                    ))}
                  {t('todo.activity_unavailable', '动态服务当前不可用')}
                </div>
              </section>
            ))
          : null}

        {isAITableEdit && item && editProps?.project
          ? (extensions?.renderAITableFields?.({
              project: editProps.project,
              item,
            }) ?? null)
          : null}

        {!twoColumn && !draftForm ? (
          <div className="mt-5">
            <TodoAttachmentSection
              attachments={isCreate ? pendingAttachmentRows : visibleAttachments}
              busy={attachmentBusy}
              error={attachmentError}
              editable={editable}
              totalCount={isCreate ? pendingAttachmentRows.length : allAttachments.length}
              downloadingId={downloadingAttachmentId}
              onAdd={isCreate ? stageFiles : addAttachments}
              onReadPreview={isCreate ? readPendingAttachment : editorPort.attachments.read}
              onOpen={isCreate ? undefined : openAttachment}
              onDownload={!isCreate && extensions?.openAttachment ? downloadAttachment : undefined}
              onRemove={isCreate ? removePendingFile : removeAttachment}
              translate={t}
            />
          </div>
        ) : null}

        {item && (
          <>
            {!twoColumn && showChildren && !props.onOpenRelatedIssue ? (
              <section className="mt-7" data-testid="cloud-todo-children">
                <div className="mb-3 flex items-center gap-2 text-sm font-medium text-text-secondary">
                  <h3 className="text-sm font-medium text-text-secondary">
                    {t('todo.sub_issues', '子任务')}
                  </h3>
                  <span className="ml-2 text-xs font-normal text-text-secondary">
                    {twoColumn && childItems.length > 0
                      ? `${completedChildCount}/${childItems.length}`
                      : childItems.length}
                  </span>
                  {editable && editProps?.onAddChild ? (
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      data-testid="cloud-todo-detail-add-child"
                      onClick={editProps.onAddChild}
                      className="ml-auto flex items-center gap-1 rounded-md px-2 py-1 text-xs text-text-secondary transition hover:bg-muted hover:text-text-primary"
                    >
                      <Plus className="h-3 w-3" /> {t('todo.create_sub_issue', '新建子任务')}
                    </ControlButton>
                  ) : null}
                </div>
                {twoColumn && childItems.length > 0 ? (
                  <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-text-primary transition-all"
                      style={{
                        width: `${(completedChildCount / childItems.length) * 100}%`,
                      }}
                    />
                  </div>
                ) : null}
                {childItems.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border px-3 py-3 text-center text-sm text-text-secondary">
                    {t('todo.no_sub_issues', '暂无子任务')}
                  </p>
                ) : (
                  <div>
                    {childItems.map(child => (
                      <div
                        key={child.id}
                        className="mb-2 flex items-center gap-2.5 rounded-lg border border-border px-3 py-2.5 text-sm transition-colors hover:bg-muted"
                      >
                        <span
                          className={cn(
                            'h-1.5 w-1.5 shrink-0 rounded-full',
                            columnDotClasses[child.status]
                          )}
                        />
                        <span className="shrink-0 font-mono text-xs text-text-secondary">
                          {child.id}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{child.title}</span>
                        <span className="shrink-0 text-xs text-text-secondary">
                          <ChildIssueStatus child={child} project={project} translate={t} />
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            ) : null}
            {!twoColumn ? (
              <section className="mt-7" data-testid="cloud-todo-collaborators">
                <div className="flex h-8 items-center">
                  <h3 className="text-sm font-semibold">{t('todo.collaborators', '参与者')}</h3>
                  <span className="ml-2 text-xs font-normal text-text-secondary">
                    {collaborators.length + (item.resource_participants?.length ?? 0)}
                  </span>
                  {editable ? (
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      data-testid="cloud-todo-add-collaborator"
                      disabled={!collaboratorEditingSupported}
                      aria-describedby={
                        !collaboratorEditingSupported ? collaboratorAvailabilityId : undefined
                      }
                      onClick={() => {
                        setAddingCollaborator(current => !current)
                        setCollaboratorError(null)
                      }}
                      className="ml-auto flex h-7 items-center gap-1 rounded-md px-2 text-xs text-text-secondary transition hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Plus className="h-3 w-3" />
                      {t('todo.add_collaborator', '添加参与者')}
                    </ControlButton>
                  ) : null}
                </div>
                {collaboratorAvailabilityNote}
                {canEditCollaborators && addingCollaborator && (
                  <IssueDetailCollaboratorPicker {...collaboratorPickerProps} className="mt-2" />
                )}
                {resourceParticipants}
                {collaborators.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-border px-3 py-4 text-center text-xs text-text-secondary">
                    {t('todo.no_collaborators', '暂无参与者')}
                  </p>
                ) : (
                  <div className="mt-1">
                    {collaborators.map(collaborator => (
                      <div
                        key={collaborator.id}
                        className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors hover:bg-muted/60"
                      >
                        <span className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-text-secondary">
                          {collaborator.user_name.slice(0, 1).toUpperCase()}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{collaborator.user_name}</span>
                        {collaborator.source !== 'manual' && (
                          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-text-secondary">
                            {t('todo.auto_joined', '自动加入')}
                          </span>
                        )}
                        {canEditCollaborators ? (
                          <ControlButton
                            variant="unstyled"
                            type="button"
                            aria-label={t('todo.remove_collaborator', '移除参与者 {{name}}', {
                              name: collaborator.user_name,
                            })}
                            disabled={collaboratorBusy}
                            onClick={() => void removeCollaborator(collaborator)}
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-text-secondary transition hover:bg-background hover:text-text-primary disabled:opacity-40"
                          >
                            <X className="h-3.5 w-3.5" />
                          </ControlButton>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
                {collaboratorError && (
                  <p className="mt-2 text-xs text-destructive">{collaboratorError}</p>
                )}
              </section>
            ) : null}
            {!twoColumn ? (
              <>
                <section className="mt-7">
                  <h3 className="flex h-8 items-center text-sm font-semibold">
                    {t('todo.execution_history', '执行记录')}
                  </h3>
                  {effectiveTasks.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-border px-3 py-4 text-center text-xs text-text-secondary">
                      {t('todo.no_local_task', '尚未关联本地任务')}
                    </p>
                  ) : (
                    <div className="mt-1">
                      {effectiveTasks.map(task => (
                        <div
                          key={task.id}
                          className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs transition-colors hover:bg-muted/60"
                        >
                          <Link2 className="h-4 w-4 shrink-0 text-text-muted" />
                          <Tooltip
                            label={(task.task_title || task.task_id) ?? ''}
                            onlyWhenTruncated="not-full"
                          >
                            <span className="min-w-0 flex-1 truncate">
                              {task.task_title || task.task_id}
                            </span>
                          </Tooltip>
                          <span className="shrink-0 text-text-secondary">
                            {taskDeviceLabel(task, props.deviceNamesById)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
                <section className="mt-7">
                  <h3 className="flex h-8 items-center text-sm font-semibold">
                    {t('todo.deliveries', '交付')}
                  </h3>
                  <div className="mt-1 space-y-1">
                    {deliveries.map(delivery => (
                      <ControlButton
                        variant="unstyled"
                        key={delivery.id}
                        type="button"
                        onClick={() => void openDelivery(delivery.id)}
                        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2.5 text-left text-xs transition-colors hover:bg-muted/60"
                      >
                        <FileText className="h-4 w-4 shrink-0 text-text-muted" />
                        <span>
                          {t('todo.attachment_count', '{{count}} 个附件', {
                            count: delivery.assets.length,
                          })}
                        </span>
                        <span className="ml-auto shrink-0 text-text-secondary">
                          {delivery.delivered_at?.slice(0, 10)}
                        </span>
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                      </ControlButton>
                    ))}
                  </div>
                </section>
              </>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}
