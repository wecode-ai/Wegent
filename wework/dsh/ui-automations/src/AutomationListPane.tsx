import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { Automation } from '@/types/automation'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  Bell,
  Bot,
  CalendarDays,
  ChevronDown,
  CircleAlert,
  ClipboardList,
  Clock,
  FileSearch,
  Loader2,
  PauseCircle,
  Plus,
  Search,
  X,
} from 'lucide-react'
import { memo, useMemo, useRef, useState, type ReactNode } from 'react'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import { SearchableSelect } from '@wegent/collaboration/controls/SearchableSelect'
import {
  sameSchedule,
  scheduleItemKey,
  type ScheduleIndex,
  type ScheduleGroup,
} from './scheduleDirectory'
import type { AutomationDraft } from './automationDraft'
import { createScheduleFormatter } from './formatScheduleSummary'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
export type StatusFilter = 'all' | 'active' | 'paused'

type Template = Pick<AutomationDraft, 'name' | 'prompt' | 'cronExpression' | 'cronTime'>

const searchFields = new WeakMap<Automation, string[]>()

function matchesSchedule(item: Automation, text: string) {
  let fields = searchFields.get(item)
  if (!fields) {
    fields = [item.name, item.description, item.prompt]
      .filter(Boolean)
      .map(field => field.toLocaleLowerCase())
    searchFields.set(item, fields)
  }
  return fields.some(field => field.includes(text))
}

function filterGroups(
  directory: ScheduleIndex | undefined,
  automations: Automation[],
  executor: string,
  status: StatusFilter,
  query: string
) {
  const groups: ScheduleGroup[] = []
  const text = query.trim().toLocaleLowerCase()
  const selected = directory?.groups.get(executor)
  const source = selected
    ? [selected]
    : (directory?.groups.values() ?? [{ key: '', name: '', items: automations }])
  for (const group of source) {
    if (!group.items.length) continue
    const searchItems = text && !group.name.toLocaleLowerCase().includes(text)
    const items =
      status === 'all' && !searchItems
        ? group.items
        : group.items.filter(item => {
            if (status !== 'all' && item.enabled !== (status === 'active')) return false
            return !searchItems || matchesSchedule(item, text)
          })
    if (items.length) groups.push({ ...group, items })
  }
  return groups
}

