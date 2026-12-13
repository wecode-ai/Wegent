import { useState } from 'react'
import { ChevronDown, Columns2, Eye, History, Tag } from 'lucide-react'
import { useClock } from '../clock'
import { SelectField } from '../controls/SelectField'
import { Tooltip } from '../controls/Tooltip'
import { Button as ControlButton } from '../markdown/Button'
import { IssuePropertyRow as RailProp } from './IssuePropertyRow'
import { persistIssueDetailFields } from './persistIssueDetailFields'
import { cn, columnDotClasses } from './issueEditorSupport'
import { parseBackendTimestamp } from './issueTimestamp'
import type { IssueDetailViewModel } from './IssueDetailMainView'

export function IssueStatusIcon({ status }: { status: string }) {
  const isPending = status === 'inbox' || status === 'pending'
  const isComplete = status === 'completed'
  if (!isPending && !isComplete && status !== 'in_progress' && status !== 'in_review') {
    return (
      <span
        aria-hidden="true"
        className={cn('h-2 w-2 shrink-0 rounded-full', columnDotClasses[status] ?? 'bg-zinc-400')}
      />
    )
  }
  return (
    <svg
      className="desktop-issue-status-icon"
      data-status={status}
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      {isComplete ? (
        <>
          <circle cx="8" cy="8" r="7" fill="currentColor" />
          <path
            d="m5 8.2 2 2 4-4.2"
            fill="none"
            stroke="rgb(var(--color-bg-base))"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <circle
          cx="8"
          cy="8"
          r="6.25"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray={isPending ? '2.6 2.2' : undefined}
        />
      )}
      {status === 'in_progress' && <path d="M8 3.5a4.5 4.5 0 0 1 0 9z" fill="currentColor" />}
      {status === 'in_review' && <path d="M8 3.5a4.5 4.5 0 1 1-4.5 4.5H8z" fill="currentColor" />}
    </svg>
  )
}

function IssueStatusDuration({
  since,
  status,
  t,
}: {
  since: string
  status: string
  t: IssueDetailViewModel['t']
}) {
  const timestamp = parseBackendTimestamp(since)?.getTime() ?? NaN
  const now = useClock(Number.isFinite(timestamp), { resolutionMs: 60000 })
  const minutes = Math.floor((now - timestamp) / 60000)
  if (!Number.isFinite(minutes) || minutes < 1) return null
  const duration =
    minutes >= 1440
      ? t('todo.elapsed_days', '{{count}} 天', { count: Math.floor(minutes / 1440) })
      : minutes >= 60
        ? t('todo.elapsed_hours', '{{count}} 小时', { count: Math.floor(minutes / 60) })
        : t('todo.elapsed_minutes', '{{count}} 分钟', { count: minutes })
  return (
    <span className="desktop-issue-status-duration">
      {status === 'in_progress'
        ? t('todo.issue_active_duration', '已 {{duration}}', { duration })
        : t('todo.issue_status_duration', '已停留 {{duration}}', { duration })}
    </span>
  )
}

