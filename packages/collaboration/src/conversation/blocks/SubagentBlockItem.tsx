import { Check, ChevronRight, CircleAlert, CirclePause, Mail } from 'lucide-react'
import { memo, useId, useRef, type Ref, type CSSProperties, type ReactElement } from 'react'
import { useFocusRequest } from '../../dom-events'
import { Tooltip } from '../../controls/Tooltip'
import { Button as ControlButton } from '../../markdown/Button'
import { useConversationTranslation } from '../ConversationTranslation'
import {
  type OpenSubagent,
  getProcessingAnchor,
  getSubagentName,
  getSubagentState,
  groupSubagentsByState,
} from './subagentPresentation'
import type { SubagentBlock } from './types'

const layouts = {
  inline: {
    members: 'subagent-members',
    groupId: 'subagent-activity-inline-group',
    itemId: 'subagent-activity-chip',
    statusId: 'subagent-activity-status',
  },
  overview: {
    members: 'subagent-members flex-1',
    groupId: 'subagent-overview-group',
    itemId: 'subagent-overview-item',
    statusId: 'subagent-overview-status',
  },
}

interface SubagentActivityGroupProps {
  focusRequest?: { activityId: string }
  variant?: keyof typeof layouts
  blocks: SubagentBlock[]
  onOpenSubagent?: OpenSubagent
}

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
  variant = 'inline',
  focusRequest,
}: SubagentActivityGroupProps) {
  const { t } = useConversationTranslation()
  const target = useRef<HTMLButtonElement>(null)
  useFocusRequest(target, focusRequest, { enabled: Boolean(focusRequest) })
  if (!blocks.length) return null

  const layout = layouts[variant]
  const groups = variant === 'overview' ? groupSubagentsByState(blocks) : null
  const rows: ReactElement[] = []
  let active = false
  const appendRows = (members: SubagentBlock[], groupState?: AgentState) => {
    for (const block of members) {
      const state = groupState ?? getSubagentState(block)
      const activityId = getProcessingAnchor(block)
      active ||= state === 'working'
      rows.push(
        <div
          key={activityId}
          className="subagent-row flex items-center"
          data-state={state}
          style={{ '--member': rows.length } as CSSProperties}
        >
          <SubagentRowContent
            activityId={activityId}
            name={getSubagentName(block, t, variant)}
            description={groups ? block.description : undefined}
            summary={groups ? block.summary : undefined}
            output={groups ? block.output : undefined}
            state={state}
            focus={focusRequest?.activityId === activityId ? target : undefined}
            layout={layout}
            onOpen={onOpenSubagent}
          />
        </div>
      )
    }
  }

  // Keep inline activities at their invocation positions and the overview in summary order.
  if (groups) {
    for (const [state, members] of groups) appendRows(members, state)
  } else {
    appendRows(blocks)
  }

  const face = <AgentFace state={active ? 'working' : 'idle'} className="size-8" />
  return (
    <section
      data-layout={variant}
      className="subagent-team flex w-full min-w-0 items-center text-text-primary"
      style={{ '--team-center': (blocks.length - 1) / 2 } as CSSProperties}
      aria-label={t('subagent.activity')}
      data-testid={layout.groupId}
    >
      {groups ? (
        <header className="sticky top-0 z-10 flex items-center gap-3 bg-background py-3">
          {face}
          <div>
            <h3 className="text-sm font-medium">{t('subagent.activity')}</h3>
            <div className="flex flex-wrap gap-x-3 text-xs text-text-secondary">
              {groups.map(
                ([state, members]) =>
                  members.length > 0 && (
                    <span key={state}>
                      {t(`subagent.status_${state}`)} {members.length}
                    </span>
                  )
              )}
            </div>
          </div>
        </header>
      ) : (
        face
      )}
      <div className={layout.members}>{rows}</div>
    </section>
  )
}

const SubagentRowContent = memo(function SubagentRowContent({
  activityId,
  name,
  description,
  summary,
  output,
  state,
  layout,
  focus,
  onOpen,
}: {
  activityId: string
  name: string
  description?: string
  summary?: string
  output?: string
  state: AgentState
  focus?: Ref<HTMLButtonElement>
  layout: (typeof layouts)[keyof typeof layouts]
  onOpen?: OpenSubagent
}) {
  const { t } = useConversationTranslation()
  const statusId = useId()
  const status = t(`subagent.status_${state}`)
  const excerpt = (value?: string) => {
    const text = value?.slice(0, 240).trim()
    return text !== name ? text : undefined
  }
  const preview =
    layout === layouts.overview &&
    ((state === 'working' && excerpt(description)) ||
      excerpt(summary) ||
      excerpt(output) ||
      excerpt(description))
  const previewId = preview ? `${statusId}-preview` : undefined
  const content = (
    <>
      <AgentFace state={state} seed={activityId} className="size-6" />
      <span className="subagent-label min-w-0 flex-1" aria-live="polite" aria-atomic="true">
        <Tooltip label={name} onlyWhenTruncated="not-full">
          <span className="min-w-0 truncate">{name}</span>
        </Tooltip>
        <span
          className="flex shrink-0 items-center gap-1 text-xs text-text-secondary"
          id={statusId}
          data-testid={layout.statusId}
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
      {preview && (
        <span
          id={previewId}
          className="col-span-full line-clamp-3 break-words text-sm leading-5 text-text-secondary"
        >
          {preview}
        </span>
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
          ref={focus}
          variant="unstyled"
          type="button"
          className={`${row} group cursor-pointer hover:bg-muted focus-visible:bg-muted`}
          aria-label={t('subagent.open_agent', { name })}
          aria-describedby={previewId ? `${statusId} ${previewId}` : statusId}
          onClick={() => onOpen(activityId)}
          data-testid={layout.itemId}
        >
          {content}
        </ControlButton>
      ) : (
        <span className={row} data-testid={layout.itemId}>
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

export function SubagentAvatar({
  block,
  className = 'size-6',
}: {
  block: SubagentBlock
  className?: string
}) {
  return (
    <AgentFace
      state={getSubagentState(block)}
      seed={getProcessingAnchor(block)}
      className={className}
    />
  )
}

const expressions = {
  working: 'M9 12v3m6-3v3',
  idle: 'M9 12v3m6-3v3',
  done: 'M7 14l2-2 2 2m2 0 2-2 2 2',
  interrupted: 'M7 14h3m4 0h3',
  failed: 'M7 12l3 3m0-3-3 3m7-3 3 3m0-3-3 3',
}

const aerials = ['M12 7V3m-1 0h2', 'M9 7 7 4m8 3 2-3', 'M12 7V4h4']

export function AgentFace({
  state,
  className,
  seed,
}: {
  state: AgentState | 'idle'
  className: string
  seed?: string
}) {
  return (
    <span
      className={`subagent-face relative shrink-0 ${className}`}
      data-state={state}
      data-avatar-seed={seed}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 24 24"
        className="size-full"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        fill="none"
      >
        <path
          d={
            seed
              ? aerials[seed.charCodeAt(seed.length - 1) % aerials.length]
              : 'M8 7 6 3l6 2 6-2-2 4'
          }
        />
        <path d="M1.5 12v3m21-3v3" />
        <rect x="4" y="7" width="16" height="13" rx="4.5" fill={seed ? 'none' : 'currentColor'} />
      </svg>
      <span className={`subagent-eyes absolute inset-0 ${seed ? '' : 'text-background'}`}>
        <svg
          viewBox="0 0 24 24"
          className="size-full"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <path d={expressions[state]} />
        </svg>
      </span>
    </span>
  )
}