export const AutomationListPane = memo(function AutomationListPane({
  automations,
  directory,
  deviceNames,
  directoryIncomplete,
  query,
  status,
  onFilterChange,
  selected,
  rowFocusRequest,
  locale,
  loading,
  pending,
  error,
  detailOpen,
  mobileDetailOpen,
  onQueryChange,
  onSelect,
  onCreate,
  onReviewTemplate,
  calendar = false,
}: {
  automations: Automation[]
  directory?: ScheduleIndex
  deviceNames?: ReadonlyMap<number, string>
  directoryIncomplete?: boolean
  query: string
  status: StatusFilter
  onFilterChange: (value: StatusFilter) => void
  selected: Automation | null
  rowFocusRequest?: Automation
  locale: string
  loading: boolean
  pending?: boolean
  error: ReactNode
  detailOpen: boolean
  mobileDetailOpen: boolean
  onQueryChange: (query: string) => void
  onSelect: (automation: Automation) => void
  onCreate: (template?: Template, group?: string) => void
  onReviewTemplate?: () => void
  calendar?: boolean
}) {
  const { t } = useTranslation('common')
  const format = useMemo(() => createScheduleFormatter(locale), [locale])
  const [owner, setOwner] = useState('all')
  const executor = directory?.groups.has(owner) ? owner : 'all'
  const filtered = Boolean(query.trim()) || status !== 'all' || executor !== 'all'
  const settled = !loading && !pending && !error && !directoryIncomplete
  const groups = useMemo(
    () => filterGroups(directory, automations, executor, status, query),
    [directory, automations, executor, status, query]
  )
  const options = useMemo(
    () =>
      directory && [
        { value: 'all', label: t('standIn.workspace.schedule_all_executors') },
        ...Array.from(directory.groups.values(), ({ key, name }, index) => ({
          value: key,
          label: name,
          testId: 'automation-owner-option-' + (key === 'task' ? 'task' : index),
        })),
      ],
    [directory, t]
  )
  const create = (template?: Template) =>
    onCreate(template, executor === 'all' ? undefined : executor)
  const searchLabel = t(directory ? 'standIn.workspace.schedule_search' : 'todo.automations_search')
  return (
    <aside
      data-testid="automation-list-pane"
      className={cn(
        'w-full overflow-y-auto bg-background',
        directory
          ? 'min-w-0 flex-1'
          : detailOpen
            ? 'shrink-0 border-r border-border md:w-[430px] xl:w-[500px]'
            : 'min-w-0 flex-1',
        directory && detailOpen && 'hidden',
        mobileDetailOpen && !directory && 'hidden md:block'
      )}
    >
      <div className={cn('pb-10 pt-3', directory ? 'mx-auto w-full max-w-4xl px-5' : 'px-4')}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl<StatusFilter>
            label={t('workbench.status')}
            className="w-52 max-w-full md:w-56"
            value={status}
            onChange={onFilterChange}
            options={[
              { value: 'all', label: t('todo.all'), testId: 'automation-filter-all' },
              {
                value: 'active',
                label: t('todo.automation_filter_active'),
                testId: 'automation-filter-active',
              },
              {
                value: 'paused',
                label: t('todo.automation_filter_paused'),
                testId: 'automation-filter-paused',
              },
            ]}
          />
          <Button
            size="sm"
            type="button"
            data-testid="create-automation-button"
            onClick={() => create()}
          >
            {calendar && <Plus aria-hidden="true" />}
            {t(calendar ? 'standIn.workspace.calendar_create' : 'todo.automation_create')}
            {!calendar && <ChevronDown aria-hidden="true" />}
          </Button>
        </div>
        <div className="mb-5 mt-3 flex flex-wrap items-center gap-2">
          {options && options.length > 2 && (
            <SearchableSelect
              testId="automation-owner-filter"
              density="compact"
              appearance="outline"
              className="min-w-0 max-w-full basis-44"
              value={executor}
              options={options}
              accessibleLabel={t('standIn.workspace.schedule_executor')}
              searchPlaceholder={t('standIn.workspace.schedule_find_executor')}
              emptyLabel={t('standIn.workspace.schedule_no_executor_matches')}
              onChange={setOwner}
            />
          )}
          <div className="relative min-w-0 flex-1 basis-52">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-secondary"
            />
            <ControlInput
              density="compact"
              data-testid="automation-search-input"
              aria-label={searchLabel}
              value={query}
              onChange={event => onQueryChange(event.target.value)}
              placeholder={searchLabel}
              className="w-full pl-9 pr-3 placeholder:text-text-secondary"
            />
          </div>
        </div>
        {error}
        {loading || pending ? (
          <div
            role="status"
            className="flex items-center justify-center gap-2 py-4 text-sm text-text-secondary"
            data-testid="automations-loading"
          >
            <Loader2 aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
            {t('standIn.loading')}
          </div>
        ) : null}
        {groups.length ? (
          <div className="space-y-6" data-testid="automation-list">
            {groups.map(group => {
              const Icon = group.key === 'task' ? ClipboardList : Bot
              return (
                <section key={group.key} aria-label={group.name || undefined}>
                  {directory && (
                    <h3
                      className="mb-1 flex items-center gap-2 text-base font-medium"
                      data-testid="automation-group-heading"
                    >
                      <Icon aria-hidden className="size-4 shrink-0 text-text-secondary" />
                      <span className="min-w-0 [overflow-wrap:anywhere]">{group.name}</span>
                      <span className="text-sm font-normal tabular-nums text-text-secondary">
                        {group.items.length}
                      </span>
                      <span className="h-px flex-1 bg-border" />
                    </h3>
                  )}
                  {group.items.map(automation => {
                    const key = scheduleItemKey(automation)
                    return (
                      <AutomationRow
                        key={key}
                        previousOwner={
                          deviceNames?.size ? directory?.previousLabel(key, deviceNames) : undefined
                        }
                        automation={automation}
                        format={format}
                        selected={!directory && sameSchedule(selected, automation)}
                        focusRequest={
                          sameSchedule(rowFocusRequest, automation) ? rowFocusRequest : undefined
                        }
                        onSelect={onSelect}
                      />
                    )
                  })}
                </section>
              )
            })}
          </div>
        ) : settled ? (
          <div className="flex flex-col items-center gap-3 py-10 text-center text-sm text-text-secondary">
            {directory && !filtered && <CalendarDays aria-hidden className="size-6" />}
            <p role="status">
              {t(
                filtered
                  ? 'standIn.workspace.calendar_no_results'
                  : directory
                    ? 'standIn.workspace.schedule_empty'
                    : calendar
                      ? 'standIn.workspace.calendar_saved_empty'
                      : 'todo.automations_no_results'
              )}
            </p>
            {filtered && (
              <Button
                variant="outline"
                size="sm"
                data-testid="automation-clear-filters"
                onClick={() => {
                  setOwner('all')
                  onFilterChange('all')
                  onQueryChange('')
                }}
              >
                {t('standIn.workspace.schedule_clear_filters')}
              </Button>
            )}
          </div>
        ) : null}
        {onReviewTemplate && (
          <Button
            variant="ghost"
            data-testid="stand-in-weekly-review-template"
            onClick={onReviewTemplate}
          >
            <Plus aria-hidden="true" />
            {t('standIn.onboarding.review_add')}
          </Button>
        )}
        {!filtered && settled && (directory || (!calendar && automations.length > 0)) && (
          <div className="mt-6 border-t border-border pt-4">
            <AutomationSuggestions onSelect={create} compact />
          </div>
        )}
      </div>
    </aside>
  )
})

