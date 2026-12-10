import { localizeStandardStatusName } from '../i18n'
import type { CollaborationProject } from '../types'
import type { WorkspaceMyWorkItem, WorkspaceTaskBinding } from '../ports/SharedWorkspaceApi'
import { extractComposerMarkdownSummary, type ComposerMarkdownSummarySegment } from '../composer'
import { resolveIssueCardAssignee } from '../issue-card/model'
import { AvatarMark } from '../issue-detail/IssueEditorControls'
import { IssuePriorityIcon } from '../issue-detail/IssueDetailControls'
import { formatIssueTimestamp } from '../issue-detail/issueTimestamp'
import { ProjectIssueTable } from './ProjectIssueTable'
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
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useClock } from '../clock'
import { personalHomeAssignmentAt, personalHomeAssignmentDuration } from './personalHomeAssignment'
import type { PersonalHomeIssueOrder, usePersonalHomeIssues } from './usePersonalHomeIssues'
import { issueNeedsUser, pendingIssueHumanRequests } from '../issueParticipation'

type IssueActivityProps = {
  summary: ReactNode
  assignment: WorkspaceMyWorkItem['assignment_context']
  bindings: WorkspaceMyWorkItem['task_bindings']
  onOpenTask?(binding: WorkspaceTaskBinding): void
  issueId: string
  active: boolean
}

export function personalHomeGroupKey(project: CollaborationProject | null): string {
  return project ? String(project.id) : 'unassigned'
}

export function collectPersonalHomeGroups({
  items,
  projects,
  userId,
  localUserIds,
  assignedOnly,
  showCompleted,
  showUnassignedEmpty,
  recentIssue,
  order,
}: {
  items: readonly WorkspaceMyWorkItem[]
  projects: readonly CollaborationProject[]
  userId: number
  localUserIds?: readonly (string | number)[]
  assignedOnly: boolean
  showCompleted: boolean
  showUnassignedEmpty?: boolean
  recentIssue?: WorkspaceMyWorkItem
  order: PersonalHomeIssueOrder
}): Array<{ project: CollaborationProject | null; items: WorkspaceMyWorkItem[] }> {
  const visibleItems = recentIssue
    ? [
        items.find(
          item =>
            item.id === recentIssue.id && item.cloud_project_id === recentIssue.cloud_project_id
        ) ?? recentIssue,
        ...items.filter(
          item =>
            item.id !== recentIssue.id || item.cloud_project_id !== recentIssue.cloud_project_id
        ),
      ]
    : [...items]
  const compareItems = (left: WorkspaceMyWorkItem, right: WorkspaceMyWorkItem) => {
    if (left.id === right.id && left.cloud_project_id === right.cloud_project_id) return 0
    if (left.id === recentIssue?.id) return -1
    if (right.id === recentIssue?.id) return 1
    const a = left.attention_order
    const b = right.attention_order
    return (
      (a?.[0] ?? 3) - (b?.[0] ?? 3) ||
      (a?.[1] ?? 4) - (b?.[1] ?? 4) ||
      ((Date.parse(b?.[2] ?? right.updated_at) || 0) -
        (Date.parse(a?.[2] ?? left.updated_at) || 0)) *
        (order === 'assignment' ? -1 : 1) ||
      right.id.localeCompare(left.id)
    )
  }
  const orderedItems = visibleItems.filter(item => item.cloud_project_id).sort(compareItems)
  const itemsByProject = new Map<string, WorkspaceMyWorkItem[]>()
  for (const item of orderedItems) {
    const key = String(item.cloud_project_id)
    const bucket = itemsByProject.get(key) ?? []
    bucket.push(item)
    itemsByProject.set(key, bucket)
  }
  const groups: Array<{ project: CollaborationProject | null; items: WorkspaceMyWorkItem[] }> =
    projects
      .map(project => ({
        project,
        items: (itemsByProject.get(String(project.id)) ?? []).filter(
          item =>
            String(item.cloud_project_id) === String(project.id) &&
            (item.id === recentIssue?.id ||
              !assignedOnly ||
              (item.assignee_user_id != null &&
                (project.project_store === 'local'
                  ? (localUserIds ?? [userId])
                  : [project.current_user_id ?? userId]
                ).some(id => String(item.assignee_user_id) === String(id)))) &&
            !item.archived_at &&
            (showCompleted || !['completed', 'cancelled'].includes(item.status))
        ),
      }))
      .filter(group => group.items.length)
      .sort(
        (left, right) =>
          Number(right.project.id === recentIssue?.cloud_project_id) -
            Number(left.project.id === recentIssue?.cloud_project_id) ||
          (order === 'attention'
            ? Number(right.items.some(item => item.attention_order?.[0] === 0)) -
              Number(left.items.some(item => item.attention_order?.[0] === 0))
            : compareItems(left.items[0], right.items[0]))
      )
  const unassignedItems = visibleItems.filter(item => !item.cloud_project_id)
  if (showUnassignedEmpty || unassignedItems.length)
    groups.unshift({ project: null, items: unassignedItems })
  return groups
}

