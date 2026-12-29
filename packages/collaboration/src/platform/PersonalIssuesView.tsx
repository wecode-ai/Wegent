import { CompositedSpinner } from '../issue-detail/CompositedSpinner'
import type { CollaborationIssue, CollaborationProject } from '../types'
import type {
  SharedWorkspaceApi,
  WorkspaceMyWorkItem,
  WorkspaceRuntimeTaskAddress,
  WorkspaceTaskBinding,
} from '../ports/SharedWorkspaceApi'
import { Button as ControlButton } from '../markdown/Button'
import type { ComponentProps, ReactNode, UIEvent } from 'react'
import { useContext, useMemo, useRef, useState } from 'react'
import { Inbox } from 'lucide-react'
import { IssueDetailDraftProvider } from '../issue-detail/IssueDetailDraft'
import { PersonalHome } from './PersonalHome'
import {
  MyWorkScopes,
  MyWorkFilters,
  MyWorkRouteContext,
  type MyWorkStatus,
} from './MyWorkControls'
import { navigationMessages } from './navigationMessages'
import { CollaborationSectionHeader } from './CollaborationSectionHeader'
import toolbar from './PersonalHomeToolbar.module.css'
import type { CollaborationPlatformHostAdapter } from './types'
import { PersonalIssueErrors } from './PersonalIssueErrors'
import { PersonalIssueList } from './PersonalIssueList'
import { CollaborationCollapsedSidebarControl } from './CollaborationSidebarControl'
import { usePersonalIssueSources, type UnassignedIssueSource } from './usePersonalIssueSources'
import { usePersonalHomeIssues, type PersonalHomeIssueOrder } from './usePersonalHomeIssues'
import type { SubscribePersonalIssueChanges } from './personalHomeIssuesSource'
import type { IndependentIssue, PersonalIssueScope } from './personalIssuesApi'

export interface PersonalHomeIssueDetailContext {
  presentation?: 'drawer'
  issue: WorkspaceMyWorkItem
  project: CollaborationProject
  active: boolean
  onUpdated(issue: WorkspaceMyWorkItem): void
  onOpenIssue(issue: CollaborationIssue): void
  onClose?(): void
  onExpandedChange?(expanded: boolean): void
  detailExpanded?: boolean
  onDetailExpandedChange?(expanded: boolean): void
  onOpenInProject?(): void
  taskRequest?: {
    key: string
    binding?: WorkspaceTaskBinding
    address?: WorkspaceRuntimeTaskAddress
  }
}

type IndependentIssueDrawerProps = {
  issueId: string
  expanded: boolean
  onExpandedChange(expanded: boolean): void
  onClose(): void
  onSaved(issue: IndependentIssue | null): void
  onOpenChildTask(issue: CollaborationIssue): void
  onOpenProjectIssue(projectId: string, issueId: string): void
}