export function AutomationEmptyState({
  loading,
  error,
  query,
  onQueryChange,
  onCreate,
  onReviewTemplate,
  calendar = false,
  assistantSchedule = false,
}: {
  loading: boolean
  error: ReactNode
  query: string
  onQueryChange: (query: string) => void
  onCreate: (
    template?: Pick<AutomationDraft, 'name' | 'prompt' | 'cronExpression' | 'cronTime'>
  ) => void
  onReviewTemplate?: () => void
  calendar?: boolean
  assistantSchedule?: boolean
}) {
  const { t } = useTranslation('common')
  if (calendar)
    return (
      <div
        className={cn(
          'min-w-0 flex-1 overflow-y-auto py-3',
          assistantSchedule &&
            'flex flex-col items-center gap-2 px-4 text-center [&>:first-child]:mt-auto [&>:last-child]:mb-auto'
        )}
        data-testid="stand-in-calendar-empty"
      >
        {assistantSchedule && !loading && !error && (
          <div className="mb-3 max-w-sm text-sm leading-6 text-text-secondary">
            <CalendarDays aria-hidden className="mx-auto mb-3 h-7 w-7 text-text-secondary" />
            <p>{t('standIn.workspace.calendar_empty')}</p>
          </div>
        )}
        <Button
          size={assistantSchedule ? 'default' : 'sm'}
          type="button"
          data-testid="create-automation-button"
          onClick={() => onCreate()}
          className={assistantSchedule ? 'shrink-0' : 'h-8'}
        >
          <Plus aria-hidden="true" className="h-4 w-4" />
          {t('standIn.workspace.calendar_create')}
        </Button>
        {onReviewTemplate ? (
          <Button
            variant="ghost"
            data-testid="stand-in-weekly-review-template"
            onClick={onReviewTemplate}
          >
            {t('standIn.onboarding.review_add')}
          </Button>
        ) : null}
        {error}
        {loading ? (
          <p role="status" className="py-5 text-sm text-text-muted">
            {t('standIn.loading')}
          </p>
        ) : !error && !assistantSchedule ? (
          <p className="py-5 text-sm text-text-muted">{t('standIn.workspace.calendar_empty')}</p>
        ) : null}
      </div>
    )
  return (
    <div className="relative min-w-0 flex-1 overflow-y-auto">
      <ControlButton
        variant="primary"
        size="sm"
        type="button"
        data-testid="create-automation-button"
        onClick={() => onCreate()}
        className="absolute right-4 top-[max(8px,env(safe-area-inset-top))] z-chrome inline-flex h-11 items-center gap-1.5 rounded-full bg-text-primary px-4 text-sm font-medium text-background hover:opacity-85 md:top-4 md:h-8 md:px-3.5"
      >
        {t('todo.automation_create', '创建')}
        <ChevronDown className="h-3.5 w-3.5" />
      </ControlButton>
      <div className="mx-auto w-full max-w-[700px] px-5 pb-16 pt-[61px]">
        <header className="mb-[23px]">
          <h1 className="text-heading-lg font-normal tracking-[-0.02em]">
            {t('todo.automations_title', '已安排的任务')}
          </h1>
          <p className="mt-0.5 text-base text-text-secondary">
            {t('todo.automations_description', '让 Wework 安排任务、设置提醒或监测更新')}
          </p>
        </header>
        <div className="relative mb-[26px]">
          <Search className="pointer-events-none absolute left-3 top-[7px] h-4 w-4 text-text-secondary" />
          <ControlInput
            data-testid="automation-search-input"
            value={query}
            onChange={event => onQueryChange(event.target.value)}
            placeholder={t('todo.automations_search', '搜索已安排任务')}
            className="h-[30px] w-full pl-9 pr-3 placeholder:text-text-tertiary focus:border-text-tertiary"
          />
        </div>
        {error}
        {loading ? (
          <div className="flex h-40 items-center justify-center" data-testid="automations-loading">
            <Loader2 className="h-5 w-5 animate-spin text-text-tertiary" />
          </div>
        ) : (
          <AutomationSuggestions onSelect={onCreate} />
        )}
      </div>
    </div>
  )
}

