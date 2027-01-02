import { formatShortcut } from '@ui-sdk/core'
import { leaveWorkbench } from '../project-workbench/leave'
import { Button as ControlButton } from '../markdown/Button'
import { DialogSurface } from '../controls/DialogSurface'
import { useMarkdownServices } from '../markdown/MarkdownServices'
import { useDeadlineExpired } from '../clock'
import { useRef, useState } from 'react'
import { IssueWorkbenchLinks } from '../project-workbench/IssueWorkbenchLinks'
import { useDetailViewObservation } from './useDetailViewObservation'
import { IssueDetailPrompt } from './IssueDetailPrompt'
import { IssueHeaderContext } from './IssueHeaderContext'
import { PopoverClose } from '../controls/Popover'
import {
  Check,
  ChevronRight,
  CircleAlert,
  Copy,
  Folder,
  Maximize2,
  Minimize2,
  X,
} from 'lucide-react'
import { IssuePropertiesPopover } from './IssuePropertiesPopover'
import { IssueSaveButton } from './IssueSaveButton'
import { cn } from './issueEditorSupport'
import type { IssueDetailModel } from './useSharedIssueDetailModel'
import { createIssueDetailProperties } from './issueDetailProperties'
import { IssueDetailExecutionRail } from './IssueDetailExecutionRail'
import { IssueDetailDocumentView } from './IssueDetailDocumentView'
import { Tooltip } from '../controls/Tooltip'

function IssueCopyIdButton({ id, t }: { id: string; t: IssueDetailModel['t'] }) {
  const { copyText } = useMarkdownServices()
  const [feedback, setFeedback] = useState<{
    status: 'copied' | 'failed'
    until?: number
  } | null>(null)
  const request = useRef(0)
  const expired = useDeadlineExpired(feedback?.until)
  const status = expired ? null : feedback?.status
  const label =
    status === 'copied'
      ? t('todo.copied', '已复制')
      : status === 'failed'
        ? t('todo.copy_failed', '复制失败，请重试')
        : t('todo.copy_issue_id', '复制任务编号')

  async function copy() {
    const current = ++request.current
    try {
      await copyText(id)
      if (current === request.current) setFeedback({ status: 'copied', until: Date.now() + 1500 })
    } catch {
      if (current === request.current) setFeedback({ status: 'failed' })
    }
  }

  return (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid="issue-copy-id"
      aria-label={label}
      onClick={() => void copy()}
      className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition hover:bg-muted hover:text-text-primary"
    >
      {status === 'copied' ? (
        <Check className="h-3.5 w-3.5" aria-hidden="true" />
      ) : status === 'failed' ? (
        <CircleAlert className="h-3.5 w-3.5 text-destructive" aria-hidden="true" />
      ) : (
        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
      )}
      <span className="sr-only" role="status">
        {status ? label : ''}
      </span>
    </ControlButton>
  )
}

