import type { ReactNode } from 'react'
import { SelectField } from '../controls/SelectField'
import { Button as ControlButton } from '../markdown/Button'
import { Tooltip } from '../controls/Tooltip'
import { CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from '../controls/Collapsible'
import { persistIssueDetailFields } from './persistIssueDetailFields'
import { runnerEnvironmentError } from '../execution-environment/runnerEnvironmentError'
import { IssueHierarchySummary } from './IssueHierarchySummary'
import { IssueAssigneeSaveError } from './useIssueAssigneeController'
import {
  Bot,
  ChevronDown,
  ChevronRight,
  FileText,
  History,
  Eye,
  Link2,
  Plus,
  Tag,
  Waypoints,
  X,
} from 'lucide-react'
import { IssueDetailCollaboratorPicker } from './index'
import { IssuePropertyRow as RailProp } from './IssuePropertyRow'
import { ExecutionConfigurationNotice } from '../runtime-profile/ExecutionConfigurationNotice'
import { IssueLinkedTasks, IssueDeliveries } from './IssueExecutionLists'
import { taskDeviceLabel } from './taskBindingPresentation'
import { cn, columnDotClasses, memberNameById } from './issueEditorSupport'
import { IssueCoordinationActions } from './IssueCoordinationActions'
import { IssueTitleField, TodoAttachmentSection } from './IssueEditorControls'
import { IssueDetailActivity } from './IssueDetailActivity'
import { IssueDetailAddMenu } from './IssueDetailAddMenu'
import { IssueDetailDescription } from './IssueDetailDescription'
import type { IssueDetailViewModel } from './IssueDetailMainView'
export function IssueDetailDocumentView({ model }: { model: IssueDetailViewModel }) {
  const {
    props,
    allItems,
    editorPort,
    extensions,
    t,
    showChildren,
    showAssignee,
    editProps,
    isCreate,
    createModal,
    canStartWork,
    editable,
    workspacePanel,
    readFirst,
    item,
    isAITableEdit,
    project,
    statusOptions,
    fieldSaves,
    editingContent,
    title,
    status,
    setTitle,
    deliveries,
    collaborators,
    projectMembers,
    openDelivery,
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
    saveError,
    setSaveError,
    titleInvalid,
    titleErrorId,
    saveTitle,
    assignmentChainOpen,
    setAssignmentChainOpen,
    setAssignmentChainTrigger,
    personalTaskActionRef,
    titleRef,
    descriptionOverflowing,
    allAttachments,
    visibleAttachments,
    effectiveTasks,
    parentItem,
    childItems,
    displayedTasks,
    executionChildItems,
    executionTaskCount,
    hasExecutionDetails,
    executionElapsedMinutes,
    executionElapsedLabel,
    pendingAttachmentRows,
    readPendingAttachment,
    statusLabel,
    canManageIssueSecurity,
    assigneeChanged,
    removeCollaborator,
    stageFiles,
    removePendingFile,
    addAttachments,
    openAttachment,
    downloadAttachment,
    removeAttachment,
    twoColumn,
    detailScrollRef,
    fullScreenReadingColumn,
    fullScreenSectionPadding,
    statusSelect,
    prioritySelect,
    assigneeSelect,
    scheduleRangeControl,
    statusValue,
    issueSecurityLabel,
    statusChip,
    statusHistoryTrigger,
    priorityChip,
    tagControls,
    parentChip,
    propChips,
    resourceParticipants,
    collaboratorPickerProps,
    railProps,
    completedChildCount,
    workspaceProperties,
    personalTaskAction,
    milestonePicker,
  } = model
  const draftForm = props.mode === 'create' ? props.draftForm : undefined
  const showStandaloneTags = !twoColumn && (!draftForm || Boolean(project))
  const showInlineCreateTags = isCreate && showStandaloneTags && !draftForm?.propertiesDisclosure
  const canUploadAttachments = editable && editorPort.attachments.canUpload !== false
  const addChild = editable ? editProps?.onAddChild : undefined
  const hasActivity = twoColumn && !isAITableEdit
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
      <IssueDetailColumns
        testId={isCreate ? 'cloud-todo-create-content' : 'cloud-todo-detail-content'}
        className={cn(twoColumn && 'task-detail-left-inner', fullScreenReadingColumn)}
        workspaceLayout={workspacePanel && hasActivity}
        activity={hasActivity ? <IssueDetailActivity model={model} /> : null}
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
          <div className="flex min-w-0 items-start gap-2">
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
              <IssueDetailAddMenu
                addChild={addChild}
                addAttachments={canUploadAttachments ? addAttachments : undefined}
                attachmentBusy={attachmentBusy}
                properties={workspaceProperties}
                translate={t}
              />
            ) : null}
          </div>
          {workspacePanel && item ? (
            <section
              className="task-detail-state-line task-detail-title-state"
              data-testid="cloud-todo-state-summary"
              data-status={status}
              aria-label={t('todo.current_state', '当前状态')}
            >
              <dl className="task-detail-property-grid" data-testid="issue-property-grid">
                <div className="task-detail-property">
                  <dt>{t('todo.issue_status', '状态')}</dt>
                  <dd>
                    <Tooltip
                      label={t(
                        'todo.issue_status_help',
                        '状态：{{value}}。表示 Issue 当前所处的处理阶段。',
                        { value: statusLabel }
                      )}
                      side="bottom"
                      align="start"
                    >
                      <span className="task-detail-state-primary relative">
                        {statusValue}
                        {editable ? <ChevronDown aria-hidden="true" size={12} /> : null}
                        {statusSelect}
                      </span>
                    </Tooltip>
                  </dd>
                </div>
                <div className="task-detail-property">
                  <dt>{t('todo.issue_priority', '优先级')}</dt>
                  <dd>{prioritySelect}</dd>
                </div>
                {showAssignee ? (
                  <div className="task-detail-property">
                    <dt>{t('todo.assignee', '负责人')}</dt>
                    <dd className="task-detail-property-assignee">
                      <span
                        className="task-detail-state-assignee"
                        data-testid="cloud-todo-state-assignee"
                      >
                        {assigneeSelect}
                      </span>
                      {item && !assigneeChanged
                        ? extensions?.renderAssignmentReceipts?.(item)
                        : null}
                    </dd>
                  </div>
                ) : null}
                {milestonePicker ? (
                  <div className="task-detail-property">
                    <dt>{t('todo.milestone', '里程碑')}</dt>
                    <dd>{milestonePicker}</dd>
                  </div>
                ) : null}
                <div className="task-detail-property">
                  <dt>{t('todo.schedule_range', '时间范围')}</dt>
                  <dd>{scheduleRangeControl('task-detail-state-due relative', false)}</dd>
                </div>
              </dl>
              <div className="task-detail-primary-metadata" data-testid="issue-primary-metadata">
                {item.cloud_project_id && (editable || model.tags.length > 0) ? (
                  <RailProp label={t('todo.project_tags', '标签')} clickable={false} wrapValue>
                    <span className="task-detail-workspace-tags w-full">{tagControls}</span>
                  </RailProp>
                ) : null}
                {railProps}
              </div>
              <div className="task-detail-property-secondary">
                {item && project?.project_store === 'backend' && canManageIssueSecurity ? (
                  <Tooltip
                    label={t(
                      'todo.issue_security_help',
                      '可见范围：{{value}}。控制谁可以查看这个 Issue 的详情。',
                      { value: issueSecurityLabel }
                    )}
                    side="bottom"
                    align="start"
                  >
                    <SelectField<'open' | 'related'>
                      testId="cloud-issue-security-level"
                      accessibleLabel={t('todo.issue_security', '任务可见范围')}
                      appearance="plain"
                      density="compact"
                      value={item.security_level ?? 'open'}
                      options={[
                        {
                          value: 'open',
                          label: t('todo.issue_security_open', '项目可访问者可见'),
                        },
                        {
                          value: 'related',
                          label: t('todo.issue_security_related', '仅相关人员可见'),
                        },
                      ]}
                      disabled={fieldSaves.pendingFields.has('security')}
                      triggerContent={
                        <span className="inline-flex min-w-0 items-center gap-1.5">
                          <Eye aria-hidden="true" className="shrink-0" size={15} />
                          <strong>{issueSecurityLabel}</strong>
                        </span>
                      }
                      onChange={async security => {
                        if (!editProps) return
                        setSaveError(null)
                        try {
                          await fieldSaves.save('security', source =>
                            persistIssueDetailFields(
                              source,
                              { security_level: security },
                              editorPort.issues
                            )
                          )
                        } catch (cause) {
                          setSaveError(
                            cause instanceof Error
                              ? cause.message
                              : t('todo.save_issue_failed', '保存任务失败')
                          )
                        }
                      }}
                    />
                  </Tooltip>
                ) : null}
              </div>
              {executionElapsedMinutes !== null ? (
                <span className="task-detail-state-metrics">
                  {executionElapsedMinutes !== null ? (
                    <Tooltip
                      label={t(
                        'todo.execution_duration_help',
                        '执行时长：{{duration}}。从本轮执行开始后持续计时。',
                        { duration: executionElapsedLabel }
                      )}
                      side="bottom"
                    >
                      <span className="task-detail-state-metric">
                        <History aria-hidden="true" size={15} />
                        <strong data-testid="cloud-todo-execution-duration">
                          {executionElapsedLabel}
                        </strong>
                      </span>
                    </Tooltip>
                  ) : null}
                </span>
              ) : null}
            </section>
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
                    title={t('todo.assignment_chain_trigger', '查看指派详情')}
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

        {draftForm?.beforeDescription}
        {props.detailActions}
        <IssueDetailDescription model={model} />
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
        {item && props.onOpenRelatedIssue ? (
          <IssueHierarchySummary
            item={item}
            allItems={[
              ...allItems,
              ...childItems.filter(child => !allItems.some(current => current.id === child.id)),
            ]}
            onOpen={props.onOpenRelatedIssue}
            onAddChild={addChild}
            translate={t}
          />
        ) : item && parentItem && props.onOpenChildTask ? (
          <IssueHierarchySummary
            item={item}
            allItems={[parentItem]}
            onOpen={props.onOpenChildTask}
            translate={t}
          />
        ) : null}
        {Boolean(saveError || fieldSaves.error) && (
          <p
            role="alert"
            data-testid="cloud-todo-save-error"
            className="mt-2 text-xs text-destructive"
          >
            {saveError ??
              runnerEnvironmentError(fieldSaves.error, t) ??
              (fieldSaves.error instanceof IssueAssigneeSaveError
                ? fieldSaves.error.message
                : fieldSaves.error instanceof Error &&
                    fieldSaves.error.name === 'RunnerSelectionCancelled'
                  ? t('workbench.runner_selection_cancelled', '已取消执行配置选择')
                  : t('todo.save_issue_failed', '保存任务失败'))}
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
        )}
        {workspacePanel && item ? (
          <>
            {visibleAttachments.length > 0 || attachmentBusy || attachmentError ? (
              <section
                className="task-detail-context-attachments"
                data-testid={
                  item.cloud_project_id
                    ? 'cloud-todo-attachment-footer'
                    : 'independent-issue-attachments'
                }
              >
                {attachmentBusy && !editingContent ? (
                  <p role="status" className="text-sm text-text-secondary">
                    {t('todo.uploading')}
                  </p>
                ) : null}
                <TodoAttachmentSection
                  attachments={visibleAttachments}
                  busy={attachmentBusy}
                  error={attachmentError}
                  editable={canUploadAttachments && editingContent}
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

            {canStartWork &&
            !personalTaskAction &&
            props.defaultAssistant &&
            !hasExecutionDetails ? (
              <section
                className="task-detail-default-assistant"
                data-testid="cloud-todo-default-assistant"
              >
                <span className="task-detail-default-assistant-icon" aria-hidden="true">
                  <Bot size={18} />
                </span>
                <span className="task-detail-default-assistant-copy">
                  <strong>{props.defaultAssistant.name}</strong>
                  <small>{props.defaultAssistant.description}</small>
                  {props.defaultAssistant.capabilitySummary ? (
                    <span>{props.defaultAssistant.capabilitySummary}</span>
                  ) : null}
                </span>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="cloud-todo-start-default-assistant"
                  onClick={() => props.onCreateTask?.()}
                >
                  {t('todo.handoff_to_assistant', '交给{{name}}', {
                    name: props.defaultAssistant.name,
                  })}
                </ControlButton>
              </section>
            ) : null}

            <ExecutionConfigurationNotice key={item.id} issue={item} translate={t} />
            {!isCreate ? (
              <>
                <IssueLinkedTasks
                  key={item.id}
                  tasks={displayedTasks}
                  createTaskRef={personalTaskAction ? personalTaskActionRef : undefined}
                  createTaskLabel={t('todo.create_personal_task', '创建任务')}
                  childItems={executionChildItems}
                  statusOptions={statusOptions}
                  statusDotClasses={columnDotClasses}
                  taskExecutionStates={props.taskExecutionStates}
                  deviceNamesById={props.deviceNamesById}
                  selectedTaskId={props.selectedTaskId}
                  showCurrentTaskOnly={props.showCurrentTaskOnly}
                  onCreateTask={
                    canStartWork || personalTaskAction || executionTaskCount > 0
                      ? props.onCreateTask
                      : undefined
                  }
                  linkedTaskAction={props.linkedTaskAction?.(effectiveTasks)}
                  onOpenTaskConversation={props.onOpenTaskConversation}
                  onOpenChildTask={props.onOpenChildTask}
                  translate={t}
                />
                <IssueDeliveries
                  key={`deliveries-${item.id}`}
                  deliveries={deliveries}
                  getDelivery={editorPort.deliveries.get}
                  memberName={id => memberNameById(projectMembers, id)}
                  onOpen={id => void openDelivery(id)}
                  translate={t}
                />
              </>
            ) : null}
          </>
        ) : null}

        {editProps &&
          item?.coordination &&
          (item.coordination.canCoordinate || item.coordination.waitingForMembers) &&
          editorPort.issues.submitRound &&
          editorPort.issues.decideRound && (
            <IssueCoordinationActions
              key={JSON.stringify([
                item.id,
                item.coordination.dispatchId,
                item.coordination.roundId,
              ])}
              issue={item}
              round={item.coordination}
              submitRound={editorPort.issues.submitRound}
              decideRound={editorPort.issues.decideRound}
              t={t}
              refresh={async () => editProps.onUpdated(await editorPort.issues.get(item.id))}
            />
          )}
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
            {!twoColumn && showChildren ? (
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
                          {statusOptions.find(option => option.id === child.status)?.name}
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
                          <span
                            className="min-w-0 flex-1 truncate"
                            title={task.task_title || task.task_id}
                          >
                            {task.task_title || task.task_id}
                          </span>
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
      </IssueDetailColumns>
    </div>
  )
}

function IssueDetailColumns({
  testId,
  className,
  workspaceLayout,
  activity,
  children,
}: {
  testId: string
  className: string
  workspaceLayout: boolean
  activity: ReactNode
  children: ReactNode
}) {
  return (
    <div
      data-testid={testId}
      className={cn(className, workspaceLayout && 'task-detail-with-discussion')}
    >
      {workspaceLayout ? (
        <div className="task-detail-document" data-testid="issue-detail-document">
          {children}
        </div>
      ) : (
        children
      )}
      {workspaceLayout ? <div className="task-detail-discussion">{activity}</div> : activity}
    </div>
  )
}