export function AutomationError({
  error,
  onClear,
  onRetry,
}: {
  error: string
  onClear: () => void
  onRetry?: () => void
}) {
  const { t } = useTranslation('common')
  return (
    <div className="mb-4 flex w-full items-center gap-2 rounded-lg border border-destructive/20 bg-destructive/5 py-1 pl-3 pr-1 text-left text-sm text-destructive">
      <CircleAlert aria-hidden className="size-4 shrink-0" />
      <span role="alert" className="min-w-0 flex-1">
        {error}
      </span>
      <ControlButton
        variant="destructive-ghost"
        size="sm"
        type="button"
        data-testid="automation-error"
        onClick={onRetry ?? onClear}
      >
        {t(onRetry ? 'standIn.reload' : 'workbench.close')}
      </ControlButton>
      {onRetry && (
        <ControlButton
          variant="destructive-ghost"
          size="icon"
          type="button"
          data-testid="automation-error-close"
          aria-label={t('workbench.close')}
          onClick={onClear}
        >
          <X aria-hidden />
        </ControlButton>
      )}
    </div>
  )
}

function AutomationSuggestions({
  onSelect,
  compact = false,
}: {
  onSelect: (
    template: Pick<AutomationDraft, 'name' | 'prompt' | 'cronExpression' | 'cronTime'>
  ) => void
  compact?: boolean
}) {
  const { t } = useTranslation('common')
  const suggestions = [
    {
      name: t('todo.automation_daily_brief', '每日简报'),
      description: t(
        'todo.automation_daily_brief_prompt',
        '给我一份晨间简报，包含我的日程安排、重要未读邮件，以及今天需要我关注的事项。'
      ),
      schedule: t('todo.automation_daily_brief_schedule', '周一至周五 8:00'),
      cronExpression: '0 8 * * 1-5',
      cronTime: '08:00',
      icon: Bell,
      iconClassName: 'text-focus wework:text-blue-500',
    },
    {
      name: t('todo.automation_weekly_review', '每周回顾'),
      description: t(
        'todo.automation_weekly_review_prompt',
        '每周五将你最近的工作整理成简明的状态更新'
      ),
      schedule: t('todo.automation_weekly_review_schedule', '星期五（时间：16:00）'),
      cronExpression: '0 16 * * 5',
      cronTime: '16:00',
      icon: ClipboardList,
      iconClassName: 'text-primary wework:text-violet-500',
    },
    {
      name: t('todo.automation_follow_up', '跟进监控'),
      description: t(
        'todo.automation_follow_up_prompt',
        '查看最近的电子邮箱和日历活动，并标记需要你关注的事项'
      ),
      schedule: t('todo.automation_follow_up_schedule', '周一至周五 9:00'),
      cronExpression: '0 9 * * 1-5',
      cronTime: '09:00',
      icon: FileSearch,
      iconClassName: 'text-success wework:text-emerald-600',
    },
  ]
  return (
    <section data-testid="automation-suggestions">
      <h2 className="mb-2 px-1 text-sm font-medium text-text-secondary">
        {t('todo.automation_suggestions', '建议')}
      </h2>
      <div className="flex flex-col gap-0.5">
        {suggestions.slice(compact ? 1 : 0).map((suggestion, index) => {
          const Icon = suggestion.icon
          return (
            <ControlButton
              variant="unstyled"
              key={suggestion.name}
              type="button"
              data-testid={`automation-suggestion-${compact ? index + 1 : index}`}
              onClick={() =>
                onSelect({
                  name: suggestion.name,
                  prompt: suggestion.description,
                  cronExpression: suggestion.cronExpression,
                  cronTime: suggestion.cronTime,
                })
              }
              className="group flex min-h-[65px] w-full items-center gap-3 rounded-lg px-1.5 py-2 text-left hover:bg-surface"
            >
              <span className="flex h-7 w-7 shrink-0 items-center justify-center">
                <Icon className={cn('h-[18px] w-[18px]', suggestion.iconClassName)} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate text-sm font-medium">{suggestion.name}</span>
                  <span className="truncate text-xs text-text-tertiary">{suggestion.schedule}</span>
                </span>
                <span className="block truncate text-xs text-text-secondary">
                  {suggestion.description}
                </span>
              </span>
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">
                <Plus className="h-4 w-4" />
              </span>
            </ControlButton>
          )
        })}
      </div>
    </section>
  )
}

