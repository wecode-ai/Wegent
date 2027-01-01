import { Fragment, useMemo, useState, type ReactNode } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from '../controls/Collapsible'
import {
  IssueActivityItems,
  IssueCollapsedActivity,
  useNewestActivityFirst,
} from './IssueActivityFeed'
import { IssueActivityAvatar, IssueCreatedActivity } from './IssueActivityPresentation'
import {
  assignmentHistoryLabels,
  IssueAssignmentHistoryList,
  IssueStatusActivity,
  issueStatusHistoryLabels,
} from './IssueHistoryLists'
import {
  groupConsecutiveAgentProgressRows,
  type GroupedIssueActivityRow,
} from './groupAgentProgressRows'
import type { IssueActivity, IssueActivityRow } from './issueActivityTimeline'
import { formatIssueFullTimestamp, formatIssueTimestamp } from './issueTimestamp'

type CommentActivity = Extract<IssueActivity, { kind: 'comment' }>
type AssignmentActivity = Extract<IssueActivity, { kind: 'assignment' }>
type AgentProgressGroupRow = Extract<GroupedIssueActivityRow, { kind: 'agent-progress-group' }>

function AgentProgressGroup({
  group,
  open,
  onToggle,
  translate,
  renderUnreadDivider,
  renderComment,
}: {
  group: AgentProgressGroupRow
  open: boolean
  onToggle: (nextOpen: boolean) => void
  translate: CollaborationTranslate
  renderUnreadDivider?: (card: CommentActivity['card']) => ReactNode
  renderComment: (card: CommentActivity['card'], at: string) => ReactNode
}) {
  const newestFirst = useNewestActivityFirst()
  const summaryLabel = translate('activity.issue_agent_progress_updates', undefined, {
    count: group.items.length,
  })
  return (
    <div className="desktop-issue-agent-progress-group" data-testid="issue-agent-progress-group">
      <CollapsibleRoot open={open} onOpenChange={onToggle}>
        <CollapsibleTrigger
          className="desktop-issue-agent-progress-trigger"
          data-testid={`issue-agent-progress-trigger-${group.items[0].card.root.messageId}`}
          data-activity-collapsed-first-sequence={!open ? group.firstSequence : undefined}
          data-activity-collapsed-last-sequence={!open ? group.lastSequence : undefined}
        >
          <span className="desktop-issue-agent-progress-avatar" aria-hidden="true">
            <IssueActivityAvatar author={group.author} agent />
          </span>
          <span className="truncate font-medium text-text-secondary">{group.author}</span>
          <span aria-hidden="true" className="text-text-muted">
            ·
          </span>
          <span className="shrink-0 text-text-secondary">{summaryLabel}</span>
          <time dateTime={group.lastAt} className="shrink-0 tabular-nums text-text-muted">
            {formatIssueTimestamp(group.lastAt)}
          </time>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          {open ? (
            <div className="desktop-issue-agent-progress-list">
              <IssueActivityItems items={group.items}>
                {item => (
                  <Fragment key={item.card.root.messageId}>
                    {!newestFirst && renderUnreadDivider?.(item.card)}
                    {renderComment(item.card, item.at)}
                    {newestFirst && renderUnreadDivider?.(item.card)}
                  </Fragment>
                )}
              </IssueActivityItems>
            </div>
          ) : null}
        </CollapsiblePanel>
      </CollapsibleRoot>
    </div>
  )
}

function historyDayKey(at: string): string | null {
  const full = formatIssueFullTimestamp(at)
  const spaceIndex = full.indexOf(' ')
  return spaceIndex > 0 ? full.slice(0, spaceIndex) : null
}