export type IssueDetailViewModel = IssueDetailModel & ReturnType<typeof createIssueDetailProperties>
export function IssueDetailMainView({ model }: { model: IssueDetailModel }) {
  const viewModel = { ...model, ...createIssueDetailProperties(model) }
  const {
    props,
    onClose: closeDetail,
    extensions,
    t,
    createProps,
    editProps,
    isCreate,
    createModal,
    editable,
    workspacePanel,
    showPanelControls,
    showFullscreenControl,
    item,
    isAITableEdit,
    fieldSaves,
    issueDirty,
    title,
    scheduleRangeInvalid,
    projectMembers,
    setDescriptionExpanded,
    saving,
    descriptionDirty,
    savingDescription,
    fullScreen,
    setFullScreen,
    assignmentChainOpen,
    setAssignmentChainOpen,
    assignmentChainTrigger,
    statusHistoryOpen,
    setStatusHistoryOpen,
    statusHistoryAnchor,
    detailScrollRef,
    titleRef,
    propertiesTriggerRef,
    hasDraftContent,
    canAssign,
    createTitle,
    submitCreate,
    saveDetails,
    handleKeyDown,
    handleDrop,
    twoColumn,
    notificationAvailable,
    notificationSaveLabels,
    statusValue,
    fullScreenReadingColumn,
    fullScreenSectionPadding,
    parentItem,
  } = viewModel
  const detailRef = useDetailViewObservation(
    item && item.can_view_detail !== false && item.detail_loaded !== false
      ? extensions?.onIssueViewed
      : undefined
  )
  const guardClose = (close: () => void) => {
    if (!item?.cloud_project_id) return close()
    leaveWorkbench(String(item.cloud_project_id), close, item.id)
  }
  const onClose = () => guardClose(closeDetail)
  const draftForm = createProps?.draftForm
  const embedded = props.presentation === 'embedded'
  const issueActions = [...(props.issueActions ?? [])]
  if (editable && props.onDelete) {
    issueActions.push({
      id: 'cloud-todo-detail-delete',
      label: props.deleteLabel ?? t('todo.delete_issue', '删除任务'),
      onSelect: props.onDelete,
      destructive: true,
    })
  }
  const panelExpanded = props.panelExpansion?.expanded ?? fullScreen
  return (
    <DialogSurface
      {...createProps?.dialogOptions}
      active={createModal}
      onClose={() => guardClose(props.onEscape ?? closeDetail)}
      initialFocus={() => titleRef.current}
      render={
        <div
          aria-label={
            createModal
              ? (draftForm?.heading ??
                (createProps?.initialParent
                  ? t('todo.new_sub_issue', '新建子任务')
                  : t('todo.new_issue', '新建任务')))
              : undefined
          }
          className={cn(
            'flex items-start justify-center',
            createModal && 'issue-create-overlay',
            workspacePanel
              ? cn(
                  'task-detail-workspace-panel-shell relative z-10 h-full min-h-0 shrink-0',
                  props.workspacePanelFill && 'task-detail-workspace-panel-fill w-full min-w-0',
                  fullScreen && 'is-expanded'
                )
              : embedded
                ? 'h-full min-h-0 w-full'
                : fullScreen
                  ? 'fixed inset-0 z-modal bg-black/35 p-3 backdrop-blur-sm'
                  : twoColumn
                    ? 'fixed bottom-0 right-0 top-[38px] z-modal w-[min(760px,calc(100vw-48px))]'
                    : 'fixed inset-0 z-modal bg-black/35 px-6 pb-6 pt-[6vh] backdrop-blur-sm'
          )}
          onMouseDown={event => {
            if (!workspacePanel && !embedded && event.currentTarget === event.target) {
              event.preventDefault()
              onClose()
            }
          }}
        />
      }
    >
      <section
        ref={detailRef}
        data-testid={isCreate ? 'cloud-todo-create-panel' : 'cloud-todo-detail'}
        data-field-save-state={fieldSaves.pending ? 'pending' : 'idle'}
        aria-busy={fieldSaves.pending || undefined}
        className={cn(
          'flex flex-col overflow-hidden rounded-2xl bg-background shadow-2xl',
          workspacePanel
            ? 'desktop-issue-detail todo-floating-panel-surface h-full w-full max-w-none'
            : embedded
              ? 'h-full min-h-0 w-full rounded-none shadow-none'
              : fullScreen
                ? 'h-full w-full'
                : cn(
                    'max-w-[calc(100vw-48px)]',
                    twoColumn
                      ? 'h-full w-full max-w-none rounded-none border-l border-border shadow-xl'
                      : cn('max-h-[min(88vh,100%)]', isAITableEdit ? 'w-[1080px]' : 'w-[760px]')
                  )
        )}
        onKeyDown={handleKeyDown}
        onDragOver={event => event.preventDefault()}
        onDrop={handleDrop}
      >
        <span className="sr-only">
          {draftForm?.heading ??
            (isCreate ? t('todo.new_issue', '新建任务') : t('todo.issue_detail', '任务详情'))}
        </span>
        <header
          className={cn(
            'flex shrink-0 items-center',
            twoColumn && !workspacePanel
              ? 'h-12 border-b border-border px-4'
              : workspacePanel
                ? 'task-detail-workspace-header'
                : 'px-4 pt-3'
          )}
        >
          <IssueHeaderContext
            enabled={workspacePanel && Boolean(item)}
            issueId={item?.id ?? ''}
            title={title}
            status={
              <>
                <span>{t('todo.issue_status', '事项状态')}</span>
                {statusValue}
              </>
            }
            scrollRef={detailScrollRef}
            titleRef={titleRef}
          >
            <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 text-xs text-text-secondary">
              {!workspacePanel && <Folder className="h-3.5 w-3.5" />}
              {workspacePanel && item ? (
                <>
                  <Tooltip label={editProps?.project?.name ?? ''} onlyWhenTruncated="not-full">
                    <span className="truncate">
                      {editProps?.project?.name ?? t('independentIssues.noProject', '独立事项')}
                    </span>
                  </Tooltip>
                  <ChevronRight className="shrink-0" size={14} aria-hidden="true" />
                  {parentItem &&
                  parentItem.can_view_detail !== false &&
                  (props.onOpenRelatedIssue ?? props.onOpenChildTask) ? (
                    <>
                      <ControlButton
                        variant="unstyled"
                        type="button"
                        data-testid="issue-parent-link"
                        className="truncate hover:text-text-primary"
                        onClick={() =>
                          (props.onOpenRelatedIssue ?? props.onOpenChildTask)?.(parentItem)
                        }
                        tooltip={parentItem.title}
                      >
                        {[parentItem.project_name, parentItem.id].filter(Boolean).join(' · ')}
                      </ControlButton>
                      <ChevronRight className="shrink-0" size={14} aria-hidden="true" />
                    </>
                  ) : null}
                  <Tooltip label={item.id ?? ''} onlyWhenTruncated="not-full">
                    <span
                      className={
                        item.sequence_number > 0 ? 'shrink-0 font-mono' : 'truncate font-mono'
                      }
                    >
                      {item.sequence_number > 0 ? `#${item.sequence_number}` : item.id}
                    </span>
                  </Tooltip>
                </>
              ) : (
                <Tooltip label={item?.id ?? ''} onlyWhenTruncated="not-full">
                  <span className="truncate">
                    {item
                      ? `${editProps?.project?.name ?? (item.cloud_project_id ? t('todo.project_space', '项目空间') : t('independentIssues.noProject', '独立事项'))} / ${item.cloud_project_id ? item.id : item.title}`
                      : (draftForm?.heading ??
                        `${createProps?.project?.name ?? ''} · ${
                          createProps?.initialParent
                            ? t('todo.new_sub_issue', '新建子任务')
                            : t('todo.new_issue', '新建任务')
                        }`)}
                  </span>
                </Tooltip>
              )}
            </span>
          </IssueHeaderContext>
          {item?.cloud_project_id && item.can_view_detail !== false && !item.invited_only && (
            <IssueWorkbenchLinks issueId={item.id} projectId={String(item.cloud_project_id)} />
          )}
          {item && <IssueCopyIdButton key={item.id} id={item.id} t={t} />}
          {!isCreate &&
          (issueDirty || fieldSaves.pending || fieldSaves.saved || fieldSaves.error) ? (
            <span
              role="status"
              data-testid="issue-save-status"
              className="shrink-0 text-xs text-text-secondary"
            >
              {fieldSaves.pending
                ? t('todo.saving')
                : fieldSaves.error
                  ? t('todo.save_failed')
                  : issueDirty
                    ? t('todo.unsaved_changes')
                    : t('todo.saved')}
            </span>
          ) : null}
          {props.headerActions}
          {workspacePanel && item && issueActions.length ? (
            <IssuePropertiesPopover
              triggerRef={propertiesTriggerRef}
              label={t('common.actions', '操作')}
              testIdPrefix={props.issueActionsTestId ?? 'cloud-todo-issue-actions'}
            >
              {issueActions.map(action => (
                <PopoverClose
                  key={action.id}
                  render={
                    <button
                      className={
                        action.destructive
                          ? 'task-detail-more-menu-danger'
                          : 'task-detail-more-menu-action'
                      }
                      data-testid={action.id}
                      disabled={action.disabled}
                      onClick={() => {
                        propertiesTriggerRef.current?.focus()
                        action.onSelect()
                      }}
                      type="button"
                    />
                  }
                >
                  {action.label}
                </PopoverClose>
              ))}
            </IssuePropertiesPopover>
          ) : null}
          {twoColumn && !isCreate && !workspacePanel ? (
            <>
              {(editable || canAssign) && (descriptionDirty || savingDescription) ? (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="cloud-todo-save"
                  disabled={savingDescription}
                  onClick={() => void saveDetails()}
                  className="mr-2 h-8 rounded-lg bg-text-primary px-3 text-sm font-medium text-background transition hover:opacity-90 disabled:opacity-50"
                >
                  {savingDescription ? t('todo.saving', '保存中…') : t('common.save', '保存')}
                </ControlButton>
              ) : null}
            </>
          ) : null}
          {showPanelControls ? (
            <>
              {showFullscreenControl || props.panelExpansion ? (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={
                    props.panelExpansion?.testId ??
                    (isCreate ? 'cloud-todo-create-fullscreen' : 'cloud-todo-detail-fullscreen')
                  }
                  onClick={() => {
                    if (props.panelExpansion) props.panelExpansion.onChange(!panelExpanded)
                    else setFullScreen(!panelExpanded)
                    if (!panelExpanded && workspacePanel) setDescriptionExpanded(true)
                  }}
                  aria-pressed={props.panelExpansion ? panelExpanded : undefined}
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition hover:bg-muted hover:text-text-primary"
                  aria-label={
                    panelExpanded
                      ? workspacePanel
                        ? t('todo.restore_issue_sidebar', '还原侧边栏')
                        : t('todo.exit_full_screen', '退出全屏显示')
                      : workspacePanel
                        ? t('todo.expand_issue_detail', '展开详情')
                        : t('todo.full_screen', '全屏显示')
                  }
                >
                  {panelExpanded ? (
                    <Minimize2 className="h-4 w-4" />
                  ) : (
                    <Maximize2 className="h-4 w-4" />
                  )}
                </ControlButton>
              ) : null}
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid={
                  props.closeTestId ??
                  (isCreate ? 'cloud-todo-modal-close' : 'cloud-todo-detail-close')
                }
                disabled={props.closeDisabled}
                onClick={onClose}
                className="-mr-1 flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition hover:bg-muted hover:text-text-primary"
                aria-label={
                  isCreate
                    ? t('common.close', '关闭')
                    : t('todo.close_issue_detail', '关闭任务详情')
                }
              >
                <X className="h-4 w-4" />
              </ControlButton>
            </>
          ) : null}
        </header>
        {model.confirmation}

        <div
          data-testid={draftForm?.scrollTestId}
          className={cn(
            'min-h-0 flex-1',
            twoColumn
              ? workspacePanel
                ? 'task-detail-workspace-layout grid overflow-hidden bg-background'
                : 'grid grid-cols-1 overflow-y-auto bg-background md:grid-cols-[minmax(0,1fr)_320px] md:overflow-hidden'
              : 'overflow-y-auto'
          )}
        >
          {draftForm?.renderParticipants ? (
            <div className="p-5 [container-type:inline-size]">
              <div className="grid min-w-0 gap-5 [@container_(min-width:620px)]:grid-cols-[minmax(12rem,1fr)_minmax(0,2fr)]">
                <aside className="flex min-w-0 flex-col gap-2 [@container_(min-width:620px)]:border-r [@container_(min-width:620px)]:border-border [@container_(min-width:620px)]:pr-5">
                  {draftForm.renderParticipants({
                    assignee: model.assigneeTarget,
                    onAssign: value => model.changeProperty('assigneeTarget', value),
                    saving,
                  })}
                </aside>
                <IssueDetailDocumentView model={viewModel} />
              </div>
            </div>
          ) : (
            <IssueDetailDocumentView model={viewModel} />
          )}
          {twoColumn && !workspacePanel ? <IssueDetailExecutionRail model={viewModel} /> : null}
        </div>

        <IssueDetailPrompt model={model} />
        {!twoColumn ? (
          <>
            {isCreate && extensions?.renderCreateOptions ? (
              <div className={cn('task-detail-create-options shrink-0', fullScreenSectionPadding)}>
                <div data-testid="cloud-todo-create-options" className={fullScreenReadingColumn}>
                  {extensions.renderCreateOptions({ saving })}
                </div>
              </div>
            ) : null}
            <footer
              data-testid={draftForm?.footerTestId}
              className={cn('shrink-0 border-t border-border py-3', fullScreenSectionPadding)}
            >
              <div
                data-testid={isCreate ? 'cloud-todo-create-footer' : 'cloud-todo-detail-footer'}
                className={cn('flex items-center gap-2', fullScreenReadingColumn)}
              >
                <span className="min-w-0 text-xs text-text-secondary">
                  {isCreate && !draftForm
                    ? t('todo.create_shortcut_hint', 'ESC 关闭 · {{shortcut}} 创建{{draft}}', {
                        shortcut: formatShortcut('mod+Enter'),
                        draft: hasDraftContent ? ` · ${t('todo.draft_saved', '草稿已保存')}` : '',
                      })
                    : t('todo.save_shortcut_hint', 'ESC 关闭 · {{shortcut}} 保存', {
                        shortcut: formatShortcut('mod+Enter'),
                      })}
                </span>
                <span className="flex-1" />
                {draftForm?.cancelTestId ? (
                  <ControlButton
                    type="button"
                    variant="unstyled"
                    data-testid={draftForm.cancelTestId}
                    disabled={saving}
                    onClick={draftForm.onCancel ?? onClose}
                    className="h-8 rounded-md px-3 text-sm hover:bg-muted"
                  >
                    {t('common.cancel', '取消')}
                  </ControlButton>
                ) : null}
                {isCreate ? (
                  <>
                    <IssueSaveButton
                      testId={draftForm?.confirmTestId ?? 'cloud-todo-create-confirm'}
                      disabled={
                        !(draftForm ? title.trim() : createTitle) || saving || scheduleRangeInvalid
                      }
                      saving={saving}
                      notificationAvailable={!draftForm && notificationAvailable}
                      labels={notificationSaveLabels}
                      onSave={submitCreate}
                      className="h-8 shrink-0 whitespace-nowrap rounded-lg bg-text-primary px-3.5 text-sm font-medium text-background transition hover:opacity-90 disabled:opacity-50"
                    >
                      {saving
                        ? t('todo.creating_issue', '正在创建…')
                        : (draftForm?.confirmLabel ?? t('todo.create_issue', '创建任务'))}
                    </IssueSaveButton>
                  </>
                ) : (
                  <>
                    {(editable || canAssign) && descriptionDirty && (
                      <ControlButton
                        variant="unstyled"
                        type="button"
                        data-testid="cloud-todo-save"
                        disabled={savingDescription}
                        onClick={() => void saveDetails()}
                        className="h-8 rounded-lg bg-text-primary px-3.5 text-sm font-medium text-background transition hover:opacity-90 disabled:opacity-50"
                      >
                        {savingDescription
                          ? t('todo.saving_issue', '正在保存…')
                          : t('common.save', '保存')}
                      </ControlButton>
                    )}
                  </>
                )}
              </div>
            </footer>
          </>
        ) : null}
      </section>
      {!workspacePanel && assignmentChainOpen && item?.assignment_history?.length
        ? (extensions?.renderAssignmentHistory?.({
            anchor: assignmentChainTrigger,
            entries: item.assignment_history,
            members: projectMembers,
            onClose: () => setAssignmentChainOpen(false),
          }) ?? null)
        : null}
      {statusHistoryOpen && item?.status_history?.length
        ? (extensions?.renderStatusHistory?.({
            anchor: statusHistoryAnchor,
            entries: item.status_history,
            members: projectMembers,
            onClose: () => setStatusHistoryOpen(false),
          }) ?? null)
        : null}
      {viewModel.outsideAssigneeDialog}
    </DialogSurface>
  )
}
