import {
  ArrowUpDown,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleCheck,
  Inbox,
  LayoutTemplate,
  Search,
  SquarePen,
} from 'lucide-react'
import {
  Fragment,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
  type Ref,
  type UIEvent,
} from 'react'
import { SelectContent, SelectItem, SelectRoot, SelectTrigger } from '../controls/SelectParts'
import { Tooltip } from '../controls/Tooltip'
import { normalizeSelectValue } from '../controls/selectValue'
import { CompositedSpinner } from '../issue-detail/CompositedSpinner'
import { Button as ControlButton } from '../markdown/Button'
import styles from './CollaborationSection.module.css'
import { CollaborationSectionHeader } from './CollaborationSectionHeader'
import type { PersonalHomeActions } from './types'
import { navigationMessages } from './navigationMessages'
import { PersonalIssueErrors } from './PersonalIssueErrors'
import { PersonalIssueList } from './PersonalIssueList'
import { usePersonalHomeGroups } from './personalHomeGroups'
import { PersonalHomeGroupOverrides } from './personalHomeGroupLayout'
import { isPersonalHomeProgrammaticScroll, setPersonalHomeScrollTop } from './personalHomeScroll'
import toolbar from './PersonalHomeToolbar.module.css'
import type { PersonalHomeIssueOrder } from './usePersonalHomeIssues'

const homeScopes = ['assigned', 'participating'] as const
const workbenchScopes = [...homeScopes, 'completed'] as const

function HomeStartActions({
  actions,
  labels,
}: {
  actions: PersonalHomeActions
  labels: (typeof navigationMessages)[keyof typeof navigationMessages]
}) {
  const id = useId()
  const entries = [
    {
      action: actions.createIssue,
      label: labels.newIssue,
      hint: labels.issueHint,
      Icon: SquarePen,
      key: 'create-issue',
      variant: 'primary',
    },
    {
      action: actions.browseTemplates,
      label: labels.browseTemplates,
      hint: labels.workflowHint,
      Icon: LayoutTemplate,
      key: 'browse-templates',
      variant: 'outline',
    },
  ] as const
  return (
    <div className={toolbar.start} data-testid="personal-home-start">
      {entries.map(
        ({ action, label, hint, Icon, key, variant }) =>
          action && (
            <div className={toolbar.entry} key={key}>
              <ControlButton
                type="button"
                variant={variant}
                size="sm"
                data-testid={'personal-home-' + key}
                aria-describedby={id + key}
                onClick={action}
              >
                <Icon aria-hidden="true" />
                {label}
              </ControlButton>
              <p id={id + key} className="text-sm leading-5 text-text-secondary">
                {hint}
              </p>
            </div>
          )
      )}
    </div>
  )
}

function WorkbenchEmptyState({
  labels,
  scope,
  hasMore,
  start,
}: {
  start: ReactNode
  labels: (typeof navigationMessages)[keyof typeof navigationMessages]
  scope: (typeof workbenchScopes)[number]
  hasMore: boolean
}) {
  return (
    <div
      data-testid={hasMore ? 'personal-home-no-matches-yet' : 'personal-home-empty'}
      className="rounded-xl bg-text-primary/[0.034] px-4 py-3 text-base"
    >
      {hasMore ? (
        labels.noMatchesYet
      ) : scope === 'assigned' ? (
        <>
          <p className="flex items-center gap-2">
            <CircleCheck aria-hidden="true" className="size-4 shrink-0" />
            {labels.noPending}
          </p>
          {start ?? (
            <p className="mt-0.5 text-sm leading-5 text-text-secondary">{labels.noPendingHint}</p>
          )}
        </>
      ) : scope === 'participating' ? (
        labels.noFollowing
      ) : (
        labels.noCompleted
      )}
    </div>
  )
}

