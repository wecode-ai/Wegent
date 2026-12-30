import { attachWhenConnected } from '../../attachWhenConnected'
import Panzoom, { type PanzoomEventDetail, type PanzoomObject } from '@panzoom/panzoom'
import { Check, CircleAlert, CirclePause, Mail, Minus, Plus, Users } from 'lucide-react'
import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { Popover, PopoverContent, PopoverTrigger } from '../../controls/Popover'
import { controlOption, controlPopup } from '../../controls/recipes'
import { IconButton } from '../../controls/IconButton'
import {
  observeAnimationVisibility,
  useDOMEvent,
  useElementHeight,
  useElementWidth,
  useFocusRequest,
} from '../../dom-events'
import { Button } from '../../markdown/Button'
import { diagramToolbar } from '../../markdown/diagramControls'
import { AgentFace, SubagentAvatar } from '../avatars/SubagentAvatar'
import { useConversationTranslation } from '../ConversationTranslation'
import { subagentGraphLayout } from './subagentGraphLayout'
import {
  getProcessingAnchor,
  getSubagentName,
  getSubagentState,
  type OpenSubagent,
} from './subagentPresentation'
import { getTurnBlock, type SubagentTurn } from './subagentTurns'

const badges = {
  done: <Check className="size-3.5 text-success" strokeWidth={3} />,
  interrupted: <CirclePause className="size-3.5 text-warning" />,
  failed: <CircleAlert className="size-3.5 text-destructive" />,
  working: <span className="size-2 rounded-full bg-text-primary" />,
}

type Layout = ReturnType<typeof subagentGraphLayout>
const minScale = 0.5
const defaultMaxScale = 8

// Keep the fitted content separate from the user's transform. Resizing the
// pane or updating the graph never rebinds the drag handlers.
function GraphCanvas({
  layout,
  anchor,
  memberMenu,
  children,
}: {
  layout: Layout
  anchor: { left: number; top: number }
  memberMenu: ReactNode
  children: ReactNode
}) {
  const { translate } = useConversationTranslation()
  const [width, measureWidth] = useElementWidth<HTMLDivElement>(true, {
    initialMeasure: false,
  })
  const [height, measureHeight] = useElementHeight<HTMLDivElement>()
  const [zoom, setZoom] = useState(1)
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null)
  const manualPosition = useRef(false)
  const camera = useRef<PanzoomObject | null>(null)
  const attach = useCallback(
    (node: HTMLDivElement | null) =>
      attachWhenConnected(node, layer => {
        const instance = Panzoom(layer, {
          canvas: true,
          minScale,
          maxScale: defaultMaxScale,
          cursor: 'grab',
          overflow: 'clip',
          excludeClass: 'subagent-map-node',
          touchAction: 'pan-y',
        })
        camera.current = instance
        const change = (event: Event) => {
          const { originalEvent } = (event as CustomEvent<PanzoomEventDetail>).detail
          if (originalEvent) manualPosition.current = true
          if (event.type === 'panzoomreset') manualPosition.current = false
          if (event.type !== 'panzoompan') setZoom(instance.getScale())
        }
        layer.addEventListener('panzoompan', change)
        layer.addEventListener('panzoomzoom', change)
        layer.addEventListener('panzoomreset', change)
        return () => {
          layer.removeEventListener('panzoompan', change)
          layer.removeEventListener('panzoomzoom', change)
          layer.removeEventListener('panzoomreset', change)
          instance.destroy()
          camera.current = null
        }
      }),
    []
  )
  useDOMEvent<WheelEvent>(
    viewport,
    'wheel',
    event => {
      if (!event.ctrlKey && !event.metaKey) return
      camera.current?.zoomWithWheel(event)
    },
    { passive: false }
  )
  const fit = Math.min(1.12, width / layout.width, height / layout.height)
  // Even densely populated turns must zoom to at least native label size.
  const maxScale = fit > 0 ? Math.max(defaultMaxScale, 2 / fit) : defaultMaxScale
  const configureViewport = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return
      setViewport(node)
      camera.current?.setOptions({ maxScale })
    },
    [maxScale]
  )
  const reset = () => {
    manualPosition.current = false
    camera.current?.reset({ animate: false })
  }
  function zoomByButton(action: 'zoomIn' | 'zoomOut') {
    const instance = camera.current
    if (!instance) return
    instance[action]({ animate: false })
    if (manualPosition.current) return
    // A radial graph can be empty at the viewport center. Bring the selected
    // member towards the center as we zoom, reversing the shift on zoom out.
    const scale = instance.getScale()
    const shift = fit * Math.max(0, 1 - 1 / (scale * scale))
    instance.pan((layout.width / 2 - anchor.left) * shift, (layout.height / 2 - anchor.top) * shift)
  }

  return (
    <div
      ref={observeAnimationVisibility}
      className="subagent-map"
      data-testid="subagent-graph"
      data-compact={layout.height < 110 || undefined}
    >
      <div ref={measureWidth} className="size-full">
        <div ref={measureHeight} className="size-full">
          <div
            ref={configureViewport}
            className="size-full"
            data-testid="subagent-graph-canvas"
            onFocus={event => {
              if (event.target.matches(':focus-visible')) reset()
            }}
          >
            <div ref={attach} className="relative size-full">
              <div
                className="absolute left-1/2 top-1/2"
                style={{
                  width: layout.width,
                  height: layout.height,
                  transform: 'translate(-50%, -50%) scale(' + fit + ')',
                }}
              >
                {children}
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className={diagramToolbar + ' bottom-1 right-1'}>
        {fit > 0 && fit * zoom < 0.75 && memberMenu}
        <IconButton
          density="compact"
          aria-label={translate('workbench.diagram_zoom_out')}
          data-testid="subagent-graph-zoom-out"
          disabled={zoom <= minScale}
          onClick={() => zoomByButton('zoomOut')}
        >
          <Minus />
        </IconButton>
        <IconButton
          density="compact"
          aria-label={translate('workbench.diagram_zoom_in')}
          data-testid="subagent-graph-zoom-in"
          disabled={zoom >= maxScale}
          onClick={() => zoomByButton('zoomIn')}
        >
          <Plus />
        </IconButton>
      </div>
    </div>
  )
}

