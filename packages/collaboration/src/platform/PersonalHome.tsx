import { ArrowUpDown, ChevronsDownUp, ChevronsUpDown, Inbox, Search } from 'lucide-react'
import { useState, type ComponentProps, type ReactNode, type Ref, type UIEvent } from 'react'
import { SelectContent, SelectItem, SelectRoot, SelectTrigger } from '../controls/SelectParts'
import { normalizeSelectValue } from '../controls/selectValue'
import { CompositedSpinner } from '../issue-detail/CompositedSpinner'
import { Button as ControlButton } from '../markdown/Button'
import { CollaborationSectionHeader } from './CollaborationSectionHeader'
import { navigationMessages } from './navigationMessages'
import { PersonalIssueErrors } from './PersonalIssueErrors'
import { PersonalIssueList } from './PersonalIssueList'
import { usePersonalHomeGroups } from './personalHomeGroups'
import { PersonalHomeGroupOverrides } from './personalHomeGroupLayout'
import type { PersonalHomeIssueOrder } from './usePersonalHomeIssues'

export function PersonalHome({
  list,
  createIssue,
  composerRegion,
  focusComposer,
  headerAction,
  workbench = false,
  onSearchIssues,
  subtitle,
  firstUse,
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
  focusComposer(): void
  headerAction?: ReactNode
  workbench?: boolean
  onSearchIssues?(): void
  subtitle?: string
  firstUse: boolean
  hideOnMobile?: boolean
  scrollOnMobile?: boolean
  setAssignedOnly(value: boolean): void
  setShowCompleted(value: boolean): void
  setOrder(value: PersonalHomeIssueOrder): void
}) {
  const { assignedOnly, showCompleted, order, state, translate: t } = list
  const labels = navigationMessages[list.language.startsWith('zh') ? 'zh-CN' : 'en']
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
    pages: state.pages,
    changeLog: state.changeLog,
    defaultCollapsed: collapseState.defaultCollapsed,
    collapseOverrides: collapseState.overrides,
  })
  const isGroupCollapsed = (key: string) =>
    collapseState.defaultCollapsed !== collapseState.overrides.has(key)
  const countFilterKey = `${list.userId}:${showCompleted}:${state.revision}`
  const activeScopeKey = assignedOnly ? 'assigned' : 'participating'
  const settledCountText =
    !state.loading && !state.error ? `${visibleCount}${state.hasMore ? '+' : ''}` : undefined
  const [scopeCounts, setScopeCounts] = useState<{
    filterKey: string
    assigned?: string
    participating?: string
  }>({ filterKey: countFilterKey })
  if (scopeCounts.filterKey !== countFilterKey) {
    setScopeCounts({
      filterKey: countFilterKey,
      ...(settledCountText !== undefined ? { [activeScopeKey]: settledCountText } : {}),
    })
  } else if (settledCountText !== undefined && scopeCounts[activeScopeKey] !== settledCountText) {
    setScopeCounts({
      ...scopeCounts,
      [activeScopeKey]: settledCountText,
    })
  }
  const hasMultipleGroups = groups.length >= 2
  const [hadMultipleGroups, setHadMultipleGroups] = useState(false)
  if (!state.loading && !state.error && hadMultipleGroups !== hasMultipleGroups) {
    setHadMultipleGroups(hasMultipleGroups)
  }
  const reserveToggleAll = hasMultipleGroups || (state.loading && hadMultipleGroups)
  const allGroupsCollapsed =
    groups.length > 0 &&
    (collapseState.defaultCollapsed ? visibleOverrides === 0 : visibleOverrides === groups.length)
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
    if (!state.hasMore || !state.canAutoLoadMore) return
    const el = event.currentTarget
    if (el.scrollHeight <= el.clientHeight) return
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 120) {
      void state.loadMore({ retryFailed: false })
    }
  }

  return (
    <section
      tabIndex={-1}
      aria-busy={state.loading}
      data-testid="personal-home-items-region"
      onScroll={handleScroll}
      className={`min-w-0 flex-1 flex-col ${scrollOnMobile ? 'overflow-auto [scrollbar-gutter:stable]' : 'lg:overflow-auto lg:[scrollbar-gutter:stable]'} ${hideOnMobile ? 'hidden md:flex' : 'flex'}`}
    >
      {workbench && (
        <CollaborationSectionHeader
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
                  onClick={onSearchIssues}
                  className="gap-1.5 px-2 text-text-secondary"
                >
                  <Search aria-hidden="true" />
                  {labels.findIssues}
                </ControlButton>
              )}
              {headerAction}
            </>
          }
        />
      )}
      <div
        className={
          workbench ? 'mx-auto w-full max-w-[77em] px-4 py-4 md:px-6' : 'w-full max-w-6xl p-5'
        }
      >
        {!workbench && (
          <header className="mb-4 flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
              <h1 className="text-heading-md font-medium">{t('personalHome.title')}</h1>
              <p className="text-xs text-text-secondary">
                {subtitle ?? t('personalHome.subtitle')}
              </p>
            </div>
            {headerAction}
          </header>
        )}
        <div ref={composerRegion} className="mb-4" data-testid="personal-home-create">
          {createIssue}
        </div>
        <div
          hidden={firstUse}
          className={
            firstUse
              ? 'hidden'
              : `mb-3 flex flex-wrap items-center justify-between gap-2 ${workbench ? 'border-b border-border' : ''}`
          }
        >
          <div
            role="group"
            aria-label={t('personalHome.issueScope')}
            className={`flex min-w-0 flex-wrap items-center ${workbench ? 'gap-x-5' : 'gap-1'}`}
          >
            {[
              { value: true, label: 'assigned' as const },
              { value: false, label: 'participating' as const },
            ].map(option => {
              const selected = assignedOnly === option.value
              const countBadge =
                scopeCounts.filterKey === countFilterKey ? scopeCounts[option.label] : undefined
              return (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  key={option.label}
                  data-testid={`personal-home-scope-${option.label}`}
                  aria-pressed={selected}
                  onClick={() => setAssignedOnly(option.value)}
                  className={
                    workbench
                      ? 'inline-flex min-h-11 items-center gap-1.5 border-b-2 border-transparent text-base text-text-secondary transition-colors hover:text-text-primary aria-pressed:border-text-primary aria-pressed:font-medium aria-pressed:text-text-primary md:min-h-10'
                      : `inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium transition-colors md:min-h-8 ${selected ? 'bg-muted text-text-primary' : 'text-text-secondary hover:bg-muted/70 hover:text-text-primary'}`
                  }
                >
                  <span>
                    {workbench ? labels[option.label] : t(`personalHome.${option.label}`)}
                  </span>
                  {countBadge !== undefined && (!workbench || countBadge !== '0') ? (
                    <span
                      className={
                        workbench
                          ? 'inline-grid min-h-5 min-w-5 place-items-center rounded-md bg-muted px-1 text-xs font-medium tabular-nums text-text-secondary'
                          : `rounded-full px-1.5 py-px text-xs font-normal tabular-nums ${selected ? 'bg-background/90 text-text-secondary' : 'bg-muted/80 text-text-muted'}`
                      }
                    >
                      {countBadge}
                    </span>
                  ) : null}
                </ControlButton>
              )
            })}
          </div>
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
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
                className="wework-native-select rounded-md px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary"
              />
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
            {reserveToggleAll ? (
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="personal-home-toggle-all-groups"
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
                <span>
                  {t(
                    allGroupsCollapsed
                      ? 'personalHome.expandAllGroups'
                      : 'personalHome.collapseAllGroups'
                  )}
                </span>
              </ControlButton>
            ) : null}
          </div>
        </div>
        <PersonalIssueErrors state={state} translate={t} />
        <div className={state.loading && !groups.length ? 'min-h-48' : undefined}>
          <PersonalIssueList
            hideEmpty={firstUse}
            groups={groups}
            isGroupCollapsed={isGroupCollapsed}
            onToggleGroup={toggleGroup}
            emptyState={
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
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="personal-home-empty-action"
                  className="mt-2 min-h-11 rounded-md px-2 text-sm text-text-primary hover:bg-muted md:min-h-8"
                  onClick={() => {
                    if (assignedOnly || !showCompleted) {
                      setAssignedOnly(false)
                      setShowCompleted(true)
                    } else {
                      focusComposer()
                    }
                  }}
                >
                  {t(
                    assignedOnly || !showCompleted
                      ? 'personalHome.viewAllParticipation'
                      : 'personalHome.startWriting'
                  )}
                </ControlButton>
              </div>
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