const AutomationRow = memo(function AutomationRow({
  automation,
  previousOwner,
  format,
  selected,
  focusRequest,
  onSelect,
}: {
  automation: Automation
  previousOwner?: string
  format: ReturnType<typeof createScheduleFormatter>
  selected: boolean
  focusRequest?: object
  onSelect: (item: Automation) => void
}) {
  const { t } = useTranslation('common')
  const trigger = useRef<HTMLButtonElement>(null)
  useFocusRequest(trigger, focusRequest, { enabled: Boolean(focusRequest) })
  const Icon = automation.enabled ? Clock : PauseCircle
  return (
    <article
      className="[container-type:inline-size]"
      data-testid={`automation-row-${automation.id}`}
    >
      <ControlButton
        ref={trigger}
        variant="unstyled"
        type="button"
        data-testid={`automation-open-${automation.id}`}
        aria-current={selected || undefined}
        onClick={() => onSelect(automation)}
        className={cn(
          'grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-lg px-3 py-3 text-left hover:bg-surface [@container(min-width:36rem)]:grid-cols-[minmax(0,1fr)_minmax(0,auto)_auto]',
          selected && 'bg-surface'
        )}
      >
        <span className="min-w-0">
          <span className="block truncate text-base font-medium">{automation.name}</span>
          {previousOwner && (
            <span className="block truncate text-sm text-text-secondary">{previousOwner}</span>
          )}
          <Tooltip
            label={automation.schedule.type === 'cron' ? automation.schedule.expression : ''}
            onlyWhenTruncated="not-full"
          >
            <span className="block text-sm text-text-secondary [overflow-wrap:anywhere]">
              {format.summary(automation.schedule, t)}
            </span>
          </Tooltip>
        </span>
        <span className="col-start-2 row-start-1 inline-flex items-center justify-end gap-1.5 text-sm text-text-secondary [@container(min-width:36rem)]:col-start-3">
          <Icon aria-hidden="true" className="size-4 shrink-0" />
          {t(
            automation.enabled ? 'todo.automation_filter_active' : 'todo.automation_filter_paused'
          )}
        </span>
        {automation.enabled && (
          <span className="col-span-2 text-xs tabular-nums text-text-secondary [@container(min-width:36rem)]:col-span-1 [@container(min-width:36rem)]:col-start-2 [@container(min-width:36rem)]:row-start-1 [@container(min-width:36rem)]:pr-3">
            {t('todo.automation_next_run_at', {
              time: format.nextRun(automation) ?? t('todo.automation_waiting_schedule'),
            })}
          </span>
        )}
      </ControlButton>
    </article>
  )
})
