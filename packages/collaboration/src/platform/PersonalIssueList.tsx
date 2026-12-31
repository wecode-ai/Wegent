import { localizeStandardStatusName } from '../i18n'
import { parseChangeRequestUrl, type ParsedChangeRequestUrl } from '../changeRequestUrl'
import type { CollaborationProject } from '../types'
import type { WorkspaceMyWorkItem, WorkspaceTaskBinding } from '../ports/SharedWorkspaceApi'
import { extractComposerMarkdownSummary, type ComposerMarkdownSummarySegment } from '../composer'
import { resolveIssueCardAssignee } from '../issue-card/model'
import { AvatarMark } from '../issue-detail/IssueEditorControls'
import { IssuePriorityIcon } from '../issue-detail/IssueDetailControls'
import { formatIssueTimestamp } from '../issue-detail/issueTimestamp'
import { PersonalIssueGroupRows } from './PersonalIssueGroupRows'
import { PersonalIssueGroupsViewport } from './PersonalIssueGroupsViewport'
import {
  invitedIssuesGroupKey,
  usePersonalHomeGroups,
  type PersonalHomeGroupList,
  type PersonalHomeGroupConfig,
} from './personalHomeGroups'
export { personalHomeGroupKey } from './personalHomeGroups'
import { Button as ControlButton } from '../markdown/Button'
import {
  Bell,
  Bot,
  CheckCircle2,
  ChevronDown,
  Circle,
  CircleDashed,
  CircleDot,
  CircleSlash,
  Cloud,
  Contrast,
  FolderOpen,
  GitPullRequest,
} from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useCollaborationLink } from './CollaborationPageNavigation'
import { useClock } from '../clock'
import { personalHomeAssignmentAt, personalHomeAssignmentDuration } from './personalHomeAssignment'
import type { PersonalHomeIssueOrder, usePersonalHomeIssues } from './usePersonalHomeIssues'
import { hasPendingIssueInput, issueNeedsUser } from '../issueParticipation'
import { Tooltip } from '../controls/Tooltip'

type IssueActivityProps = {
  summary: ReactNode
  assignment: WorkspaceMyWorkItem['assignment_context']
  bindings: WorkspaceMyWorkItem['task_bindings']
  onOpenTask?(binding: WorkspaceTaskBinding): void
  issueId: string
  active: boolean
}

