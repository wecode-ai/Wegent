import { Check, ChevronRight, CircleAlert, CirclePause, Mail } from 'lucide-react'
import { memo, useId, useState, type CSSProperties } from 'react'
import { CollapsibleRoot, CollapsiblePanel, CollapsibleTrigger } from '../../controls/Collapsible'
import { Tooltip } from '../../controls/Tooltip'
import { Button as ControlButton } from '../../markdown/Button'
import { useConversationTranslation } from '../ConversationTranslation'
import {
  type OpenSubagent,
  getProcessingAnchor,
  getSubagentName,
  getSubagentState,
} from './subagentPresentation'
import { AgentFace } from '../avatars/SubagentAvatar'
import { SubagentGraph } from './SubagentGraph'
import type { SubagentTurn } from './subagentTurns'
import type { SubagentBlock } from './types'

type AgentState = ReturnType<typeof getSubagentState>

const outcomes = {
  done: <Check className="size-3.5 text-success" />,
  interrupted: <CirclePause className="size-3.5 text-warning" />,
  failed: <CircleAlert className="size-3.5 text-destructive" />,
  working: null,
}

export function SubagentActivityGroup({
  blocks,
  onOpenSubagent,
}: {
  blocks: SubagentBlock[]
  onOpenSubagent?: OpenSubagent
}) {
  const { t } = useConversationTranslation()
  if (!blocks.length) return null
  let active = false
  const rows = blocks.map((block, index) => {
    const state = getSubagentState(block)
    const activityId = getProcessingAnchor(block)
    active ||= state === 'working'
    return (
      <div
        key={activityId}
        className="subagent-row flex items-center"
        data-state={state}
        style={{ '--member': index } as CSSProperties}
      >
        <SubagentRowContent
          activityId={activityId}
          assignmentIndex={block.assignmentIndex}
          assignmentGroup={block.assignmentGroup}
          createdAt={block.createdAt}
          name={getSubagentName(block, t)}
          state={state}
          onOpen={onOpenSubagent}
        />
      </div>
    )
  })
  return (
    <section
      data-layout="inline"
      className="subagent-team flex w-full min-w-0 items-center text-text-primary"
      style={{ '--team-center': (blocks.length - 1) / 2 } as CSSProperties}
      aria-label={t('subagent.activity')}
      data-testid="subagent-activity-inline-group"
    >
      <AgentFace state={active ? 'working' : 'idle'} className="size-8" />
      <div className="subagent-members">{rows}</div>
    </section>
  )
}

export function SubagentTurnGraph({
  turn,
  latest = true,
  focusRequest: focusTarget,
  onOpenSubagent,
}: {
  turn: SubagentTurn
  latest?: boolean
  focusRequest?: { activityId: string; request: object }
  onOpenSubagent: OpenSubagent
}) {
  const { t } = useConversationTranslation()
  const focusRequest = focusTarget?.request
  const [disclosure, setDisclosure] = useState({
    latest,
    focusRequest,
    open: latest || !!focusRequest,
  })
  if (latest !== disclosure.latest || focusRequest !== disclosure.focusRequest) {
    const requested = !!focusRequest && focusRequest !== disclosure.focusRequest
    setDisclosure({ latest, focusRequest, open: latest || requested })
  }
  const { open } = disclosure
  const label = t('subagent.turn', { number: turn.number })
  return (
    <section
      data-layout="overview"
      className="subagent-team w-full min-w-0 text-text-primary"
      aria-label={label}
      data-testid="subagent-overview-group"
    >
      <CollapsibleRoot
        open={open}
        onOpenChange={next => setDisclosure({ open: next, focusRequest, latest })}
      >
        <CollapsibleTrigger
          data-testid="subagent-turn-toggle"
          className="sticky top-0 z-10 bg-background py-2 hover:bg-muted [&>.collapsible-chevron]:order-last [&>.collapsible-chevron]:ml-auto"
        >
          <span className="min-w-0">
            <span className="block font-medium">{label}</span>
            <span className="flex flex-wrap gap-x-3 text-xs text-text-secondary">
              {Object.entries(turn.counts).map(
                ([state, count]) =>
                  count > 0 && (
                    <span key={state}>
                      {t(`subagent.status_${state}`)} {count}
                    </span>
                  )
              )}
            </span>
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel keepMounted={false} className="w-full min-w-0">
          {open && (
            <SubagentGraph
              turn={turn}
              focusId={focusTarget?.activityId}
              focusRequest={focusRequest}
              onOpen={onOpenSubagent}
            />
          )}
        </CollapsiblePanel>
      </CollapsibleRoot>
    </section>
  )
}

const SubagentRowContent = memo(function SubagentRowContent({
  activityId,
  assignmentIndex,
  assignmentGroup,
  createdAt,
  name,
  state,
  onOpen,
}: {
  activityId: string
  assignmentIndex?: number
  assignmentGroup?: string
  createdAt: number
  name: string
  state: AgentState
  onOpen?: OpenSubagent
}) {
  const { t } = useConversationTranslation()
  const statusId = useId()
  const status = t(`subagent.status_${state}`)
  const content = (
    <>
      <AgentFace
        state={state}
        seed={activityId}
        assignmentIndex={assignmentIndex}
        assignmentGroup={assignmentGroup}
        createdAt={createdAt}
        className="size-6"
      />
      <span className="subagent-label min-w-0 flex-1" aria-live="polite" aria-atomic="true">
        <Tooltip label={name} onlyWhenTruncated="not-full">
          <span className="min-w-0 truncate">{name}</span>
        </Tooltip>
        <span
          className="flex shrink-0 items-center gap-1 text-xs text-text-secondary"
          id={statusId}
          data-testid="subagent-activity-status"
        >
          {outcomes[state]}
          {status}
        </span>
      </span>
      {onOpen && (
        <ChevronRight
          className="size-3.5 shrink-0 text-text-muted group-hover:text-text-primary"
          aria-hidden="true"
        />
      )}
    </>
  )
  const row =
    'subagent-entry flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left text-sm'
  return (
    <>
      <SubagentRoute />
      {onOpen ? (
        <ControlButton
          variant="unstyled"
          type="button"
          className={`${row} group cursor-pointer hover:bg-muted focus-visible:bg-muted`}
          aria-label={t('subagent.open_agent', { name })}
          aria-describedby={statusId}
          onClick={() => onOpen(activityId)}
          data-testid="subagent-activity-chip"
        >
          {content}
        </ControlButton>
      ) : (
        <span className={row} data-testid="subagent-activity-chip">
          {content}
        </span>
      )}
    </>
  )
})

export function SubagentRoute() {
  return (
    <span className="subagent-route" aria-hidden="true">
      <svg viewBox="0 0 60 30" preserveAspectRatio="none" className="subagent-wire">
        <path
          d="M0 30C20 30 40 0 60 0"
          vectorEffect="non-scaling-stroke"
          fill="none"
          stroke="currentColor"
        />
      </svg>
      <span className="subagent-delivery">
        <span className="subagent-parcel">
          <Mail className="size-3.5 bg-background" />
        </span>
      </span>
    </span>
  )
}
