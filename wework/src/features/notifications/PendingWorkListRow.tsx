import { memo, type MouseEvent, type Ref } from 'react'
import { CircleCheck, CircleMinus, X } from 'lucide-react'
import {
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger,
} from '@wegent/collaboration/controls/Collapsible'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { InteractionTime } from './InteractionTime'
import { IssueWaitingTime, ProjectActionLabel } from './IssueWaitingTime'
import type { PendingWorkRow } from './pendingWorkRows'

const projectStores = ['local', 'backend'] as const

export function PendingWorkErrors({
  errors,
  projectErrors,
  hasRow,
}: {
  errors: Record<string, string>
  projectErrors?: Record<string, string>
  hasRow: (key: string) => boolean
}) {
  const { t } = useTranslation('common')
  return (
    <>
      {Object.entries(errors).map(([key, error]) =>
        hasRow(key) || projectStores.some(store => key === `issue:${store}`) ? null : (
          <p key={key} role="alert" className="px-3 py-2 text-sm text-status-error">
            {error}
          </p>
        )
      )}
      {projectStores.map(store => {
        // Inbox, project list and live updates share one recovery action per source.
        const inbox = errors[`issue:${store}`]
        const list = projectErrors?.[store]
        const live = projectErrors?.[`live:${store}`]
        if (!inbox && !list && !live) return null
        const details = new Set([inbox, list, live].filter(Boolean))
        return (
          <CollapsibleRoot key={store} className="px-3 py-2 text-sm text-status-error">
            <CollapsibleTrigger
              data-testid={`project-work-error-${store}`}
              className="cursor-pointer"
            >
              <span
                role="alert"
                data-testid={live ? `project-work-error-live:${store}` : undefined}
              >
                {t(
                  store === 'local'
                    ? 'issueParticipation.local_load_failed'
                    : 'issueParticipation.cloud_load_failed'
                )}
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">
                {Array.from(details).join('\n')}
              </p>
            </CollapsiblePanel>
          </CollapsibleRoot>
        )
      })}
    </>
  )
}

export function HistoryStatus({ dismissed, label }: { dismissed?: boolean; label: string }) {
  const Icon = dismissed ? CircleMinus : CircleCheck
  return (
    <span
      data-testid="interaction-history-status"
      data-status={dismissed ? 'dismissed' : 'handled'}
      className="inline-flex shrink-0 items-center gap-1 text-xs font-normal text-text-secondary"
    >
      <Icon className={cn('size-3.5', !dismissed && 'text-success')} aria-hidden="true" />
      {label}
    </span>
  )
}

export const PendingWorkListRow = memo(function PendingWorkListRow({
  ref,
  id,
  source,
  timestamp,
  title,
  question,
  waitingSince,
  projectAction,
  followUp,
  dismissed,
  historyLabel,
  draftLabel,
  selected,
  anchorId,
  expanded,
  dismissLabel,
  dismissDisabled,
  onSelect,
  onDismiss,
}: Pick<
  PendingWorkRow,
  | 'id'
  | 'source'
  | 'timestamp'
  | 'title'
  | 'question'
  | 'waitingSince'
  | 'projectAction'
  | 'followUp'
  | 'dismissed'
> & {
  ref?: Ref<HTMLButtonElement>
  historyLabel: string | null
  draftLabel?: string
  selected: boolean
  anchorId?: string
  expanded?: boolean
  dismissLabel: string
  dismissDisabled: boolean
  onSelect: (id: string, event: MouseEvent) => void
  onDismiss: (id: string) => void
}) {
  const history = historyLabel !== null
  const heading = question || title
  const showSummary = title && title !== heading
  return (
    <div
      data-testid="interaction-list-row"
      className={cn(
        'group relative rounded-[10px]',
        selected ? 'bg-[rgb(var(--color-sidebar-active))]' : 'hover:bg-sidebar-hover'
      )}
    >
      <ControlButton
        ref={ref}
        variant="unstyled"
        type="button"
        data-testid="interaction-list-item"
        id={anchorId}
        aria-haspopup={anchorId ? 'dialog' : undefined}
        aria-expanded={expanded}
        data-project-issue={projectAction ? 'true' : undefined}
        data-interaction-id={id}
        aria-pressed={selected}
        className={cn(
          'flex min-h-12 w-full items-start rounded-[10px] px-2 py-1.5 text-left text-text-primary keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-inset',
          !history && 'pr-12 md:pr-9'
        )}
        onClick={event => onSelect(id, event)}
        onContextMenu={event => onSelect(id, event)}
      >
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-start justify-between gap-2">
            <Tooltip label={heading} onlyWhenTruncated="not-full">
              <span
                data-testid="interaction-list-title"
                className="min-w-0 truncate text-base leading-5"
              >
                {heading}
              </span>
            </Tooltip>
            <span className="mt-0.5 shrink-0 font-normal tabular-nums">
              <InteractionTime timestamp={timestamp} testId="interaction-list-time" />
            </span>
          </span>
          {(history || showSummary) && (
            <span className="mt-0.5 flex items-center gap-1.5 text-xs font-normal text-text-secondary">
              {history && <HistoryStatus dismissed={dismissed} label={historyLabel} />}
              {draftLabel && (
                <span
                  data-testid="interaction-draft-label"
                  className="shrink-0 font-medium text-text-primary"
                >
                  <span aria-hidden="true" className="mr-1.5 text-text-secondary">
                    ·
                  </span>
                  {draftLabel}
                </span>
              )}
              {history && showSummary && <span aria-hidden="true">·</span>}
              {showSummary && (
                <Tooltip label={title} onlyWhenTruncated="not-full">
                  <span data-testid="interaction-list-summary" className="min-w-0 truncate">
                    {title}
                  </span>
                </Tooltip>
              )}
            </span>
          )}
          {!history && source === 'project' && (projectAction || waitingSince) && (
            <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs">
              {projectAction && (
                <span className="font-medium">
                  <ProjectActionLabel
                    action={followUp?.kind ?? projectAction}
                    since={followUp?.since}
                  />
                </span>
              )}
              {!followUp && waitingSince && <IssueWaitingTime since={waitingSince} />}
            </span>
          )}
        </span>
      </ControlButton>
      {!history && (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="interaction-dismiss"
          aria-label={dismissLabel}
          disabled={dismissDisabled}
          className="absolute right-0.5 top-0.5 flex h-11 w-11 items-center justify-center rounded-md text-text-secondary hover:bg-text-primary/10 hover:text-text-primary disabled:opacity-50 md:h-7 md:w-7 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus"
          onClick={() => onDismiss(id)}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </ControlButton>
      )}
    </div>
  )
})
