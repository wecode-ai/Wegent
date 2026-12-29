import { ChevronRight, CircleAlert, CirclePause } from 'lucide-react'
import { createContext, memo, use, useId, type ReactNode } from 'react'
import { Button as ControlButton } from '../../markdown/Button'
import { useConversationTranslation } from '../ConversationTranslation'
import { AgentFace, ResumedAvatarContext, SubagentAvatar } from '../avatars/SubagentAvatar'
import type { ResumedAssignments } from './subagentTurns'
import { SubagentRoute } from './SubagentBlockItem'
import {
  getProcessingAnchor,
  getSubagentName,
  getSubagentState,
  MAX_INLINE_SUBAGENTS,
  type SubagentCounts,
  type OpenSubagent,
} from './subagentPresentation'

const OpenOverview = createContext<OpenSubagent | null>(null)
const OverviewVisible = createContext(false)

export function SubagentOverviewProvider({
  visible,
  open,
  resumed,
  children,
}: {
  visible: boolean
  open: OpenSubagent
  resumed?: ResumedAssignments
  children: ReactNode
}) {
  return (
    <OpenOverview.Provider value={open}>
      <OverviewVisible.Provider value={visible}>
        <ResumedAvatarContext.Provider value={resumed}>{children}</ResumedAvatarContext.Provider>
      </OverviewVisible.Provider>
    </OpenOverview.Provider>
  )
}

export function useSubagentSummary(
  counts: SubagentCounts | undefined,
  onOpenSubagent?: OpenSubagent
) {
  if (!counts || !onOpenSubagent) return null
  const open = use(OpenOverview)
  if (!open) return null
  const compact =
    counts.total > MAX_INLINE_SUBAGENTS || (counts.working > 0 && use(OverviewVisible))
  if (!compact && counts.working) return null
  return {
    compact,
    total: counts.total,
    content: <SubagentSummary counts={counts} open={open} onOpenSubagent={onOpenSubagent} />,
  }
}

const SubagentSummary = memo(function SubagentSummary({
  counts,
  open,
  onOpenSubagent,
}: {
  counts: SubagentCounts
  open: OpenSubagent
  onOpenSubagent: OpenSubagent
}) {
  const { t } = useConversationTranslation()
  const { total, sample, done, working, failed, interrupted } = counts
  const statusId = useId()
  const single = total === 1
  const status = single
    ? t(`subagent.status_${getSubagentState(sample[0])}`)
    : t('subagent.completed_count', { count: done })

  return (
    <ControlButton
      variant="unstyled"
      type="button"
      className="group flex min-h-7 min-w-0 items-center gap-1.5 whitespace-nowrap rounded-md text-sm text-text-secondary hover:text-text-primary focus-visible:outline-2"
      aria-describedby={statusId}
      aria-label={
        single
          ? t('subagent.open_agent', { name: getSubagentName(sample[0], t) })
          : t('subagent.open_panel', { count: total })
      }
      data-testid={single ? 'subagent-activity-chip' : 'subagent-summary'}
      onClick={
        single
          ? () => onOpenSubagent(getProcessingAnchor(sample[0]))
          : () => open(counts.firstProblem ?? getProcessingAnchor(sample[0]))
      }
    >
      {working > 0 && (
        <span
          className="subagent-row subagent-summary-faces items-center text-text-primary"
          data-state="working"
          aria-hidden="true"
        >
          <AgentFace state="working" className="size-5" />
          <SubagentRoute />
          <span className="flex gap-0.5">
            {sample.map(block => (
              <SubagentAvatar key={getProcessingAnchor(block)} block={block} className="size-5" />
            ))}
          </span>
          {working > sample.length && (
            <span className="ml-1 text-xs text-text-muted">+{working - sample.length}</span>
          )}
        </span>
      )}
      <span
        id={statusId}
        className="flex min-w-0 items-center gap-1.5 tabular-nums"
        aria-live="polite"
        aria-atomic="true"
      >
        {(!single || (!failed && !interrupted)) && (
          <span className="truncate" data-testid="subagent-activity-status">
            {single && t('subagent.agent')}
            {single && ' · '}
            {working && !single ? (
              <>
                <span className="subagent-progress-prefix">
                  {t('subagent.progress', { count: working })} ·{' '}
                </span>
                {total - working}/{total}
              </>
            ) : (
              status
            )}
          </span>
        )}
        {failed > 0 && (
          <Outcome
            count={failed}
            single={single}
            label={single ? status : t('subagent.failed_count', { count: failed })}
            failed
          />
        )}
        {interrupted > 0 && (
          <Outcome
            count={interrupted}
            single={single}
            label={single ? status : t('subagent.interrupted_count', { count: interrupted })}
          />
        )}
      </span>
      <ChevronRight
        className="size-3.5 shrink-0 text-text-muted group-hover:text-text-primary"
        aria-hidden="true"
      />
    </ControlButton>
  )
})

function Outcome({
  count,
  label,
  single,
  failed,
}: {
  count: number
  label: string
  single: boolean
  failed?: boolean
}) {
  const Icon = failed ? CircleAlert : CirclePause
  return (
    <span
      data-testid={single ? 'subagent-activity-status' : undefined}
      className={`flex shrink-0 items-center gap-1 ${failed ? 'text-destructive' : 'text-warning'}`}
    >
      <Icon className="size-3.5" aria-hidden="true" />
      <span className="subagent-error-name">{label}</span>
      <span className="subagent-error-count" aria-hidden="true">
        {count}
      </span>
    </span>
  )
}
