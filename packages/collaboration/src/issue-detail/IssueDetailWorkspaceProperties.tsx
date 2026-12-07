import { Columns3, Eye, Tag } from 'lucide-react'
import { useRef, useState } from 'react'
import { CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from '../controls/Collapsible'
import { Popover, PopoverContent, PopoverTrigger } from '../controls/Popover'
import { SelectField } from '../controls/SelectField'
import { Tooltip } from '../controls/Tooltip'
import { Button } from '../markdown/Button'
import { AvatarMark } from './IssueEditorControls'
import { TagEditor } from './TagEditor'
import { createTagDraft } from './tagDraft'
import { persistIssueDetailFields } from './persistIssueDetailFields'
import type { IssueDetailViewModel } from './IssueDetailMainView'

export function IssueDetailWorkspaceProperties({ model }: { model: IssueDetailViewModel }) {
  const {
    canManageIssueSecurity,
    editable,
    editorPort,
    editProps,
    extensions,
    item,
    fieldSaves,
    status,
    statusLabel,
    statusSelect,
    prioritySelect,
    showAssignee,
    assigneeSelect,
    assigneeChanged,
    milestonePicker,
    scheduleRangeControl,
    collaboratorPreview,
    collaborators,
    participantTeamCount,
    project,
    issueSecurityLabel,
    setSaveError,
    boardName,
    boardColumns,
    workspaceProperties,
    t,
  } = model
  if (!item) return null

  return (
    <section
      className="task-detail-state-line task-detail-title-state"
      data-testid="cloud-todo-state-summary"
      data-status={status}
      aria-label={t('todo.current_state', '当前状态')}
    >
      <dl className="task-detail-property-grid" data-testid="issue-property-grid">
        <div className="task-detail-property">
          <dt className="sr-only">{t('todo.issue_status', '状态')}</dt>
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
              <span className="inline-flex min-w-0 max-w-full">{statusSelect}</span>
            </Tooltip>
          </dd>
        </div>
        {showAssignee ? (
          <div className="task-detail-property">
            <dt className="sr-only">{t('todo.assignee', '负责人')}</dt>
            <dd className="task-detail-property-assignee">
              <span
                className="task-detail-state-assignee task-detail-property-chip"
                data-testid="cloud-todo-state-assignee"
              >
                {assigneeSelect}
              </span>
              {item && !assigneeChanged ? extensions?.renderAssignmentReceipts?.(item) : null}
            </dd>
          </div>
        ) : null}
        <div className="task-detail-property">
          <dt className="sr-only">{t('todo.issue_priority', '优先级')}</dt>
          <dd>{prioritySelect}</dd>
        </div>
        <div className="task-detail-property">
          <dt className="sr-only">{t('todo.schedule_range', '时间范围')}</dt>
          <dd>{scheduleRangeControl('task-detail-state-due task-detail-property-chip', false)}</dd>
        </div>
      </dl>
      <div className="task-detail-primary-metadata" data-testid="issue-primary-metadata">
        <div className="task-detail-secondary-chips">
          {milestonePicker ? <div className="task-detail-property">{milestonePicker}</div> : null}
          {item.cloud_project_id && (editable || model.tags.length > 0) ? (
            <IssueTagsChip model={model} />
          ) : null}
        </div>
        <CollapsibleRoot className="min-w-0">
          <div className="task-detail-issue-context">
            {project?.project_store === 'backend' && canManageIssueSecurity ? (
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
                  density="dense"
                  className="task-detail-visibility"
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
                      <Eye aria-hidden="true" className="shrink-0" size={14} />
                      <span className="truncate">{issueSecurityLabel}</span>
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
            ) : project?.project_store === 'backend' ? (
              <span className="task-detail-visibility-readonly">
                <Eye size={14} aria-hidden="true" />
                {issueSecurityLabel}
              </span>
            ) : null}
            {collaborators.length || participantTeamCount ? (
              <span
                className="task-detail-participant-context"
                data-testid="issue-participant-summary"
              >
                <span className="task-detail-participant-avatars" aria-hidden="true">
                  {collaboratorPreview.map((collaborator, index) => (
                    <AvatarMark
                      key={collaborator.id}
                      name={collaborator.user_name}
                      index={index + 1}
                      size="sm"
                    />
                  ))}
                </span>
                {collaborators.length
                  ? t('todo.issue_participant_count', undefined, { count: collaborators.length })
                  : null}
                {participantTeamCount
                  ? `${collaborators.length ? ' · ' : ''}${t('todo.issue_team_count', undefined, { count: participantTeamCount })}`
                  : null}
              </span>
            ) : null}
            {boardName ? (
              <span className="task-detail-board-context">
                <Columns3 aria-hidden="true" size={13} />
                <span>{[boardName, ...(boardColumns ?? [])].join(' · ')}</span>
              </span>
            ) : null}
            {workspaceProperties ? (
              <CollapsibleTrigger
                data-testid="issue-more-properties"
                className="task-detail-context-disclosure"
              >
                {state =>
                  t(state.open ? 'todo.issue_hide_properties' : 'todo.issue_all_properties')
                }
              </CollapsibleTrigger>
            ) : null}
          </div>
          {workspaceProperties ? (
            <CollapsiblePanel data-testid="cloud-todo-more-properties-popover">
              {workspaceProperties}
            </CollapsiblePanel>
          ) : null}
        </CollapsibleRoot>
      </div>
    </section>
  )
}

function IssueTagsChip({
  model: { tags, editable, t, tagEditorProps },
}: {
  model: IssueDetailViewModel
}) {
  const commitRef = useRef<(() => void) | null>(null)
  const [draftStore] = useState(createTagDraft)
  const label = t('todo.project_tags', '标签')
  const value = tags.slice(0, 2).join(t('todo.issue_tag_separator'))
  const content = (
    <>
      <Tag size={14} aria-hidden="true" />
      <span className="truncate">{value || label}</span>
      {tags.length > 2 ? <small>+{tags.length - 2}</small> : null}
    </>
  )
  const className = 'task-detail-tags-chip task-detail-property-chip'
  if (!editable)
    return (
      <span className={className} title={value}>
        {content}
      </span>
    )
  return (
    <Popover
      onOpenChange={open => {
        if (!open) commitRef.current?.()
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="unstyled"
            aria-label={value ? `${label} ${value}` : label}
            data-testid="issue-tags-trigger"
            className={className}
          />
        }
      >
        {content}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-72 p-2"
        aria-label={label}
        data-testid="issue-tags-panel"
      >
        <TagEditor {...tagEditorProps} draftStore={draftStore} commitRef={commitRef} />
      </PopoverContent>
    </Popover>
  )
}
