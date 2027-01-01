import { useProjectSubmitting, type ProjectSubmissions } from './projectSubmissions'
import { memo, type MouseEvent, type Ref } from 'react'
import { CircleCheck, CircleMinus } from 'lucide-react'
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
  number,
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
  submissions,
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
  number?: number
  anchorId?: string
  expanded?: boolean
  dismissLabel: string
  submissions?: ProjectSubmissions
  dismissDisabled: boolean
  onSelect: (id: string, event: MouseEvent) => void
  onDismiss: (id: string) => void
}) {
  const submitting = useProjectSubmitting(submissions, projectAction ? id : undefined)
  const history = historyLabel !== null
  const heading = question || title
  const projectMeta = !history && source === 'project' && (projectAction || waitingSince)
  const showSummary = title && title !== heading
  return (
    <div
      data-testid="interaction-list-row"
      className={cn(
        'group relative mb-0.5 rounded-lg',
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
          'flex min-h-11 md:min-h-10 w-full items-center rounded-lg px-3 py-2 text-left text-text-primary keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-inset',
          !history && 'pr-12 md:pr-8'
        )}
        onClick={event => onSelect(id, event)}
        onContextMenu={event => onSelect(id, event)}
      >
        <span data-testid={`interaction-source-group-${source}`} className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            {number != null && number > 0 && (
              <span className="shrink-0 text-xs tabular-nums text-text-secondary">#{number}</span>
            )}
            <Tooltip label={showSummary ? heading + '\n' + title : heading}>
              <span
                data-testid="interaction-list-title"
                className={cn(
                  'min-w-0 truncate text-base leading-5',
                  selected ? 'font-medium' : 'font-normal'
                )}
              >
                {heading}
              </span>
            </Tooltip>
            {draftLabel && (
              <span
                data-testid="interaction-draft-label"
                className="ml-auto text-xs text-text-secondary"
              >
                {draftLabel}
              </span>
            )}
          </span>
          <span
            className={
              selected
                ? 'mt-1 flex items-center gap-2 text-xs font-normal leading-4 text-text-secondary'
                : 'sr-only'
            }
          >
            {history && <HistoryStatus dismissed={dismissed} label={historyLabel} />}
            {showSummary && !number && (
              <span data-testid="interaction-list-summary" className="min-w-0 truncate">
                {title}
              </span>
            )}
            {projectMeta ? (
              <span className="ml-auto flex shrink-0 items-center gap-1.5 tabular-nums">
                {projectAction && (
                  <ProjectActionLabel
                    compact
                    action={followUp?.kind ?? projectAction}
                    since={followUp?.since}
                  />
                )}
                {!followUp && waitingSince && (
                  <>
                    {projectAction && <span aria-hidden="true">·</span>}
                    <IssueWaitingTime compact since={waitingSince} />
                  </>
                )}
              </span>
            ) : (
              <span className="ml-auto shrink-0 tabular-nums">
                <InteractionTime timestamp={timestamp} testId="interaction-list-time" />
              </span>
            )}
          </span>
        </span>
      </ControlButton>
      {!history && (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="interaction-dismiss"
          aria-label={dismissLabel}
          title={dismissLabel}
          disabled={dismissDisabled || submitting}
          className="absolute right-1 top-1/2 -translate-y-1/2 flex h-11 w-11 items-center justify-center rounded-md text-text-secondary hover:bg-text-primary/10 hover:text-text-primary disabled:opacity-50 md:h-7 md:w-7 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus"
          onClick={() => onDismiss(id)}
        >
          <CircleCheck className="h-4 w-4" aria-hidden="true" />
        </ControlButton>
      )}
    </div>
  )
})