const SUMMARY_URL_TOKEN_PATTERN = /https?:\/\/[^\s<>()，。；：！？、（）【】「」『』]+/gi
const TRAILING_URL_PUNCTUATION = /[.,;:!?'"\]，。；：！？】」』）]+$/

export type ParsedIssueSummary = {
  refs: Array<{ key: string; label: string }>
  cleaned: string
}

function formatParsedChangeRequestRefs(
  parsedRefs: readonly ParsedChangeRequestUrl[]
): Array<{ key: string; label: string }> {
  const numberCounts = new Map<string, number>()
  const shortRepoCounts = new Map<string, number>()
  const repoWithOwnerCounts = new Map<string, number>()
  for (const ref of parsedRefs) {
    const id = `${ref.kind}:${ref.number}`
    numberCounts.set(id, (numberCounts.get(id) ?? 0) + 1)
    const shortKey = `${id}:${ref.shortRepo.toLowerCase()}`
    shortRepoCounts.set(shortKey, (shortRepoCounts.get(shortKey) ?? 0) + 1)
    const ownerKey = `${id}:${ref.repoWithOwner.toLowerCase()}`
    repoWithOwnerCounts.set(ownerKey, (repoWithOwnerCounts.get(ownerKey) ?? 0) + 1)
  }
  return parsedRefs.map(ref => {
    const id = `${ref.kind}:${ref.number}`
    const sigil = ref.kind === 'PR' ? '#' : '!'
    let label: string
    if ((numberCounts.get(id) ?? 0) <= 1) {
      label = `${ref.kind} ${sigil}${ref.number}`
    } else if ((shortRepoCounts.get(`${id}:${ref.shortRepo.toLowerCase()}`) ?? 0) <= 1) {
      label = `${ref.shortRepo}${sigil}${ref.number}`
    } else if ((repoWithOwnerCounts.get(`${id}:${ref.repoWithOwner.toLowerCase()}`) ?? 0) <= 1) {
      label = `${ref.repoWithOwner}${sigil}${ref.number}`
    } else {
      label = `${ref.host}/${ref.repoWithOwner}${sigil}${ref.number}`
    }
    return { key: ref.key, label }
  })
}

function cleanupSummaryText(value: string): string {
  return value
    .replace(/[（(]\s*[)）]/g, '')
    .replace(/^[,，、;；·\-\s]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function parseSummaryChangeRequests(text: string): ParsedIssueSummary {
  if (!text) return { refs: [], cleaned: '' }
  return parseSegmentsChangeRequests([{ kind: 'text', text }], 0)
}

function parseSegmentsChangeRequests(
  segments: readonly ComposerMarkdownSummarySegment[],
  skipNormalizedChars: number
): ParsedIssueSummary {
  if (!segments.length) return { refs: [], cleaned: '' }
  const seen = new Set<string>()
  const parsedRefs: ParsedChangeRequestUrl[] = []
  const registerParsed = (rawUrl: string): boolean => {
    const parsed = parseChangeRequestUrl(rawUrl)
    if (!parsed) return false
    if (seen.has(parsed.key)) return true
    if (parsedRefs.length >= 2) return false
    seen.add(parsed.key)
    parsedRefs.push(parsed)
    return true
  }

  // Strip the duplicate leading title prefix while keeping normalized whitespace accounting exact.
  let remainingSkip = skipNormalizedChars
  let prevWasSpace = true
  const sliceAfterTitle = (chunk: string): string => {
    if (remainingSkip <= 0) return chunk
    let index = 0
    while (index < chunk.length && remainingSkip > 0) {
      const ch = chunk[index]
      if (/\s/.test(ch)) {
        if (!prevWasSpace) {
          remainingSkip -= 1
          prevWasSpace = true
        }
      } else {
        remainingSkip -= 1
        prevWasSpace = false
      }
      index += 1
    }
    return chunk.slice(index)
  }

  const outputParts: Array<{ text: string; ordinary?: boolean }> = []
  const stripReferencePrefix = (text: string) =>
    text.replace(/(^|[\s(（])(?:关联\s*)?(?:pr|mr)(?:\s*[:：]\s*|\s+)$/i, '$1')
  const stripPreviousPrefix = () => {
    const previous = outputParts.at(-1)
    if (previous?.ordinary) previous.text = stripReferencePrefix(previous.text)
  }
  const processBareText = (chunk: string) => {
    let text = ''
    let cursor = 0
    for (const match of chunk.matchAll(SUMMARY_URL_TOKEN_PATTERN)) {
      const trailing = match[0].match(TRAILING_URL_PUNCTUATION)?.[0] ?? ''
      const candidate = trailing ? match[0].slice(0, -trailing.length) : match[0]
      const before = chunk.slice(cursor, match.index)
      text += registerParsed(candidate)
        ? stripReferencePrefix(before) + trailing
        : before + match[0]
      cursor = match.index + match[0].length
    }
    return text + chunk.slice(cursor)
  }

  for (const segment of segments) {
    if (segment.kind === 'link') {
      if (segment.explicit) {
        const matched = registerParsed(segment.url)
        const visibleLabel = sliceAfterTitle(segment.label)
        if (matched && segment.label.trim() === segment.url) {
          stripPreviousPrefix()
        } else {
          outputParts.push({ text: visibleLabel })
        }
      } else {
        const token = segment.url.match(SUMMARY_URL_TOKEN_PATTERN)?.[0] ?? segment.url
        const trailing = token.match(TRAILING_URL_PUNCTUATION)?.[0] ?? ''
        const matched = registerParsed(trailing ? token.slice(0, -trailing.length) : token)
        if (matched) stripPreviousPrefix()
        const visibleLabel = sliceAfterTitle(segment.label)
        outputParts.push({ text: processBareText(visibleLabel) })
      }
      continue
    }
    if (segment.code) {
      outputParts.push({ text: sliceAfterTitle(segment.text) })
      continue
    }
    // Register any bare URLs even if they sit inside the duplicate leading title,
    // while only emitting text after the title prefix.
    if (remainingSkip > 0) {
      processBareText(segment.text)
    }
    const visibleText = sliceAfterTitle(segment.text)
    if (visibleText) {
      outputParts.push({ text: processBareText(visibleText), ordinary: true })
    }
  }

  const joined = outputParts
    .map(part => part.text)
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  if (!parsedRefs.length) {
    return { refs: [], cleaned: joined }
  }
  return {
    refs: formatParsedChangeRequestRefs(parsedRefs),
    cleaned: cleanupSummaryText(joined),
  }
}

export function parseIssueDescriptionSummary(
  description: string,
  title: string
): ParsedIssueSummary {
  const normalizedTitle = title.trim().replace(/\s+/g, ' ')
  const { text, segments } = extractComposerMarkdownSummary(description)
  const following = text.charAt(normalizedTitle.length)
  const hasTitlePrefix =
    normalizedTitle.length > 0 &&
    !normalizedTitle.endsWith('…') &&
    text.startsWith(normalizedTitle) &&
    (!following || /\s/.test(following))
  return parseSegmentsChangeRequests(segments, hasTitlePrefix ? normalizedTitle.length : 0)
}

type CachedIssueSummaryEntry = {
  title: string
  description: string
  summary: ParsedIssueSummary
}

const MAX_CACHED_SUMMARIES = 240

function getCachedIssueSummary(
  cache: Map<string, CachedIssueSummaryEntry>,
  item: Pick<WorkspaceMyWorkItem, 'cloud_project_id' | 'id' | 'title' | 'description'>
): ParsedIssueSummary {
  const key = JSON.stringify([item.cloud_project_id, item.id])
  const cached = cache.get(key)
  if (cached && cached.title === item.title && cached.description === item.description) {
    cache.delete(key)
    cache.set(key, cached)
    return cached.summary
  }
  const summary = parseIssueDescriptionSummary(item.description, item.title)
  cache.delete(key)
  cache.set(key, { title: item.title, description: item.description, summary })
  if (cache.size > MAX_CACHED_SUMMARIES) cache.delete(cache.keys().next().value!)
  return summary
}

export function PersonalIssueStatusIcon({ status }: { status: string }) {
  const Icon =
    status === 'completed'
      ? CheckCircle2
      : status === 'in_progress'
        ? Contrast
        : status === 'in_review'
          ? CircleDot
          : status === 'cancelled'
            ? CircleSlash
            : status === 'inbox'
              ? CircleDashed
              : Circle
  return (
    <Icon
      aria-hidden="true"
      data-status={status}
      className="personal-home-status-icon h-3.5 w-3.5 shrink-0"
    />
  )
}

type PersonalIssueListProps = {
  userId: number
  currentUserName?: string
  localUserIds?: readonly (string | number)[]
  active: boolean
  onOpenTask?(issue: WorkspaceMyWorkItem, binding: WorkspaceTaskBinding): void
  hideEmpty?: boolean
  emptyState?: ReactNode
  recentIssue?: WorkspaceMyWorkItem
  revealRecentIssueInList?: boolean
  order: PersonalHomeIssueOrder
  state: ReturnType<typeof usePersonalHomeIssues>
  unassignedUserId?: number
  showUnassignedEmpty?: boolean
  status?: PersonalHomeGroupConfig['status']
  excludeAssigned?: boolean
  projects: CollaborationProject[]
  showCompleted: boolean
  assignedOnly: boolean
  onOpenIssue(issue: WorkspaceMyWorkItem): void
  onOpenProject?(project: CollaborationProject): void
  selectedIssue?: Pick<WorkspaceMyWorkItem, 'id' | 'cloud_project_id'>
  language: string
  translate(key: string, options?: Record<string, string | number>): string
  renderActivity?(props: IssueActivityProps): ReactNode
  groups?: PersonalHomeGroupList
  isGroupCollapsed?(key: string): boolean
  onToggleGroup?(groupKey: string): void
}

export function PersonalIssueList(props: PersonalIssueListProps) {
  return props.groups ? (
    <PersonalIssueListContent {...props} groups={props.groups} />
  ) : (
    <PersonalIssueListWithGroups {...props} />
  )
}

function PersonalIssueListWithGroups(props: PersonalIssueListProps) {
  const { groups } = usePersonalHomeGroups({
    ...props,
    pages: props.state.pages,
    changeLog: props.state.changeLog,
  })
  return <PersonalIssueListContent {...props} groups={groups} />
}

function PersonalIssueListContent({
  userId,
  currentUserName,
  localUserIds,
  state,
  unassignedUserId,
  onOpenIssue,
  onOpenProject,
  selectedIssue,
  active,
  onOpenTask,
  recentIssue,
  revealRecentIssueInList = true,
  hideEmpty = false,
  emptyState,
  language,
  translate: t,
  renderActivity,
  groups,
  isGroupCollapsed,
  onToggleGroup,
}: PersonalIssueListProps & { groups: PersonalHomeGroupList }) {
  const link = useCollaborationLink()
  const nowMs = useClock(active, { resolutionMs: 60_000 })
  const [revealedIssue, setRevealedIssue] = useState<string | null>(null)
  const recentGroupKey = recentIssue
    ? recentIssue.cloud_project_id
      ? String(recentIssue.cloud_project_id)
      : 'unassigned'
    : undefined
  const revealRecentCard = (row: HTMLTableRowElement | null) => {
    if (!row || !recentIssue || revealedIssue === recentIssue.id) return
    setRevealedIssue(recentIssue.id)
    if (revealRecentIssueInList) row.scrollIntoView?.({ block: 'nearest' })
    row.animate?.(
      [
        { backgroundColor: 'color-mix(in srgb, currentColor 8%, transparent)' },
        { backgroundColor: 'transparent' },
      ],
      { duration: 1600 }
    )
  }
  const [summaryCache] = useState(() => new Map<string, CachedIssueSummaryEntry>())
  const virtualized = state.hasMore || groups.visibleCount > 30
  return (
    <>
      {!hideEmpty &&
        !state.loading &&
        !state.error &&
        !groups.length &&
        (emptyState ?? (
          <p className="py-8 text-sm text-text-secondary">{t('personalHome.empty')}</p>
        ))}
      <PersonalIssueGroupsViewport
        groups={groups}
        recentGroupKey={recentGroupKey}
        renderGroup={(group, pinFirst, pinLast) => {
          const { project, count, key: groupKey } = group
          const invited = groupKey === invitedIssuesGroupKey && !project
          const groupName =
            project?.name ??
            t(invited ? 'personalHome.invitedIssues' : 'independentIssues.independent')
          const GroupIcon =
            invited || (project && project.project_store !== 'local') ? Cloud : FolderOpen
          const collapsed = Boolean(isGroupCollapsed?.(groupKey))
          const panelId = `personal-home-group-panel-${groupKey}`
          const toggleTestId = project
            ? `personal-home-project-toggle-${project.id}`
            : invited
              ? 'invited-issue-list-toggle'
              : 'independent-issue-list-toggle'
          return (
            <section
              key={groupKey}
              className="mb-4"
              data-collapsed={collapsed ? 'true' : undefined}
              data-issue-count={count}
              data-testid={
                project
                  ? `personal-home-project-${project.id}`
                  : invited
                    ? 'invited-issue-list'
                    : 'independent-issue-list'
              }
            >
              <h3 className="mb-1 flex items-center gap-1 text-xs font-medium text-text-secondary">
                {project && onOpenProject ? (
                  <>
                    {onToggleGroup ? (
                      <ControlButton
                        variant="unstyled"
                        type="button"
                        data-testid={toggleTestId}
                        aria-expanded={!collapsed}
                        aria-controls={panelId}
                        aria-label={t('personalHome.toggleGroup', {
                          name: groupName,
                        })}
                        onClick={() => onToggleGroup(groupKey)}
                        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-muted hover:text-text-primary md:h-7 md:w-7"
                      >
                        <ChevronDown
                          aria-hidden="true"
                          className={`h-3.5 w-3.5 transition-transform ${collapsed ? '-rotate-90' : ''}`}
                        />
                      </ControlButton>
                    ) : null}
                    <GroupIcon
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-text-muted"
                    />
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      data-testid={`personal-issues-project-${project.id}`}
                      className="min-h-11 min-w-11 truncate text-left text-xs font-medium text-text-secondary hover:text-text-primary hover:underline md:min-h-0 md:min-w-0"
                      {...link(
                        () => ({
                          projectId: project.id,
                          collaborationDomain:
                            project.project_store === 'local' ? 'local' : 'cloud',
                        }),
                        project.name,
                        () => onOpenProject(project)
                      )}
                    >
                      {groupName}
                    </ControlButton>
                    <span className="ml-1 rounded-full bg-muted px-1.5 py-px text-xs font-normal tabular-nums text-text-secondary">
                      {count}
                    </span>
                  </>
                ) : onToggleGroup ? (
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid={toggleTestId}
                    aria-expanded={!collapsed}
                    aria-controls={panelId}
                    onClick={() => onToggleGroup(groupKey)}
                    className="-mx-1.5 flex min-h-11 w-[calc(100%+12px)] items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs font-medium text-text-secondary transition-colors hover:bg-muted/70 hover:text-text-primary md:min-h-7"
                  >
                    <ChevronDown
                      aria-hidden="true"
                      className={`h-3.5 w-3.5 shrink-0 text-text-muted transition-transform ${collapsed ? '-rotate-90' : ''}`}
                    />
                    <GroupIcon
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-text-muted"
                    />
                    <span className="min-w-0 truncate">{groupName}</span>
                    <span className="rounded-full bg-muted px-1.5 py-px text-xs font-normal tabular-nums text-text-secondary">
                      {count}
                    </span>
                  </ControlButton>
                ) : (
                  <>
                    <GroupIcon
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-text-muted"
                    />
                    <span className="min-w-0 truncate">{groupName}</span>
                    <span className="rounded-full bg-muted px-1.5 py-px text-xs font-normal tabular-nums text-text-secondary">
                      {count}
                    </span>
                  </>
                )}
              </h3>
              <div id={panelId} hidden={collapsed}>
                {!collapsed && !count && !state.loading && !state.error ? (
                  <p className="py-3 text-sm text-text-secondary">{t('personalHome.empty')}</p>
                ) : null}
                {!collapsed && !!count && (
                  <PersonalIssueGroupRows
                    group={group}
                    projectStore={project?.project_store ?? 'backend'}
                    virtualized={virtualized}
                    pinFirst={pinFirst}
                    pinLast={pinLast}
                    revealFirst={groupKey === recentGroupKey && revealedIssue !== recentIssue?.id}
                    emptyLabel={t('personalHome.empty')}
                    issueLabel={t('todo.issue_column')}
                    statusLabel={t('todo.status')}
                    assignmentsLabel={t('todo.assignee')}
                    tagLabel={t('todo.tags')}
                    startAtLabel={t('todo.start_date')}
                    dueAtLabel={t('todo.end_date')}
                    updatedLabel={t('todo.updated_at')}
                    showIssueKey={Boolean(project)}
                    selectable={false}
                    showControls={false}
                    statusName={status => {
                      const name = project?.board_config?.statuses.find(
                        entry => entry.id === status
                      )?.name
                      return name
                        ? localizeStandardStatusName(status, name, (key, fallback) =>
                            t(key, { defaultValue: fallback ?? status })
                          )
                        : t(`todo.status_${status}`, { defaultValue: status })
                    }}
                    onOpen={onOpenIssue}
                    getRowOptions={item => {
                      const viewerIds =
                        project?.project_store === 'local'
                          ? (localUserIds ?? [userId])
                          : [
                              project
                                ? (project.current_user_id ?? userId)
                                : (unassignedUserId ?? userId),
                            ]
                      const assignedAt = personalHomeAssignmentAt(item, viewerIds)
                      const waiting = hasPendingIssueInput(item) && issueNeedsUser(item, viewerIds)
                      const parsedSummary = getCachedIssueSummary(summaryCache, item)
                      const summary = parsedSummary.cleaned ? (
                        <p className="line-clamp-1 whitespace-pre-wrap text-xs text-text-secondary">
                          {parsedSummary.cleaned}
                        </p>
                      ) : null
                      const resolvedAssignee = resolveIssueCardAssignee(item)
                      const assignedToViewer =
                        item.assignee_user_id != null &&
                        viewerIds.some(id => String(id) === String(item.assignee_user_id))
                      const isAgentAssignee = resolvedAssignee.assigneeKind === 'agent'
                      const canFallbackToViewer =
                        assignedToViewer &&
                        (resolvedAssignee.assigneeKind === null ||
                          resolvedAssignee.assigneeKind === 'user')
                      const trimmedCurrentUser = currentUserName?.trim() || ''
                      const assigneeName =
                        resolvedAssignee.assigneeName ??
                        (canFallbackToViewer ? trimmedCurrentUser || t('personalHome.me') : null)
                      const assigneeAvatar = assigneeName ? (
                        isAgentAssignee ? (
                          <span
                            aria-hidden="true"
                            className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-text-primary text-background"
                          >
                            <Bot className="h-3 w-3" />
                          </span>
                        ) : (
                          <AvatarMark name={assigneeName} size="xs" />
                        )
                      ) : undefined
                      const showPriority = item.priority === 'urgent' || item.priority === 'high'
                      const metaItems: ReactNode[] = []
                      if (project) {
                        metaItems.push(
                          <span
                            key="ref"
                            data-testid={`cloud-todo-card-reference-${item.id}`}
                            className="font-mono text-xs tabular-nums text-text-muted"
                          >
                            #{item.sequence_number}
                          </span>
                        )
                      }
                      if (showPriority) {
                        metaItems.push(
                          <span
                            key="priority"
                            className="inline-flex items-center gap-1 text-xs font-medium"
                          >
                            <IssuePriorityIcon priority={item.priority} size={12} />
                            <span className="issue-priority-label" data-priority={item.priority}>
                              {t(`todo.priority_${item.priority}`, {
                                defaultValue: item.priority,
                              })}
                            </span>
                          </span>
                        )
                      }
                      if (waiting) {
                        metaItems.push(
                          <span
                            key="waiting"
                            className="inline-flex items-center gap-1 text-xs font-medium text-text-primary"
                          >
                            <Bell aria-hidden="true" className="h-3 w-3" />
                            {t('personalHome.needsInput')}
                          </span>
                        )
                      }
                      if (assignedAt) {
                        metaItems.push(
                          <Tooltip
                            key="assigned"
                            label={new Date(assignedAt).toLocaleString(language) ?? ''}
                            onlyWhenTruncated="not-full"
                          >
                            <time
                              dateTime={assignedAt}
                              data-testid={`personal-home-assignment-age-${item.id}`}
                              className="text-xs text-text-secondary"
                            >
                              {t('personalHome.assignedFor', {
                                duration: personalHomeAssignmentDuration(
                                  assignedAt,
                                  language,
                                  nowMs
                                ),
                              })}
                            </time>
                          </Tooltip>
                        )
                      }
                      if (item.created_at) {
                        metaItems.push(
                          <time
                            key="created"
                            dateTime={item.created_at}
                            className="text-xs tabular-nums text-text-muted"
                          >
                            {formatIssueTimestamp(item.created_at)}
                          </time>
                        )
                      }
                      const meta = (
                        <>
                          {metaItems.map((entry, index) => (
                            <span key={index} className="inline-flex items-center gap-1.5">
                              {index > 0 ? (
                                <span aria-hidden="true" className="text-text-muted/60">
                                  ·
                                </span>
                              ) : null}
                              {entry}
                            </span>
                          ))}
                          {parsedSummary.refs.map(ref => (
                            <span
                              key={ref.key}
                              className="inline-flex items-center gap-1 rounded border border-border bg-surface px-1.5 py-px text-xs text-text-secondary"
                            >
                              <GitPullRequest
                                aria-hidden="true"
                                className="h-3 w-3 shrink-0 text-text-muted"
                              />
                              {ref.label}
                            </span>
                          ))}
                        </>
                      )
                      return {
                        buttonTestId: `${project || invited ? 'personal-home-issue' : 'independent-issue'}-${item.id}`,
                        assigneeName,
                        assigneeAvatar,
                        statusIcon: <PersonalIssueStatusIcon status={item.status} />,
                        hideInlineReference: true,
                        meta,
                        active:
                          selectedIssue?.id === item.id &&
                          selectedIssue.cloud_project_id === item.cloud_project_id,
                        ref:
                          item.id === recentIssue?.id && groupKey === recentGroupKey
                            ? revealRecentCard
                            : undefined,
                        details:
                          renderActivity?.({
                            summary,
                            assignment: item.assignment_context,
                            bindings: item.task_bindings,
                            onOpenTask: onOpenTask && (binding => onOpenTask(item, binding)),
                            issueId: item.id,
                            active,
                          }) ?? summary,
                      }
                    }}
                  />
                )}
              </div>
            </section>
          )
        }}
      />
    </>
  )
}