const SUMMARY_URL_TOKEN_PATTERN = /https?:\/\/[^\s<>()，。；：！？、（）【】「」『』]+/gi
const TRAILING_URL_PUNCTUATION = /[.,;:!?'"\]，。；：！？】」』）]+$/
const CHANGE_REQUEST_SUBPAGES = new Set(['files', 'commits', 'checks', 'diffs', 'changes'])

type ParsedChangeRequestRef = {
  key: string
  kind: 'PR' | 'MR'
  number: string
  host: string
  shortRepo: string
  repoWithOwner: string
}

function parseChangeRequestUrl(rawUrl: string): ParsedChangeRequestRef | null {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length < 4) return null
  const lastSegment = segments[segments.length - 1].toLowerCase()
  const end = CHANGE_REQUEST_SUBPAGES.has(lastSegment) ? segments.length - 1 : segments.length
  if (end < 4) return null
  const number = segments[end - 1]
  if (!/^\d+$/.test(number)) return null
  const marker = segments[end - 2].toLowerCase()
  const host = url.host.toLowerCase()
  if (marker === 'pull') {
    const repoSegments = segments.slice(0, end - 2)
    if (repoSegments.length < 2) return null
    const repoPath = `${host}/${repoSegments.join('/').toLowerCase()}`
    return {
      key: `${repoPath}:PR:${number}`,
      kind: 'PR',
      number,
      host,
      shortRepo: repoSegments[repoSegments.length - 1],
      repoWithOwner: repoSegments.join('/'),
    }
  }
  if (marker === 'merge_requests' && end >= 5 && segments[end - 3] === '-') {
    const repoSegments = segments.slice(0, end - 3)
    if (repoSegments.length < 1) return null
    const repoPath = `${host}/${repoSegments.join('/').toLowerCase()}`
    return {
      key: `${repoPath}:MR:${number}`,
      kind: 'MR',
      number,
      host,
      shortRepo: repoSegments[repoSegments.length - 1],
      repoWithOwner: repoSegments.join('/'),
    }
  }
  return null
}

export type ParsedIssueSummary = {
  refs: Array<{ key: string; label: string }>
  cleaned: string
}