export function IssueDetailMetadata({ model }: { model: IssueDetailViewModel }) {
  const {
    props,
    editorPort,
    extensions,
    t,
    showAssignee,
    editProps,
    editable,
    item,
    project,
    commentActions,
    fieldSaves,
    status,
    setSaveError,
    propertiesExpanded,
    setPropertiesExpanded,
    propertiesId,
    executionElapsedMinutes,
    executionElapsedLabel,
    statusLabel,
    canManageIssueSecurity,
    assigneeChanged,
    statusSelect,
    prioritySelect,
    assigneeSelect,
    scheduleRangeControl,
    statusValue,
    issueSecurityLabel,
    tagControls,
    railProps,
    workspaceProperties,
    priority,
    assigneeTarget,
    startDate,
    dueDate,
    tags,
    milestonePicker,
  } = model
  const desktopIssueLayout = props.desktopIssueLayout
  const statusEvent = desktopIssueLayout ? item?.status_history?.at(-1) : undefined
  const statusSince = statusEvent?.to_status === status ? statusEvent.at : undefined
  if (!item) return null
  const compactProperties =
    Number(!priority || priority === 'none') +
      Number(!startDate && !dueDate) +
      Number(!item.milestone_id) +
      Number(tags.length === 0) >=
    3
  const [tagFocused, setTagFocused] = useState(false)
  const propertyClass = cn(
    'task-detail-property',
    desktopIssueLayout && 'desktop-issue-property-chip'
  )
  const tagsProperty = item.cloud_project_id ? (
    desktopIssueLayout ? (
      <div className="desktop-issue-property-chip" data-empty={tags.length === 0 || undefined}>
        <span className="sr-only">{t('todo.project_tags', '标签')}</span>
        <Tooltip
          label={tags.length === 0 ? t('todo.add_tag', '添加标签') : tags.join(', ')}
          side="bottom"
          disabled={tagFocused || !editable}
        >
          <div
            className="desktop-issue-property-trigger desktop-issue-tag-field"
            onFocus={() => setTagFocused(true)}
            onBlur={event => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setTagFocused(false)
              }
            }}
          >
            <Tag size={16} aria-hidden="true" />
            {tagControls}
          </div>
        </Tooltip>
      </div>
    ) : (
      <RailProp label={t('todo.project_tags', '标签')} clickable={false} wrapValue>
        <span className="task-detail-workspace-tags w-full">{tagControls}</span>
      </RailProp>
    )
  ) : null

  return (
    <section
      className="task-detail-state-line task-detail-title-state"
      data-testid="cloud-todo-state-summary"
      data-status={status}
      aria-label={t('todo.current_state', '当前状态')}
    >
      <div
        className={desktopIssueLayout ? 'desktop-issue-properties' : 'contents'}
        data-testid={desktopIssueLayout ? 'issue-primary-metadata' : undefined}
      >
        <div
          className={desktopIssueLayout ? 'desktop-issue-primary-chips' : 'contents'}
          data-compact-empty={desktopIssueLayout && compactProperties ? true : undefined}
        >
          <dl className="task-detail-property-grid" data-testid="issue-property-grid">
            <div className={propertyClass}>
              <dt>{t('todo.issue_status', '状态')}</dt>
              <dd>
                <Tooltip
                  label={t('todo.change_status', '修改状态')}
                  side="bottom"
                  align="start"
                >
                  <span
                    className={cn(
                      'task-detail-state-primary relative',
                      desktopIssueLayout && 'desktop-issue-property-trigger'
                    )}
                  >
                    {desktopIssueLayout ? (
                      <>
                        <IssueStatusIcon status={status} />
                        <span className="desktop-issue-property-label">{statusLabel}</span>
                      </>
                    ) : (
                      statusValue
                    )}
                    {statusSince ? (
                      <IssueStatusDuration since={statusSince} status={status} t={t} />
                    ) : null}
                    {editable && !desktopIssueLayout ? (
                      <ChevronDown aria-hidden="true" size={12} />
                    ) : null}
                    {statusSelect}
                  </span>
                </Tooltip>
              </dd>
            </div>
            <div
              className={propertyClass}
              data-empty={(desktopIssueLayout && (!priority || priority === 'none')) || undefined}
            >
              <dt>{t('todo.issue_priority', '优先级')}</dt>
              <dd>{prioritySelect}</dd>
            </div>
            {showAssignee ? (
              <div
                className={cn(propertyClass, desktopIssueLayout && 'desktop-issue-assignee')}
                data-empty={(desktopIssueLayout && !assigneeTarget) || undefined}
              >
                <dt>{t('todo.assignee', '负责人')}</dt>
                <dd className="task-detail-property-assignee">
                  <span
                    className={
                      desktopIssueLayout
                        ? 'desktop-issue-assignee-content'
                        : 'task-detail-state-assignee'
                    }
                    data-testid="cloud-todo-state-assignee"
                  >
                    {assigneeSelect}
                  </span>
                  {item && !assigneeChanged ? extensions?.renderAssignmentReceipts?.(item) : null}
                </dd>
              </div>
            ) : null}
            <div
              className={propertyClass}
              data-empty={(desktopIssueLayout && !startDate && !dueDate) || undefined}
            >
              <dt>{t('todo.schedule_range', '时间范围')}</dt>
              <dd>
                {scheduleRangeControl(
                  desktopIssueLayout
                    ? 'desktop-issue-property-trigger'
                    : 'task-detail-state-due relative',
                  false
                )}
              </dd>
            </div>
            {milestonePicker ? (
              <div
                className={propertyClass}
                data-empty={(desktopIssueLayout && !item.milestone_id) || undefined}
              >
                <dt>{t('todo.milestone', '里程碑')}</dt>
                <dd>{milestonePicker}</dd>
              </div>
            ) : null}
          </dl>
          {desktopIssueLayout && tagsProperty}
        </div>
        <div
          className="task-detail-primary-metadata"
          data-testid={desktopIssueLayout ? undefined : 'issue-primary-metadata'}
        >
          {!desktopIssueLayout && tagsProperty}
          {railProps}
          {desktopIssueLayout && commentActions?.boardName
            ? (() => {
                const boardSuffix =
                  commentActions.currentColumns.length === 0
                    ? t('todo.comment_board_unmatched')
                    : commentActions.currentColumns
                        .filter(column => column !== statusLabel)
                        .join(' · ')
                return (
                  <span
                    className="desktop-issue-board-position desktop-issue-inline-action"
                    data-testid="issue-board-summary"
                  >
                    <Columns2 size={14} aria-hidden="true" />
                    {commentActions.boardName}
                    {boardSuffix ? ` · ${boardSuffix}` : null}
                  </span>
                )
              })()
            : null}
        </div>
        {workspaceProperties ? (
          <>
            <div className="task-detail-expanded-properties">
              <ControlButton
                variant="unstyled"
                type="button"
                className={cn(
                  'task-detail-workspace-properties-toggle',
                  desktopIssueLayout && 'desktop-issue-inline-action'
                )}
                data-testid="cloud-todo-more-properties"
                aria-expanded={propertiesExpanded}
                aria-controls={propertiesId}
                onClick={() => setPropertiesExpanded(current => !current)}
              >
                {t(
                  propertiesExpanded
                    ? desktopIssueLayout
                      ? 'todo.collapse'
                      : 'todo.collapse_properties'
                    : desktopIssueLayout
                      ? 'todo.issue_all_properties'
                      : 'todo.expand_properties'
                )}
                {!desktopIssueLayout ? (
                  <ChevronDown
                    className={cn('h-3.5 w-3.5', propertiesExpanded && 'rotate-180')}
                    aria-hidden="true"
                  />
                ) : null}
              </ControlButton>
              {!desktopIssueLayout ? (
                <div
                  id={propertiesId}
                  role="region"
                  aria-label={t('todo.more_properties', '更多信息')}
                  data-testid="cloud-todo-more-properties-popover"
                  hidden={!propertiesExpanded}
                >
                  {workspaceProperties}
                </div>
              ) : null}
            </div>
            {desktopIssueLayout ? (
              <div
                id={propertiesId}
                role="region"
                aria-label={t('todo.more_properties', '更多信息')}
                data-testid="cloud-todo-more-properties-popover"
                className="desktop-issue-more-properties-panel"
                hidden={!propertiesExpanded}
              >
                {workspaceProperties}
              </div>
            ) : null}
          </>
        ) : null}
        <div className="task-detail-property-secondary">
          {item && project?.project_store === 'backend' && canManageIssueSecurity ? (
            <SelectField<'open' | 'related'>
              testId="cloud-issue-security-level"
              accessibleLabel={t('todo.issue_security', '任务可见范围')}
              tooltip={t(
                'todo.issue_security_help',
                '可见范围：{{value}}。控制谁可以查看这个 Issue 的详情。',
                { value: issueSecurityLabel }
              )}
              appearance="plain"
              density="compact"
              hideChevron={desktopIssueLayout}
              value={item.security_level ?? 'open'}
              options={[
                {
                  value: 'open',
                  label: t('todo.issue_security_open', '项目可访问者可见'),
                  description: t(
                    'todo.issue_security_open_desc',
                    '所有能进入该项目的成员都可查看'
                  ),
                },
                {
                  value: 'related',
                  label: t('todo.issue_security_related', '仅相关人员可见'),
                  description: t(
                    'todo.issue_security_related_desc',
                    '仅创建人、负责人、已添加的参与者和项目管理员可见'
                  ),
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
          ) : desktopIssueLayout && project?.project_store === 'backend' ? (
            <span className="desktop-issue-inline-action">
              <Eye size={15} aria-hidden="true" />
              {issueSecurityLabel}
            </span>
          ) : null}
        </div>
      </div>
      {executionElapsedMinutes !== null ? (
        <span className="task-detail-state-metrics">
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
              <strong data-testid="cloud-todo-execution-duration">{executionElapsedLabel}</strong>
            </span>
          </Tooltip>
        </span>
      ) : null}
    </section>
  )
}
