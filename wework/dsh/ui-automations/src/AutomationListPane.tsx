import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { Automation } from '@/types/automation'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  Bell,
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
} from 'lucide-react'
import { useRef } from 'react'
import type { AutomationDraft } from './automationDraft'
import { formatScheduleSummary } from './formatScheduleSummary'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
export type StatusFilter = 'all' | 'active' | 'paused'

export function AutomationListPane({
  automations,
  allAutomations,
  query,
  statusFilter,
  selectedAutomationId,
  rowFocusRequest,
  locale,
  loading,
  loadFailed = false,
  error,
  detailOpen,
  mobileDetailOpen,
  onQueryChange,
  onFilterChange,
  ownerLabel,
  onSelect,
  onCreate,
  onClearError,
  onReviewTemplate,
  calendar = false,
  suggestSchedules = false,
}: {
  automations: Automation[]
  allAutomations: Automation[]
  query: string
  statusFilter: StatusFilter
  selectedAutomationId: string | null
  rowFocusRequest?: { id: string }
  locale: string
  loading: boolean
  error: string | null
  loadFailed?: boolean
  detailOpen: boolean
  mobileDetailOpen: boolean
  onQueryChange: (query: string) => void
  onFilterChange: (filter: StatusFilter) => void
  ownerLabel?: (item: Automation) => string
  onSelect: (automation: Automation) => void
  onCreate: (
    template?: Pick<AutomationDraft, 'name' | 'prompt' | 'cronExpression' | 'cronTime'>
  ) => void
  onClearError: () => void
  onReviewTemplate?: () => void
  calendar?: boolean
  suggestSchedules?: boolean
}) {
  const { t } = useTranslation('common')
  return (
    <aside
      data-testid="automation-list-pane"
      className={cn(
        'w-full overflow-y-auto bg-background',
        detailOpen ? 'shrink-0 border-r border-border md:w-[430px] xl:w-[500px]' : 'min-w-0 flex-1',
        mobileDetailOpen && 'hidden md:block'
      )}
    >
      <div className="px-4 pb-10 pt-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-1">
            {(['all', 'active', 'paused'] as const).map(filter => (
              <ControlButton
                variant="unstyled"
                key={filter}
                type="button"
                data-testid={`automation-filter-${filter}`}
                aria-pressed={statusFilter === filter}
                onClick={() => onFilterChange(filter)}
                className={cn(
                  'h-8 rounded-lg px-2.5 text-sm transition-colors',
                  statusFilter === filter
                    ? 'bg-surface font-medium'
                    : 'text-text-secondary hover:bg-surface'
                )}
              >
                {filter === 'all'
                  ? t('todo.all', '全部')
                  : filter === 'active'
                    ? t('todo.automation_filter_active', '已开启')
                    : t('todo.automation_filter_paused', '已暂停')}
              </ControlButton>
            ))}
          </div>
          <Button
            size="sm"
            type="button"
            data-testid="create-automation-button"
            onClick={() => onCreate()}
            className="h-8"
          >
            {t(calendar ? 'standIn.workspace.calendar_create' : 'todo.automation_create')}
            {calendar ? (
              <Plus aria-hidden="true" className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </Button>
        </div>
        <div className="relative mb-5 mt-5">
          <Search className="pointer-events-none absolute left-3 top-2 h-4 w-4 text-text-secondary" />
          <ControlInput
            density="compact"
            data-testid="automation-search-input"
            value={query}
            onChange={event => onQueryChange(event.target.value)}
            placeholder={t('todo.automations_search', '搜索已安排任务')}
            className="w-full pl-9 pr-3 placeholder:text-text-tertiary focus:border-text-tertiary"
          />
        </div>
        {error ? <AutomationError error={error} onClear={onClearError} /> : null}
        {loading ? (
          <div className="flex h-40 items-center justify-center" data-testid="automations-loading">
            <Loader2 className="h-5 w-5 animate-spin text-text-tertiary" />
          </div>
        ) : automations.length ? (
          <section className="flex flex-col gap-1" data-testid="automation-list">
            {automations.map(automation => (
              <AutomationRow
                key={JSON.stringify([automation.sourceDeviceId, automation.id])}
                ownerLabel={ownerLabel?.(automation)}
                automation={automation}
                locale={locale}
                selected={selectedAutomationId === automation.id}
                focusRequest={rowFocusRequest?.id === automation.id ? rowFocusRequest : undefined}
                onOpen={() => onSelect(automation)}
              />
            ))}
          </section>
        ) : !loadFailed ? (
          <p className="py-12 text-center text-sm text-text-secondary">
            {t(
              calendar
                ? query || statusFilter !== 'all'
                  ? 'standIn.workspace.calendar_no_results'
                  : 'standIn.workspace.calendar_saved_empty'
                : 'todo.automations_no_results'
            )}
          </p>
        ) : null}
        {onReviewTemplate ? (
          <Button
            variant="ghost"
            data-testid="stand-in-weekly-review-template"
            onClick={onReviewTemplate}
          >
            <Plus aria-hidden="true" className="h-4 w-4" />
            {t('standIn.onboarding.review_add')}
          </Button>
        ) : null}
        {statusFilter === 'all' &&
        !query &&
        (suggestSchedules ? !loading && !error : !calendar && allAutomations.length > 0) ? (
          <>
            <div className="my-4 border-t border-border" />
            <AutomationSuggestions onSelect={onCreate} compact />
          </>
        ) : null}
      </div>
    </aside>
  )
}

export function AutomationEmptyState({
  loading,
  error,
  query,
  onQueryChange,
  onCreate,
  onClearError,
  onReviewTemplate,
  calendar = false,
  assistantSchedule = false,
}: {
  loading: boolean
  error: string | null
  query: string
  onQueryChange: (query: string) => void
  onCreate: (
    template?: Pick<AutomationDraft, 'name' | 'prompt' | 'cronExpression' | 'cronTime'>
  ) => void
  onClearError: () => void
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
        {error ? <AutomationError error={error} onClear={onClearError} /> : null}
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
        {error ? <AutomationError error={error} onClear={onClearError} /> : null}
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

function AutomationError({ error, onClear }: { error: string; onClear: () => void }) {
  return (
    <ControlButton
      variant="destructive"
      size="sm"
      type="button"
      data-testid="automation-error"
      onClick={onClear}
      className="mb-4 flex w-full items-start gap-2 rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2 text-left text-sm text-destructive wework:border-red-500/20 wework:bg-red-500/5 wework:text-red-600 wework:dark:text-red-400"
    >
      <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1">{error}</span>
    </ControlButton>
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

function AutomationRow({
  ownerLabel,
  automation,
  locale,
  selected,
  focusRequest,
  onOpen,
}: {
  ownerLabel?: string
  automation: Automation
  locale: string
  selected: boolean
  focusRequest?: object
  onOpen: () => void
}) {
  const { t } = useTranslation('common')
  const trigger = useRef<HTMLButtonElement>(null)
  useFocusRequest(trigger, focusRequest, { enabled: Boolean(focusRequest) })
  return (
    <article data-testid={`automation-row-${automation.id}`}>
      <ControlButton
        ref={trigger}
        variant="unstyled"
        type="button"
        data-testid={`automation-open-${automation.id}`}
        onClick={onOpen}
        className={cn(
          'flex min-h-[58px] w-full items-start gap-2 rounded-xl px-3 py-2.5 text-left hover:bg-surface',
          selected && 'bg-surface'
        )}
      >
        {automation.enabled ? (
          <Clock aria-hidden="true" className="mt-1 h-4 w-4 shrink-0 text-text-secondary" />
        ) : (
          <PauseCircle aria-hidden="true" className="mt-1 h-4 w-4 shrink-0 text-text-tertiary" />
        )}
        <span className="min-w-0 flex-1">
          <span className="flex items-center justify-between gap-3">
            <span className="truncate text-sm font-medium">{automation.name}</span>
            <span className="shrink-0 rounded-md bg-muted px-2 py-0.5 text-xs text-text-secondary">
              {t(
                automation.enabled
                  ? 'todo.automation_filter_active'
                  : 'todo.automation_filter_paused'
              )}
            </span>
          </span>
          <Tooltip
            label={
              (automation.schedule.type === 'cron' ? automation.schedule.expression : undefined) ??
              ''
            }
            onlyWhenTruncated="not-full"
          >
            <span className="mt-1 block text-sm text-text-secondary">
              {ownerLabel && <span className="font-medium">{ownerLabel} · </span>}
              {formatScheduleSummary(automation.schedule, locale, t)}
            </span>
          </Tooltip>
          {automation.enabled && (
            <span className="mt-1 block text-xs text-text-tertiary">
              {t('todo.automation_next_run_at', {
                time: formatNextRun(automation, locale) ?? t('todo.automation_waiting_schedule'),
              })}
            </span>
          )}
        </span>
      </ControlButton>
    </article>
  )
}

function formatNextRun(automation: Automation, locale: string): string | null {
  if (!automation.nextRunAt) return null
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    ...(automation.schedule.type === 'one_time' ? {} : { timeZone: automation.timezone }),
    timeZoneName: 'short',
  }).format(new Date(automation.nextRunAt))
}