export function IssueActivityTimelineRows({
  rows,
  creator,
  memberName,
  translate,
  expandLabel,
  onExpand,
  renderComment,
  renderUnreadDivider,
  renderAssignmentDetails,
  groupHistoryByDate = false,
  collapseAgentProgress = false,
  pinnedMessageIds,
  onProgressGroupOpen,
}: {
  rows: readonly IssueActivityRow[]
  creator: string
  memberName: (id: number | null) => string | null
  translate: CollaborationTranslate
  expandLabel: (count: number) => string
  onExpand: () => void
  renderComment: (card: CommentActivity['card'], at: string) => ReactNode
  renderUnreadDivider?: (card: CommentActivity['card']) => ReactNode
  renderAssignmentDetails?: (activity: AssignmentActivity) => ReactNode
  groupHistoryByDate?: boolean
  collapseAgentProgress?: boolean
  pinnedMessageIds?: ReadonlySet<string>
  onProgressGroupOpen?: () => void
}) {
  const [expandedProgressIds, setExpandedProgressIds] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const newestFirst = useNewestActivityFirst()
  const statusLabels = issueStatusHistoryLabels(translate)
  const assignmentLabels = assignmentHistoryLabels(translate)
  const displayRows: readonly GroupedIssueActivityRow[] = useMemo(
    () =>
      collapseAgentProgress
        ? groupConsecutiveAgentProgressRows(rows, {
            pinnedMessageIds,
            delegatedLabel: translate('activity.delegated_by_assistant'),
          })
        : rows,
    [collapseAgentProgress, pinnedMessageIds, rows, translate]
  )
  let previousDayKey: string | null = null
  let hasPreviousHistoryRow = false
  let collapsedCount = 0
  return (
    <div className="flex flex-col">
      {displayRows.map((item, rowIndex) => {
        const row = newestFirst ? displayRows[displayRows.length - 1 - rowIndex] : item
        if (row.kind === 'collapsed') {
          previousDayKey = null
          hasPreviousHistoryRow = false
          const suffix = collapsedCount === 0 ? '' : `-${collapsedCount}`
          collapsedCount += 1
          return (
            <IssueCollapsedActivity
              key={`collapsed-${row.firstSequence ?? 'none'}-${row.lastSequence ?? 'none'}-${rowIndex}`}
              firstSequence={row.firstSequence}
              lastSequence={row.lastSequence}
              label={expandLabel(row.count)}
              onExpand={onExpand}
              testIdSuffix={suffix}
            />
          )
        }
        if (row.kind === 'agent-progress-group') {
          previousDayKey = null
          hasPreviousHistoryRow = false
          const open =
            expandedProgressIds.size > 0 &&
            row.items.some(item => expandedProgressIds.has(item.card.root.messageId))
          return (
            <AgentProgressGroup
              key={row.key}
              group={row}
              open={open}
              onToggle={next => {
                setExpandedProgressIds(current => {
                  const updated = new Set(current)
                  for (const item of row.items) {
                    if (next) updated.add(item.card.root.messageId)
                    else updated.delete(item.card.root.messageId)
                  }
                  return updated
                })
                if (next) onProgressGroupOpen?.()
              }}
              translate={translate}
              renderUnreadDivider={renderUnreadDivider}
              renderComment={renderComment}
            />
          )
        }
        const activity = row.activity
        let dateGroup: 'same' | 'new' | undefined
        if (groupHistoryByDate && activity.kind !== 'comment') {
          const dayKey = historyDayKey(activity.at)
          if (hasPreviousHistoryRow) {
            dateGroup = dayKey && previousDayKey && dayKey === previousDayKey ? 'same' : 'new'
          }
          previousDayKey = dayKey
          hasPreviousHistoryRow = true
        } else if (activity.kind === 'comment') {
          previousDayKey = null
          hasPreviousHistoryRow = false
        }
        switch (activity.kind) {
          case 'created':
            return (
              <IssueCreatedActivity
                key="issue-created"
                author={creator}
                createdAt={activity.at}
                translate={translate}
                dateGroup={dateGroup}
              />
            )
          case 'status':
            return (
              <IssueStatusActivity
                key={`status-${activity.index}`}
                entry={activity.entry}
                index={activity.index}
                memberName={memberName}
                labels={statusLabels}
                dateGroup={dateGroup}
              />
            )
          case 'assignment':
            return (
              <div
                key={`assignment-${activity.index}`}
                data-testid={`cloud-task-assignment-event-${activity.index}`}
                data-history-same-day={dateGroup === 'same' ? 'true' : undefined}
                data-history-new-day={dateGroup === 'new' ? 'true' : undefined}
                className="task-detail-timeline-system-event"
              >
                <span className="task-detail-timeline-marker" aria-hidden="true" />
                <div className="task-detail-timeline-system-content flex flex-wrap items-center gap-2">
                  <IssueAssignmentHistoryList
                    entries={[activity.entry]}
                    memberName={memberName}
                    labels={assignmentLabels}
                  />
                  {renderAssignmentDetails?.(activity)}
                </div>
              </div>
            )
          case 'comment':
            if (activity.card.executionParentId) {
              return (
                <div
                  key={activity.card.root.messageId}
                  className="ms-4 min-w-0 border-s border-border ps-3 md:ms-8"
                  data-execution-parent={activity.card.executionParentId}
                >
                  {renderComment(activity.card, activity.at)}
                </div>
              )
            }
            return (
              <Fragment key={activity.card.root.messageId}>
                {!newestFirst && renderUnreadDivider?.(activity.card)}
                {renderComment(activity.card, activity.at)}
                {newestFirst && renderUnreadDivider?.(activity.card)}
              </Fragment>
            )
        }
      })}
    </div>
  )
}