function formatParsedChangeRequestRefs(
  parsedRefs: readonly ParsedChangeRequestRef[]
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
    .replace(/^(?:关联\s*)?(?:pr|mr)(?:\s*[:：]\s*|\s+|$)/i, '')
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
  const parsedRefs: ParsedChangeRequestRef[] = []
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

  const outputParts: string[] = []
  const processBareText = (chunk: string) =>
    chunk.replace(SUMMARY_URL_TOKEN_PATTERN, match => {
      const trailing = match.match(TRAILING_URL_PUNCTUATION)?.[0] ?? ''
      const candidate = trailing ? match.slice(0, -trailing.length) : match
      return registerParsed(candidate) ? trailing : match
    })

  for (const segment of segments) {
    if (segment.kind === 'link') {
      if (segment.explicit) {
        const matched = registerParsed(segment.url)
        const visibleLabel = sliceAfterTitle(segment.label)
        if (!(matched && segment.label.trim() === segment.url)) {
          outputParts.push(visibleLabel)
        }
      } else {
        const token = segment.url.match(SUMMARY_URL_TOKEN_PATTERN)?.[0] ?? segment.url
        const trailing = token.match(TRAILING_URL_PUNCTUATION)?.[0] ?? ''
        registerParsed(trailing ? token.slice(0, -trailing.length) : token)
        const visibleLabel = sliceAfterTitle(segment.label)
        outputParts.push(processBareText(visibleLabel))
      }
      continue
    }
    if (segment.code) {
      outputParts.push(sliceAfterTitle(segment.text))
      continue
    }
    // Register any bare URLs even if they sit inside the duplicate leading title,
    // while only emitting text after the title prefix.
    if (remainingSkip > 0) {
      processBareText(segment.text)
    }
    const visibleText = sliceAfterTitle(segment.text)
    if (visibleText) {
      outputParts.push(processBareText(visibleText))
    }
  }

  const joined = outputParts.join('').replace(/\s+/g, ' ').trim()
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

function summaryItemKey(item: Pick<WorkspaceMyWorkItem, 'cloud_project_id' | 'id'>): string {
  return `${item.cloud_project_id}\0${item.id}`
}

function buildSummaryCache(
  items: readonly WorkspaceMyWorkItem[],
  previous?: ReadonlyMap<string, CachedIssueSummaryEntry>
): Map<string, CachedIssueSummaryEntry> {
  const next = new Map<string, CachedIssueSummaryEntry>()
  for (const item of items) {
    const key = summaryItemKey(item)
    const cached = previous?.get(key)
    if (cached && cached.title === item.title && cached.description === item.description) {
      next.set(key, cached)
    } else {
      next.set(key, {
        title: item.title,
        description: item.description,
        summary: parseIssueDescriptionSummary(item.description, item.title),
      })
    }
  }
  return next
}

function PersonalIssueStatusIcon({ status }: { status: string }) {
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

export function PersonalIssueList({
  userId,
  currentUserName,
  localUserIds,
  state,
  unassignedUserId,
  showUnassignedEmpty,
  projects,
  showCompleted,
  assignedOnly,
  onOpenIssue,
  onOpenProject,
  selectedIssue,
  active,
  onOpenTask,
  recentIssue,
  hideEmpty = false,
  emptyState,
  order,
  language,
  translate: t,
  renderActivity,
  groups: precomputedGroups,
  collapsedGroupKeys,
  onToggleGroup,
}: {
  userId: number
  currentUserName?: string
  localUserIds?: readonly (string | number)[]
  active: boolean
  onOpenTask?(issue: WorkspaceMyWorkItem, binding: WorkspaceTaskBinding): void
  hideEmpty?: boolean
  emptyState?: ReactNode
  recentIssue?: WorkspaceMyWorkItem
  order: PersonalHomeIssueOrder
  state: ReturnType<typeof usePersonalHomeIssues>
  unassignedUserId?: number
  showUnassignedEmpty?: boolean
  projects: CollaborationProject[]
  showCompleted: boolean
  assignedOnly: boolean
  onOpenIssue(issue: WorkspaceMyWorkItem): void
  onOpenProject?(project: CollaborationProject): void
  selectedIssue?: Pick<WorkspaceMyWorkItem, 'id' | 'cloud_project_id'>
  language: string
  translate(key: string, options?: Record<string, string | number>): string
  renderActivity?(props: IssueActivityProps): ReactNode
  groups?: ReturnType<typeof collectPersonalHomeGroups>
  collapsedGroupKeys?: ReadonlySet<string>
  onToggleGroup?(groupKey: string): void
}) {
  const nowMs = useClock(active, { resolutionMs: 60_000 })
  const recentCard = useRef<HTMLTableRowElement>(null)
  const revealedIssue = useRef<string | null>(null)
  const recentGroupKey = recentIssue
    ? recentIssue.cloud_project_id
      ? String(recentIssue.cloud_project_id)
      : 'unassigned'
    : undefined
  const recentGroupCollapsed = Boolean(recentGroupKey && collapsedGroupKeys?.has(recentGroupKey))
  useLayoutEffect(() => {
    if (!recentIssue || recentGroupCollapsed || !recentCard.current || revealedIssue.current === recentIssue.id) {
      return
    }
    revealedIssue.current = recentIssue.id
    recentCard.current.scrollIntoView?.({ block: 'nearest' })
    recentCard.current.animate?.(
      [
        { backgroundColor: 'color-mix(in srgb, currentColor 8%, transparent)' },
        { backgroundColor: 'transparent' },
      ],
      { duration: 1600 }
    )
  }, [recentIssue, recentGroupCollapsed])
  const groups =
    precomputedGroups ??
    collectPersonalHomeGroups({
      items: state.items,
      projects,
      userId,
      localUserIds,
      assignedOnly,
      showCompleted,
      showUnassignedEmpty,
      recentIssue,
      order,
    })
  const [summaryCache, setSummaryCache] = useState<{
    items: readonly WorkspaceMyWorkItem[]
    map: Map<string, CachedIssueSummaryEntry>
  }>(() => ({
    items: state.items,
    map: buildSummaryCache(state.items),
  }))
  let activeSummaryMap = summaryCache.map
  if (summaryCache.items !== state.items) {
    activeSummaryMap = buildSummaryCache(state.items, summaryCache.map)
    setSummaryCache({ items: state.items, map: activeSummaryMap })
  }
  return (
    <>
      {!hideEmpty &&
        !state.loading &&
        !state.error &&
        !groups.length &&
        (emptyState ?? (
          <p className="py-8 text-sm text-text-secondary">{t('personalHome.empty')}</p>
        ))}
      {groups.map(({ project, items }) => {
        const groupKey = personalHomeGroupKey(project)
        const groupName = project?.name ?? t('independentIssues.independent')
        const GroupIcon = project && project.project_store !== 'local' ? Cloud : FolderOpen
        const collapsed = Boolean(collapsedGroupKeys?.has(groupKey))
        const panelId = `personal-home-group-panel-${groupKey}`
        const toggleTestId = project
          ? `personal-home-project-toggle-${project.id}`
          : 'independent-issue-list-toggle'
        return (
          <section
            key={groupKey}
            className="mb-4"
            data-collapsed={collapsed ? 'true' : undefined}
            data-testid={project ? `personal-home-project-${project.id}` : 'independent-issue-list'}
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
                      aria-label={t('personalHome.toggleGroup', { name: groupName })}
                      onClick={() => onToggleGroup(groupKey)}
                      className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-muted hover:text-text-primary md:h-7 md:w-7"
                    >
                      <ChevronDown
                        aria-hidden="true"
                        className={`h-3.5 w-3.5 transition-transform ${collapsed ? '-rotate-90' : ''}`}
                      />
                    </ControlButton>
                  ) : null}
                  <GroupIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid={`personal-issues-project-${project.id}`}
                    className="min-h-11 min-w-11 truncate text-left text-xs font-medium text-text-secondary hover:text-text-primary hover:underline md:min-h-0 md:min-w-0"
                    onClick={() => onOpenProject(project)}
                  >
                    {groupName}
                  </ControlButton>
                  <span className="ml-1 rounded-full bg-muted px-1.5 py-px text-xs font-normal tabular-nums text-text-secondary">
                    {items.length}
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
                  <GroupIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  <span className="min-w-0 truncate">{groupName}</span>
                  <span className="rounded-full bg-muted px-1.5 py-px text-xs font-normal tabular-nums text-text-secondary">
                    {items.length}
                  </span>
                </ControlButton>
              ) : (
                <>
                  <GroupIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  <span className="min-w-0 truncate">{groupName}</span>
                  <span className="rounded-full bg-muted px-1.5 py-px text-xs font-normal tabular-nums text-text-secondary">
                    {items.length}
                  </span>
                </>
              )}
            </h3>
            <div id={panelId} hidden={collapsed}>
            {!collapsed && !items.length && !state.loading && !state.error ? (
              <p className="py-3 text-sm text-text-secondary">{t('personalHome.empty')}</p>
            ) : null}
            {!collapsed && !!items.length && (
              <ProjectIssueTable
                issues={items}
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
                  const waiting =
                    pendingIssueHumanRequests(item).length > 0 && issueNeedsUser(item, viewerIds)
                  const cachedSummary = activeSummaryMap.get(summaryItemKey(item))
                  const parsedSummary =
                    cachedSummary &&
                    cachedSummary.title === item.title &&
                    cachedSummary.description === item.description
                      ? cachedSummary.summary
                      : parseIssueDescriptionSummary(item.description, item.title)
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
                          {t(`todo.priority_${item.priority}`, { defaultValue: item.priority })}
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
                      <time
                        key="assigned"
                        dateTime={assignedAt}
                        data-testid={`personal-home-assignment-age-${item.id}`}
                        title={new Date(assignedAt).toLocaleString(language)}
                        className="text-xs text-text-secondary"
                      >
                        {t('personalHome.assignedFor', {
                          duration: personalHomeAssignmentDuration(assignedAt, language, nowMs),
                        })}
                      </time>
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
                    buttonTestId: `${project ? 'personal-home-issue' : 'independent-issue'}-${item.id}`,
                    assigneeName,
                    assigneeAvatar,
                    statusIcon: <PersonalIssueStatusIcon status={item.status} />,
                    hideInlineReference: true,
                    meta,
                    active:
                      selectedIssue?.id === item.id &&
                      selectedIssue.cloud_project_id === item.cloud_project_id,
                    ref:
                      item.id === recentIssue?.id
                        ? row => {
                            recentCard.current = row
                          }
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
      })}
    </>
  )
}