function moveMemberFocus(event: KeyboardEvent<HTMLButtonElement>) {
  const button = event.currentTarget
  const list = button.parentElement
  if (!list) return
  let next: Element | null
  switch (event.key) {
    case 'ArrowDown':
      next = button.nextElementSibling ?? list.firstElementChild
      break
    case 'ArrowUp':
      next = button.previousElementSibling ?? list.lastElementChild
      break
    case 'Home':
    case 'PageUp':
      next = list.firstElementChild
      break
    case 'End':
    case 'PageDown':
      next = list.lastElementChild
      break
    default:
      return
  }
  event.preventDefault()
  if (next instanceof HTMLButtonElement) next.focus()
}

// Keep an unscaled target for each member when the fitted buttons become small.
function MemberMenu({
  nodes,
  onOpen,
}: {
  nodes: { id: string; name: string; leader: string | undefined; state: string }[]
  onOpen: OpenSubagent
}) {
  const { t } = useConversationTranslation()
  const [open, setOpen] = useState(false)
  const label = t('subagent.choose_member')
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <IconButton
            aria-label={label}
            title={label}
            data-testid="subagent-graph-choose-member"
            density="compact"
          >
            <Users />
          </IconButton>
        }
      />
      <PopoverContent
        aria-label={label}
        side="top"
        align="end"
        className={controlPopup + ' w-64'}
        initialFocus="auto"
      >
        {open &&
          nodes.map(({ id, name, leader, state }, index) => (
            <Button
              key={id}
              variant="unstyled"
              type="button"
              data-testid={'subagent-graph-member-' + index}
              className={controlOption + ' focus-visible:bg-muted'}
              onKeyDown={moveMemberFocus}
              onClick={() => {
                setOpen(false)
                onOpen(id)
              }}
            >
              <span className="min-w-0">
                <span className="block truncate">{name}</span>
                <span className="block truncate text-xs text-text-secondary">
                  {leader && leader + ' · '}
                  {t('subagent.status_' + state)}
                </span>
              </span>
            </Button>
          ))}
      </PopoverContent>
    </Popover>
  )
}

interface Props {
  turn: SubagentTurn
  focusId?: string
  focusRequest?: object
  onOpen: OpenSubagent
}