export function PersonalIssuesView({
  scope,
  home,
  workbenchHeaderSlot: HeaderSlot,
  sources,
  projects,
  userId,
  currentUserName,
  localUserIds,
  active,
  onOpenIssue,
  onOpenProject,
  renderIssueDetail,
  independent,
  language,
  translate: t,
  renderActivity,
  renderIndependentIssue,
  independentSelection,
  subscribeChanges,
}: {
  scope: 'home' | 'assigned' | 'created' | 'participating'
  home?: Parameters<NonNullable<CollaborationPlatformHostAdapter['renderPersonalHome']>>[0]
  workbenchHeaderSlot?: ComponentProps<typeof PersonalHome>['workbenchHeaderSlot']
  sources: SharedWorkspaceApi[]
  projects: CollaborationProject[]
  userId: number
  currentUserName?: string
  localUserIds?: readonly (string | number)[]
  active: boolean
  onOpenIssue(issue: WorkspaceMyWorkItem): void
  onOpenProject(project: CollaborationProject): void
  renderIssueDetail?(context: PersonalHomeIssueDetailContext): ReactNode
  independent: (UnassignedIssueSource & { create?(): void }) | null
  language: string
  translate(key: string, options?: Record<string, string | number>): string
  renderActivity?: ComponentProps<typeof PersonalIssueList>['renderActivity']
  renderIndependentIssue?(props: IndependentIssueDrawerProps): ReactNode
  independentSelection?: { id?: string; select(id?: string): void }
  subscribeChanges?: SubscribePersonalIssueChanges
}) {
  const composerRegion = useRef<HTMLDivElement>(null)
  const navigateScope = useContext(MyWorkRouteContext)
  const [homeScope, setHomeScope] = useState<PersonalIssueScope>('assigned')
  const activeScope = scope === 'home' ? homeScope : scope
  const assignedOnly = activeScope === 'assigned'
  const [status, setStatus] = useState<MyWorkStatus>('open')
  const [excludeAssigned, setExcludeAssigned] = useState(false)
  const archived = status === 'archived'
  const showCompleted = status !== 'open'
  const heading = navigationMessages[language.startsWith('zh') ? 'zh-CN' : 'en'].myWork
  const [order, setOrder] = useState<PersonalHomeIssueOrder>('attention')
  const [expanded, setExpanded] = useState(false)
  const [detailExpanded, setDetailExpanded] = useState(false)
  const [selected, setSelected] = useState<{
    issue: WorkspaceMyWorkItem
    taskRequest?: PersonalHomeIssueDetailContext['taskRequest']
  }>()
  const [localIndependentId, setLocalIndependentId] = useState<string>()
  const independentId = independentSelection ? independentSelection.id : localIndependentId
  const setIndependentId = independentSelection?.select ?? setLocalIndependentId
  const [detailScope, setDetailScope] = useState({ userId, sources })
  if (
    detailScope.userId !== userId ||
    detailScope.sources.length !== sources.length ||
    detailScope.sources.some((source, index) => source !== sources[index])
  ) {
    setDetailScope({ userId, sources })
    setSelected(undefined)
    setLocalIndependentId(undefined)
    setExpanded(false)
  }
  const [recentCreation, setRecentCreation] = useState<{
    key: string
    issue: WorkspaceMyWorkItem
    scope: PersonalIssueScope
    order: PersonalHomeIssueOrder
  }>()
  const created = home?.createdIssue
  if (created && renderIssueDetail && recentCreation?.key !== created.key) {
    setRecentCreation({ key: created.key, issue: created.issue, scope: activeScope, order })
    setSelected({
      issue: created.issue,
      taskRequest: created.task ? { key: created.key, address: created.task } : undefined,
    })
  }
  const workSources = usePersonalIssueSources(sources, independent, archived)
  const state = usePersonalHomeIssues(
    workSources,
    active,
    assignedOnly,
    showCompleted,
    localUserIds ?? [userId],
    order,
    activeScope,
    home?.createdIssue
      ? { key: home.createdIssue.key, onHandled: home.onCreatedIssueHandled }
      : undefined,
    subscribeChanges
  )
  const byProjectId = useMemo(() => new Map(projects.map(row => [row.id, row])), [projects])
  const project = selected && byProjectId.get(selected.issue.cloud_project_id)
  const openIssue = (
    issue: WorkspaceMyWorkItem,
    taskRequest?: PersonalHomeIssueDetailContext['taskRequest']
  ) => {
    if (issue.can_view_detail === false) return
    if (!renderIssueDetail || !byProjectId.has(issue.cloud_project_id)) {
      onOpenIssue(issue)
      return
    }
    if (independentId) setIndependentId(undefined)
    setSelected({ issue, taskRequest })
  }
  const list: ComponentProps<typeof PersonalIssueList> = {
    userId,
    currentUserName,
    localUserIds,
    state,
    unassignedUserId: independent?.userId,
    projects: archived ? [] : projects,
    showCompleted,
    assignedOnly,
    onOpenIssue: issue => {
      if (issue.cloud_project_id) openIssue(issue)
      else {
        setSelected(undefined)
        setIndependentId(issue.id)
      }
    },
    selectedIssue: independentId ? { id: independentId, cloud_project_id: '' } : selected?.issue,
    recentIssue:
      recentCreation?.scope === activeScope && recentCreation.order === order && status === 'open'
        ? recentCreation.issue
        : undefined,
    onOpenProject,
    active,
    onOpenTask: (issue, binding) => openIssue(issue, { key: crypto.randomUUID(), binding }),
    order,
    language,
    translate: t,
    renderActivity,
  }
  const detailOpen = Boolean(
    (selected && project && renderIssueDetail) ||
    (independentId && independent?.api && renderIndependentIssue)
  )
  const handleListScroll = (event: UIEvent<HTMLElement>) => {
    if (!state.hasMore || !state.canAutoLoadMore) return
    const el = event.currentTarget
    if (el.scrollHeight <= el.clientHeight) return
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 120) {
      void state.loadMore({ retryFailed: false })
    }
  }
  const createAction = independent?.create && (
    <ControlButton
      variant="primary"
      size="sm"
      type="button"
      data-testid="personal-issues-create"
      onClick={independent.create}
      className="min-h-11 rounded-md bg-text-primary px-3 text-sm text-background md:min-h-8"
    >
      {t('independentIssues.create')}
    </ControlButton>
  )
  return (
    <IssueDetailDraftProvider scope={sources[0]}>
      <div
        className="issue-drawer-workspace relative flex h-full min-h-0 min-w-0 flex-1"
        data-testid={home ? 'personal-home' : undefined}
      >
        {home ? (
          <PersonalHome
            list={list}
            subtitle={t('personalHome.webSubtitle')}
            createIssue={home.createIssue}
            composerRegion={composerRegion}
            focusComposer={() => {
              const region = composerRegion.current
              const input = region?.querySelector<HTMLElement>(
                '[data-testid="personal-home-task-content"], [data-testid="collaboration-home-issue-content"]'
              )
              input?.focus()
            }}
            actions={home.actions}
            hideOnMobile={detailOpen}
            scrollOnMobile
            scope={activeScope}
            setScope={setHomeScope}
            status={status}
            setStatus={setStatus}
            allowArchived={Boolean(independent?.api)}
            setOrder={setOrder}
          />
        ) : (
          <main
            onScroll={handleListScroll}
            className={`min-h-0 min-w-0 flex-1 overflow-auto p-4 [scrollbar-gutter:stable] lg:p-5 ${detailOpen ? 'max-md:hidden' : ''}`}
            data-testid={`personal-issues-${scope}`}
          >
            <div className="mx-auto w-full max-w-6xl">
              {HeaderSlot ? (
                <HeaderSlot>
                  <CollaborationSectionHeader
                    className={`${toolbar.header} ${toolbar.docked} electron-titlebar-drag-region`}
                    icon={Inbox}
                    title={heading}
                    actions={createAction}
                  />
                </HeaderSlot>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <CollaborationCollapsedSidebarControl />
                    <h1 className="truncate text-heading-md font-medium">{heading}</h1>
                  </div>
                  {createAction}
                </div>
              )}
              <div
                className="my-4 flex flex-wrap items-center justify-between gap-2 border-b border-border"
                data-testid="personal-issues-toolbar"
              >
                {navigateScope && (
                  <MyWorkScopes scope={activeScope} onSelect={navigateScope} translate={t} routed />
                )}
                <div className={toolbar.order}>
                  <MyWorkFilters
                    prefix="personal-issues"
                    translate={t}
                    scope={activeScope}
                    status={status}
                    setStatus={setStatus}
                    order={order}
                    setOrder={setOrder}
                    loading={state.loading}
                    allowArchived={Boolean(independent?.api)}
                    excludeAssigned={excludeAssigned}
                    setExcludeAssigned={setExcludeAssigned}
                  />
                </div>
              </div>
              <PersonalIssueErrors state={state} translate={t} />
              <PersonalIssueList
                {...list}
                status={status}
                excludeAssigned={activeScope === 'participating' ? excludeAssigned : undefined}
                hideEmpty={archived && !independent?.api}
                showUnassignedEmpty={archived && Boolean(independent?.api)}
              />
              {state.hasMore ? (
                <div className="mt-2 flex justify-center border-t border-border/50 pt-4 pb-2">
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    disabled={!state.canLoadMore}
                    data-testid="personal-issues-load-more"
                    onClick={() => void state.loadMore({ retryFailed: true })}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-border bg-background px-4 text-xs font-medium text-text-secondary transition-colors hover:bg-muted hover:text-text-primary disabled:pointer-events-none disabled:opacity-60 md:min-h-8"
                  >
                    {state.loadingMore ? (
                      <CompositedSpinner aria-hidden="true" className="size-3 text-text-muted" />
                    ) : null}
                    <span>{t('personalHome.loadMore')}</span>
                  </ControlButton>
                </div>
              ) : null}
            </div>
          </main>
        )}
        {detailOpen ? (
          <div
            className={`collaboration-personal-home-detail relative flex min-h-0 min-w-0 shrink-0 flex-col border-l border-border ${expanded || detailExpanded ? 'w-full md:w-[min(75%,72rem)]' : 'w-full md:w-[min(44%,32rem)]'}`}
            data-testid="personal-issues-detail"
          >
            {selected && project && renderIssueDetail
              ? renderIssueDetail({
                  presentation: 'drawer',
                  onExpandedChange: setExpanded,
                  detailExpanded,
                  onDetailExpandedChange: setDetailExpanded,
                  issue: selected.issue,
                  project,
                  active,
                  taskRequest: selected.taskRequest,
                  onClose: () => setSelected(undefined),
                  onUpdated: issue => {
                    state.replaceIssue(issue)
                    setSelected(current =>
                      current?.issue.id === issue.id ? { ...current, issue } : current
                    )
                  },
                  onOpenIssue: issue => {
                    const target = byProjectId.get(issue.cloud_project_id)
                    openIssue({
                      ...issue,
                      project_name: target?.name ?? issue.project_name ?? '',
                      project_key: target?.project_key ?? '',
                      has_active_task: false,
                    })
                  },
                  onOpenInProject: () => onOpenIssue(selected.issue),
                })
              : independentId &&
                renderIndependentIssue?.({
                  issueId: independentId,
                  expanded: detailExpanded,
                  onExpandedChange: setDetailExpanded,
                  onClose: () => setIndependentId(undefined),
                  onOpenChildTask: issue => setIndependentId(issue.id),
                  onSaved: issue => {
                    state.reload()
                    if (!issue) setIndependentId(undefined)
                  },
                  onOpenProjectIssue: (projectId, issueId) => {
                    const project = byProjectId.get(projectId)
                    if (project)
                      onOpenIssue({
                        id: issueId,
                        cloud_project_id: projectId,
                      } as WorkspaceMyWorkItem)
                  },
                })}
          </div>
        ) : null}
      </div>
    </IssueDetailDraftProvider>
  )
}