export function PersonalHome({
  list,
  createIssue,
  composerRegion,
  composerOpen,
  onToggleComposer,
  focusComposer,
  headerAction,
  workbenchHeaderSlot,
  workbench = false,
  onSearchIssues,
  subtitle,
  actions,
  hideOnMobile,
  scrollOnMobile,
  setAssignedOnly,
  setShowCompleted,
  setOrder,
}: {
  list: Omit<
    ComponentProps<typeof PersonalIssueList>,
    'hideEmpty' | 'emptyState' | 'groups' | 'isGroupCollapsed' | 'onToggleGroup'
  >
  createIssue: ReactNode
  composerRegion?: Ref<HTMLDivElement>
  composerOpen?: boolean
  onToggleComposer?(): void
  focusComposer(): void
  headerAction?: ReactNode
  workbenchHeaderSlot?: ComponentType<{ children: ReactNode }>
  workbench?: boolean
  onSearchIssues?(): void
  subtitle?: string
  actions?: PersonalHomeActions
  hideOnMobile?: boolean
  scrollOnMobile?: boolean
  setAssignedOnly(value: boolean): void
  setShowCompleted(value: boolean): void
  setOrder(value: PersonalHomeIssueOrder): void
}) {
  const { assignedOnly, showCompleted, order, state, translate: t } = list
  const HeaderSlot = workbenchHeaderSlot ?? Fragment
  const labels = navigationMessages[list.language.startsWith('zh') ? 'zh-CN' : 'en']
  const composerId = useId()
  const region = useRef<HTMLElement>(null)
  const listPanel = useRef<HTMLDivElement>(null)
  const lastScrollTop = useRef(0)
  const openScope = assignedOnly ? 'assigned' : 'participating'
  const activeScopeKey = workbench && showCompleted ? 'completed' : openScope
  const selectScope = (scope: (typeof workbenchScopes)[number]) => {
    if (scope === activeScopeKey) return
    const owner = region.current
    const panel = listPanel.current
    if (workbench && owner && panel && owner.scrollTop > 0) {
      // Start the new list at its first item without revealing the title or composer.
      const delta = panel.getBoundingClientRect().top - owner.getBoundingClientRect().top
      if (delta < 0) setPersonalHomeScrollTop(owner, owner.scrollTop + delta)
    }
    setAssignedOnly(scope === 'assigned')
    if (workbench) setShowCompleted(scope === 'completed')
  }
  const [collapseState, setCollapseState] = useState<{
    defaultCollapsed: boolean
    overrides: PersonalHomeGroupOverrides
  }>(() => ({
    defaultCollapsed: false,
    overrides: new PersonalHomeGroupOverrides(),
  }))
  const [expandedRecentIssueId, setExpandedRecentIssueId] = useState<string>()
  const recentIssueGroupKey = list.recentIssue
    ? list.recentIssue.cloud_project_id
      ? String(list.recentIssue.cloud_project_id)
      : 'unassigned'
    : undefined
  if (list.recentIssue && list.recentIssue.id !== expandedRecentIssueId) {
    setExpandedRecentIssueId(list.recentIssue.id)
    if (recentIssueGroupKey) {
      const isRecentCollapsed = collapseState.defaultCollapsed
        ? !collapseState.overrides.has(recentIssueGroupKey)
        : collapseState.overrides.has(recentIssueGroupKey)
      if (isRecentCollapsed) {
        setCollapseState({
          defaultCollapsed: collapseState.defaultCollapsed,
          overrides: collapseState.overrides.toggle(recentIssueGroupKey),
        })
      }
    }
  }
  const { groups, visibleCount, visibleOverrides } = usePersonalHomeGroups({
    ...list,
    workbenchScope: workbench ? activeScopeKey : undefined,
    pages: state.pages,
    changeLog: state.changeLog,
    defaultCollapsed: collapseState.defaultCollapsed,
    collapseOverrides: collapseState.overrides,
  })
  const isGroupCollapsed = (key: string) =>
    collapseState.defaultCollapsed !== collapseState.overrides.has(key)
  const countFilterKey = `${list.userId}:${showCompleted}:${state.revision}`
  const settledCountText =
    !state.loading && !state.error ? `${visibleCount}${state.hasMore ? '+' : ''}` : undefined
  const [scopeCounts, setScopeCounts] = useState<{
    filterKey: string
    assigned?: string
    participating?: string
  }>({ filterKey: countFilterKey })
  if (!workbench && scopeCounts.filterKey !== countFilterKey) {
    setScopeCounts({
      filterKey: countFilterKey,
      ...(settledCountText !== undefined ? { [openScope]: settledCountText } : {}),
    })
  } else if (
    !workbench &&
    settledCountText !== undefined &&
    scopeCounts[openScope] !== settledCountText
  ) {
    setScopeCounts({
      ...scopeCounts,
      [openScope]: settledCountText,
    })
  }
  // A mixed page cannot establish a total for the selected workbench filter.
  const counts = workbench
    ? {
        [activeScopeKey]: visibleCount && !state.hasMore ? settledCountText : undefined,
      }
    : scopeCounts
  const hasMultipleGroups = groups.length >= 2
  const [hadMultipleGroups, setHadMultipleGroups] = useState(false)
  if (!state.loading && !state.error && hadMultipleGroups !== hasMultipleGroups) {
    setHadMultipleGroups(hasMultipleGroups)
  }
  const reserveToggleAll = hasMultipleGroups || (state.loading && hadMultipleGroups)
  const allGroupsCollapsed =
    groups.length > 0 &&
    (collapseState.defaultCollapsed ? visibleOverrides === 0 : visibleOverrides === groups.length)
  const toggleGroupsLabel = t(
    allGroupsCollapsed ? 'personalHome.expandAllGroups' : 'personalHome.collapseAllGroups'
  )
  const toggleGroup = (key: string) =>
    setCollapseState(current => ({
      defaultCollapsed: current.defaultCollapsed,
      overrides: current.overrides.toggle(key),
    }))
  const toggleAllGroups = () =>
    setCollapseState({
      defaultCollapsed: !allGroupsCollapsed,
      overrides: new PersonalHomeGroupOverrides(),
    })
  const handleScroll = (event: UIEvent<HTMLElement>) => {
    const el = event.currentTarget
    const top = el.scrollTop
    const scrollingDown = top > lastScrollTop.current
    lastScrollTop.current = top
    if (workbench && (isPersonalHomeProgrammaticScroll(el) || !scrollingDown)) return
    if (!state.hasMore || !state.canAutoLoadMore || el.scrollHeight <= el.clientHeight) return
    if (el.scrollHeight - top - el.clientHeight <= 120) {
      void state.loadMore({ retryFailed: false })
    }
  }

  const starterOnly = !list.projects.length && !list.unassignedUserId && Boolean(createIssue)
  const start =
    assignedOnly &&
    !showCompleted &&
    !state.hasMore &&
    !(composerOpen && createIssue) &&
    (actions?.createIssue || actions?.browseTemplates) ? (
      <HomeStartActions actions={actions} labels={labels} />
    ) : null
  const newIssue = !createIssue && actions?.createIssue && (
    <ControlButton
      type="button"
      variant="ghost"
      size="icon"
      data-testid="collaboration-first-issue-create"
      aria-label={labels.newIssue}
      onClick={actions.createIssue}
    >
      <SquarePen aria-hidden="true" />
    </ControlButton>
  )
  const composer = createIssue && (
    <div
      ref={composerRegion}
      id={composerId}
      hidden={workbench && !composerOpen}
      className={workbench ? `w-full shrink-0 ${styles.body} ${toolbar.composer}` : 'mb-4'}
      data-testid="personal-home-create"
    >
      {(!workbench || composerOpen !== undefined) && createIssue}
    </div>
  )

  return (
    <section
      ref={region}
      tabIndex={-1}
      aria-busy={state.loading}
      data-testid="personal-home-items-region"
      onScroll={handleScroll}
      className={`min-w-0 flex-1 flex-col ${workbench ? toolbar.region : ''} ${scrollOnMobile ? 'overflow-auto [scrollbar-gutter:stable]' : 'lg:overflow-auto lg:[scrollbar-gutter:stable]'} ${hideOnMobile ? 'hidden md:flex' : 'flex'}`}
    >
      {workbench && (
        <HeaderSlot>
          <CollaborationSectionHeader
            className={
              workbenchHeaderSlot
                ? `${toolbar.header} ${toolbar.docked} electron-titlebar-drag-region`
                : toolbar.header
            }
            icon={Inbox}
            title={labels.myWork}
            actions={
              <>
                {onSearchIssues && (
                  <ControlButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="personal-home-search"
                    aria-label={labels.findIssues}
                    onClick={onSearchIssues}
                    className={`${toolbar.search} gap-1.5 px-2 text-text-secondary`}
                  >
                    <Search aria-hidden="true" />
                    <span>{labels.findIssues}</span>
                  </ControlButton>
                )}
                {newIssue}
                {onToggleComposer && createIssue && (
                  <ControlButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="personal-home-toggle-create"
                    aria-label={composerOpen ? labels.closeComposer : labels.projectWork}
                    tooltip={composerOpen ? labels.closeComposer : labels.openComposer}
                    aria-controls={composerId}
                    aria-expanded={Boolean(composerOpen)}
                    onClick={() => {
                      if (!composerOpen && region.current)
                        setPersonalHomeScrollTop(region.current, 0)
                      onToggleComposer()
                    }}
                    className={`${toolbar.projectWork} gap-1.5 px-2 text-text-secondary aria-expanded:bg-muted aria-expanded:text-text-primary`}
                  >
                    <SquarePen aria-hidden="true" />
                    <span>{composerOpen ? labels.closeComposer : labels.projectWork}</span>
                  </ControlButton>
                )}
                {headerAction}
              </>
            }
          />
        </HeaderSlot>
      )}
      {workbench && composer}
      <div
        ref={listPanel}
        className={workbench ? `w-full ${styles.body} ${toolbar.list}` : 'w-full max-w-6xl p-5'}
      >
        {!workbench && (
          <header className="mb-4 flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
              <h1 className="text-heading-md font-medium">{t('personalHome.title')}</h1>
              <p className="text-xs text-text-secondary">
                {subtitle ?? t('personalHome.subtitle')}
              </p>
            </div>
            {newIssue}
            {headerAction}
          </header>
        )}
        {!workbench && composer}
        <div
          hidden={starterOnly}
          className={
            starterOnly
              ? 'hidden'
              : `flex flex-wrap items-center justify-between gap-2 ${workbench ? `${toolbar.filters} mb-4 border-b border-border` : 'mb-3'}`
          }
        >
          <div
            role="group"
            aria-label={t('personalHome.issueScope')}
            className={`flex min-w-0 flex-wrap items-center ${workbench ? `${styles.scopes} ${toolbar.scopes}` : 'gap-1'}`}
          >
            {(workbench ? workbenchScopes : homeScopes).map(scope => {
              const selected = activeScopeKey === scope
              const countBadge = scope === 'completed' ? undefined : counts[scope]
              return (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  key={scope}
                  data-testid={`personal-home-scope-${scope}`}
                  aria-pressed={selected}
                  onClick={() => selectScope(scope)}
                  className={
                    workbench
                      ? '-mb-px inline-flex items-center gap-1.5 rounded-none border border-transparent text-text-secondary transition-colors hover:text-text-primary aria-pressed:border-b-2 aria-pressed:border-b-text-primary aria-pressed:font-[580] aria-pressed:text-text-primary'
                      : `inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium transition-colors md:min-h-8 ${selected ? 'bg-muted text-text-primary' : 'text-text-secondary hover:bg-muted/70 hover:text-text-primary'}`
                  }
                >
                  <span>{workbench ? labels[scope] : t(`personalHome.${scope}`)}</span>
                  {countBadge !== undefined && (
                    <span
                      className={
                        workbench
                          ? 'inline-grid min-h-5 min-w-5 place-items-center rounded-md bg-muted px-1 text-xs font-medium tabular-nums text-text-secondary'
                          : `rounded-full px-1.5 py-px text-xs font-normal tabular-nums ${selected ? 'bg-background/90 text-text-secondary' : 'bg-muted/80 text-text-muted'}`
                      }
                    >
                      {countBadge}
                    </span>
                  )}
                </ControlButton>
              )
            })}
          </div>
          {workbench && (
            <div className={toolbar.compactScope}>
              <SelectRoot<(typeof workbenchScopes)[number]>
                value={activeScopeKey}
                onValueChange={value => {
                  if (value !== null) selectScope(value)
                }}
              >
                <SelectTrigger
                  appearance="plain"
                  density="compact"
                  aria-label={t('personalHome.issueScope')}
                  data-testid="personal-home-scope-select"
                  className="min-w-0 px-0 text-base font-medium"
                >
                  <span className="truncate">{labels[activeScopeKey]}</span>
                </SelectTrigger>
                <SelectContent>
                  {workbenchScopes.map(scope => (
                    <SelectItem key={scope} value={scope}>
                      {labels[scope]}
                      {scope !== 'completed' && counts[scope] && ` (${counts[scope]})`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </SelectRoot>
            </div>
          )}
          <div
            className={
              workbench && !visibleCount && !state.hasMore && !state.loading && !state.error
                ? 'hidden'
                : `${workbench ? toolbar.order : ''} flex min-w-0 max-w-full flex-wrap items-center gap-1`
            }
          >
            <CompositedSpinner
              role="img"
              aria-label={t('personalHome.loading')}
              aria-hidden={!state.loading}
              className={`mr-1 size-3 text-text-secondary ${state.loading ? '' : 'invisible'}`}
            />
            <SelectRoot
              value={normalizeSelectValue(order)}
              onValueChange={selectedValue => {
                if (selectedValue !== null) return setOrder(selectedValue as PersonalHomeIssueOrder)
              }}
            >
              <Tooltip label={t(`personalHome.sort_${order}`)} disabled={!workbench}>
                <SelectTrigger
                  density="dense"
                  appearance="plain"
                  leadingIcon={
                    <ArrowUpDown
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-text-muted"
                    />
                  }
                  aria-label={t('personalHome.sort')}
                  data-testid="personal-home-sort"
                  className={`${toolbar.sort} wework-native-select rounded-md px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary`}
                />
              </Tooltip>
              <SelectContent align="end" className="min-w-36 p-1">
                {(['attention', 'assignment', 'activity', 'priority'] as const).map(value => (
                  <SelectItem
                    key={value}
                    value={String(value)}
                    className="px-2 py-1 text-xs md:min-h-8"
                  >
                    {t(`personalHome.sort_${value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </SelectRoot>
            {!workbench && (
              <SelectRoot
                value={normalizeSelectValue(showCompleted ? 'all' : 'open')}
                onValueChange={selectedValue => {
                  if (selectedValue !== null) return setShowCompleted(selectedValue === 'all')
                }}
              >
                <SelectTrigger
                  density="dense"
                  appearance="plain"
                  aria-label={t('personalHome.filter')}
                  data-testid="personal-home-filter"
                  className="wework-native-select rounded-md px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary"
                />
                <SelectContent align="end" className="min-w-28 p-1">
                  <SelectItem value="open" className="px-2 py-1 text-xs md:min-h-8">
                    {t('personalHome.open')}
                  </SelectItem>
                  <SelectItem value="all" className="px-2 py-1 text-xs md:min-h-8">
                    {t('personalHome.all')}
                  </SelectItem>
                </SelectContent>
              </SelectRoot>
            )}
            {reserveToggleAll ? (
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="personal-home-toggle-all-groups"
                aria-label={toggleGroupsLabel}
                aria-pressed={allGroupsCollapsed}
                aria-hidden={!hasMultipleGroups || undefined}
                disabled={!hasMultipleGroups}
                tabIndex={hasMultipleGroups ? undefined : -1}
                onClick={toggleAllGroups}
                className={`inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-xs whitespace-nowrap text-text-secondary transition-colors hover:bg-muted hover:text-text-primary md:min-h-7 ${hasMultipleGroups ? '' : 'pointer-events-none invisible'}`}
              >
                {allGroupsCollapsed ? (
                  <ChevronsUpDown
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-text-muted"
                  />
                ) : (
                  <ChevronsDownUp
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-text-muted"
                  />
                )}
                <span>{toggleGroupsLabel}</span>
              </ControlButton>
            ) : null}
          </div>
        </div>
        <PersonalIssueErrors state={state} translate={t} />
        <div className={state.loading && !groups.length ? 'min-h-48' : undefined}>
          <PersonalIssueList
            hideEmpty={starterOnly}
            groups={groups}
            isGroupCollapsed={isGroupCollapsed}
            onToggleGroup={toggleGroup}
            emptyState={
              workbench ? (
                <WorkbenchEmptyState
                  labels={labels}
                  scope={activeScopeKey}
                  hasMore={state.hasMore}
                  start={start}
                />
              ) : (
                <div data-testid="personal-home-empty" className="py-6">
                  <p className="text-base text-text-secondary">
                    {t(
                      assignedOnly
                        ? 'personalHome.emptyAssigned'
                        : showCompleted
                          ? 'personalHome.emptyParticipation'
                          : 'personalHome.emptyUnfinished'
                    )}
                  </p>
                  {start}
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid="personal-home-empty-action"
                    className="mt-2 min-h-11 rounded-md px-2 text-sm text-text-primary hover:bg-muted md:min-h-8"
                    onClick={() => {
                      if (assignedOnly || !showCompleted) {
                        setAssignedOnly(false)
                        setShowCompleted(true)
                      } else if (createIssue) focusComposer()
                      else actions?.createIssue?.()
                    }}
                  >
                    {t(
                      assignedOnly || !showCompleted
                        ? 'personalHome.viewAllParticipation'
                        : 'personalHome.startWriting'
                    )}
                  </ControlButton>
                </div>
              )
            }
            {...list}
          />
        </div>
        {state.hasMore && (
          <div className="mt-2 flex justify-center border-t border-border/50 pt-4 pb-2">
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="personal-home-load-more"
              disabled={!state.canLoadMore}
              onClick={() => void state.loadMore({ retryFailed: true })}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-border bg-background px-4 text-xs font-medium text-text-secondary transition-colors hover:bg-muted hover:text-text-primary disabled:pointer-events-none disabled:opacity-60 md:min-h-8"
            >
              {state.loadingMore ? (
                <CompositedSpinner aria-hidden="true" className="size-3 text-text-muted" />
              ) : null}
              <span>{t('personalHome.loadMore')}</span>
            </ControlButton>
          </div>
        )}
      </div>
    </section>
  )
}