export const SubagentGraph = memo(
  function SubagentGraph({ turn, focusId, focusRequest, onOpen }: Props) {
    const { t } = useConversationTranslation()
    const layout = useMemo(
      () => subagentGraphLayout(turn.blocks.length, turn.parents),
      [turn.blocks.length, turn.parents]
    )
    const target = useRef<HTMLButtonElement>(null)
    useFocusRequest(target, focusRequest, { enabled: !!focusRequest })
    const title = t('subagent.leader')
    const { centerX, centerY } = layout
    const nodes = layout.points.map(({ parent, left, top, path }, i) => {
      const block = getTurnBlock(turn, i)
      const unlinked = turn.unlinked?.has(i)
      return {
        block,
        index: i,
        id: getProcessingAnchor(block),
        state: getSubagentState(block),
        leader: unlinked
          ? undefined
          : parent === undefined
            ? title
            : getSubagentName(getTurnBlock(turn, parent), t, 'overview'),
        name: getSubagentName(block, t, 'overview'),
        left,
        top,
        path: unlinked ? undefined : path,
      } as const
    })

    // Preserve the status-first keyboard order without moving avatars as work finishes.
    const groups: Record<string, typeof nodes> = {
      working: [],
      failed: [],
      interrupted: [],
      done: [],
    }
    let anchor = nodes[0]
    for (const node of nodes) {
      groups[node.state].push(node)
      if (node.id === focusId) anchor = node
    }

    return (
      <GraphCanvas
        layout={layout}
        anchor={anchor}
        memberMenu={<MemberMenu nodes={nodes} onOpen={onOpen} />}
      >
        <svg aria-hidden="true" className="absolute inset-0 size-full">
          {nodes.map(
            ({ id, path, state }) =>
              path && (
                <path
                  key={id}
                  className="subagent-map-edge"
                  d={path}
                  data-state={state}
                  fill="none"
                  stroke="currentColor"
                />
              )
          )}
        </svg>
        {nodes.map(
          ({ id, state, path }, i) =>
            path &&
            state === 'working' && (
              <span
                key={id}
                aria-hidden="true"
                className="subagent-map-delivery"
                style={{
                  offsetPath: `path("${path}")`,
                  animationDelay: -i * 0.55 + 's',
                }}
              >
                <Mail className="size-3.5 bg-background" />
              </span>
            )
        )}
        <div className="subagent-map-hub" style={{ left: centerX, top: centerY }}>
          <AgentFace state={turn.counts.working ? 'working' : 'idle'} className="size-10" />
          <span
            className="max-w-full truncate rounded bg-background px-1 text-xs font-medium"
            title={title}
          >
            {title}
          </span>
        </div>
        {Object.values(groups)
          .flat()
          .map(({ block, id, name, leader, state, left, top, index }) => {
            const status = t('subagent.status_' + state)
            const description =
              leader === undefined
                ? t('subagent.status_summary', { agents: name, status })
                : t('subagent.graph_node', { name, leader, status })
            return (
              <Button
                variant="unstyled"
                key={id}
                ref={focusId === id ? target : undefined}
                type="button"
                data-testid="subagent-overview-item"
                aria-label={t('subagent.open_agent', { name })}
                aria-description={description}
                tooltip={description}
                className="subagent-map-node rounded-xl hover:bg-muted"
                style={{ left, top, '--member': index } as CSSProperties}
                onClick={() => onOpen(id)}
              >
                <span
                  data-testid="subagent-graph-node"
                  className="relative inline-flex rounded-full bg-background p-1"
                >
                  <SubagentAvatar block={block} className="size-7" />
                  <span
                    aria-hidden="true"
                    data-testid="subagent-overview-status"
                    className="absolute -right-1 bottom-0 grid size-4 place-items-center rounded-full bg-background"
                  >
                    {badges[state]}
                  </span>
                </span>
                <span className="max-w-full truncate rounded bg-background px-1 text-xs">
                  {name}
                </span>
              </Button>
            )
          })}
      </GraphCanvas>
    )
  },
  (previous, next) =>
    previous.turn.graphRevision === next.turn.graphRevision &&
    previous.focusId === next.focusId &&
    previous.focusRequest === next.focusRequest &&
    previous.onOpen === next.onOpen
)
