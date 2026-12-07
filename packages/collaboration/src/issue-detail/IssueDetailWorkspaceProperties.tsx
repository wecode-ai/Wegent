import { Eye, History } from 'lucide-react'
import { SelectField } from '../controls/SelectField'
import { Tooltip } from '../controls/Tooltip'
import { IssuePropertyRow as RailProp } from './IssuePropertyRow'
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
    tagControls,
    railProps,
    project,
    issueSecurityLabel,
    setSaveError,
    executionElapsedMinutes,
    executionElapsedLabel,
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
        <div className="task-detail-property">
          <dt className="sr-only">{t('todo.issue_priority', '优先级')}</dt>
          <dd>{prioritySelect}</dd>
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
        {milestonePicker ? (
          <div className="task-detail-property">
            <dt className="sr-only">{t('todo.milestone', '里程碑')}</dt>
            <dd>{milestonePicker}</dd>
          </div>
        ) : null}
        <div className="task-detail-property">
          <dt className="sr-only">{t('todo.schedule_range', '时间范围')}</dt>
          <dd>{scheduleRangeControl('task-detail-state-due task-detail-property-chip', false)}</dd>
        </div>
      </dl>
      <div className="task-detail-primary-metadata" data-testid="issue-primary-metadata">
        {item.cloud_project_id && (editable || model.tags.length > 0) ? (
          <RailProp label={t('todo.project_tags', '标签')} clickable={false} wrapValue>
            <span className="task-detail-workspace-tags">{tagControls}</span>
          </RailProp>
        ) : null}
        {railProps}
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
        ) : null}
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
              <History aria-hidden="true" size={14} />
              <span data-testid="cloud-todo-execution-duration">{executionElapsedLabel}</span>
            </span>
          </Tooltip>
        ) : null}
      </div>
    </section>
  )
}
