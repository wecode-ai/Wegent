import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { unqualifiedExecutionToolId } from '@wegent/chat-core/runtime-model-selection'
import { useElementHeight } from '@wegent/collaboration/dom-events'
import { controlOption } from '@wegent/collaboration/controls/recipes'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Check } from 'lucide-react'
import {
  getModelDisplayLabel,
  getModelUiMetadata,
  modelSelectionKeyWithinTool,
} from '@/lib/model-ui'
import type { ConversationExecutionTool as Tool } from '@/providers'
import type { UnifiedModel } from '@/types/api'
import { WorkbenchToolIcon } from './WorkbenchToolIcon'
import { taskTarget, sameTarget, type TaskTarget } from './parallelTaskTargets'

interface Directory {
  tools: readonly Tool[]
  activeId?: string
  selected?: readonly TaskTarget[]
  revealActiveRef: RefObject<(() => void) | null>
  browse(id: string): void
  choose(tool: Tool, model: UnifiedModel): void
}

const ModelDirectoryContext = createContext<Directory | null>(null)

export function ModelDirectoryProvider(props: { value: Directory | null; children: ReactNode }) {
  return <ModelDirectoryContext.Provider {...props} />
}

// Index the provider boundaries once per inventory. Individual models stay
// in their original arrays, including when multiple tools share a model ID.
function indexGroups(tools: readonly Tool[]) {
  const labels = new Set<string>()
  const duplicates = new Set<string>()
  const positions = new Map<string, number>()
  const groups: { tool: Tool; start: number }[] = []
  let count = 0
  for (const tool of tools) {
    if (!tool.preferredModel) continue
    if (labels.has(tool.label)) duplicates.add(tool.label)
    labels.add(tool.label)
    positions.set(tool.id, groups.length)
    groups.push({ tool, start: count })
    count += 1 + tool.models.length
  }
  return { groups, positions, count, duplicates }
}

const catalogs = new WeakMap<readonly Tool[], ReturnType<typeof indexGroups>>()

export function WorkbenchModelDirectory({
  children,
  empty,
}: {
  children?: ReactNode
  empty?: ReactNode
}) {
  const context = useContext(ModelDirectoryContext)
  const tools = context?.tools
  const catalog = useMemo(() => {
    if (!tools) return
    const cached = catalogs.get(tools)
    if (cached) return cached
    const index = indexGroups(tools)
    catalogs.set(tools, index)
    return index
  }, [tools])
  if (!catalog?.groups.length || !context) return children ?? empty
  if (children && catalog.groups.length < 2) return children
  const active = context.activeId ? catalog.positions.get(context.activeId) : undefined
  if (children && active === undefined) return children
  return (
    <DirectoryViewport key={context.activeId} {...context} catalog={catalog} active={active}>
      {children}
    </DirectoryViewport>
  )
}

const height = 36
const overscan = 4

function DirectoryViewport({
  active,
  catalog,
  children,
  revealActiveRef,
  browse,
  choose,
  selected,
}: Directory & {
  catalog: ReturnType<typeof indexGroups>
  active?: number
  children?: ReactNode
}) {
  const { groups, duplicates, count } = catalog
  const initial = active === undefined ? 0 : groups[active].start * height
  const jump = useRef<number | undefined>(undefined)
  const [top, setTop] = useState(initial)
  const [viewportHeight, observe] = useElementHeight<HTMLDivElement>()
  const [panelHeight, measure] = useElementHeight<HTMLDivElement>()
  // The current group keeps the shared picker (presets, variants and
  // reasoning). Its measured height displaces only the groups below it.
  const panel = children ? active : undefined
  const correction =
    panel !== undefined && panelHeight ? panelHeight - groups[panel].tool.models.length * height : 0
  const offset = (i: number) =>
    (groups[i]?.start ?? count) * height + (panel !== undefined && i > panel ? correction : 0)
  const groupAt = (y: number) => {
    let lo = 0
    let hi = groups.length
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1
      if (offset(mid) <= y) lo = mid
      else hi = mid
    }
    return lo
  }
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return
      const reveal = () => {
        node.scrollTop = initial
        jump.current = node.scrollTop
        setTop(jump.current)
      }
      revealActiveRef.current = reveal
      reveal()
      const stop = observe(node)
      return () => {
        stop?.()
        revealActiveRef.current = null
      }
    },
    [initial, observe, revealActiveRef]
  )

  const from = Math.max(0, top - overscan * height)
  const to = top + (viewportHeight || 342) + overscan * height
  const visible = new Set<number>()
  if (panel !== undefined) visible.add(panel)
  for (let i = groupAt(from); i < groups.length && offset(i) < to; i++) visible.add(i)

  return (
    <div
      ref={attach}
      data-testid="workbench-model-directory"
      data-model-directory=""
      className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain"
      onScroll={event => {
        const node = event.currentTarget
        setTop(Math.floor(node.scrollTop / height) * height)
        if (node.scrollTop === jump.current) return
        jump.current = undefined
        // A short group near the end may never reach the top of the viewport.
        const extent = Math.max(1, node.scrollHeight - node.clientHeight)
        const progress = Math.min(1, node.scrollTop / extent)
        const group =
          groups[groupAt(node.scrollTop + progress * Math.max(0, node.clientHeight - 1))]
        if (group) browse(group.tool.id)
      }}
    >
      <div className="relative" style={{ height: offset(groups.length) }}>
        {Array.from(visible)
          .sort((a, b) => a - b)
          .map(i => {
            const { tool } = groups[i]
            const start = offset(i)
            const first = Math.max(0, Math.floor((from - start) / height) - 1)
            const end = Math.min(tool.models.length, Math.ceil((to - start) / height))
            return (
              <section
                key={tool.id}
                data-tool-id={tool.id}
                aria-label={tool.label}
                className="absolute inset-x-0"
                style={{
                  top: start,
                  height: i === panel ? undefined : (tool.models.length + 1) * height,
                }}
              >
                <div
                  className="sticky top-0 z-10 flex items-center gap-1.5 border-b border-border/40 bg-popover px-2 text-xs font-medium text-text-secondary"
                  style={{ height }}
                >
                  <WorkbenchToolIcon toolId={tool.id} />
                  <span className="truncate">{tool.label}</span>
                  {duplicates.has(tool.label) && (
                    <span className="truncate text-text-tertiary">
                      {unqualifiedExecutionToolId(tool.id)}
                    </span>
                  )}
                </div>
                {i === panel ? (
                  <div ref={measure}>{children}</div>
                ) : (
                  <div style={{ paddingTop: first * height }}>
                    {Array.from({ length: Math.max(0, end - first) }, (_, n) => {
                      const model = tool.models[first + n]
                      const key = modelSelectionKeyWithinTool(model)
                      const id = model.modelId ?? model.name
                      const { familyLabel } = getModelUiMetadata(model)
                      const target = selected && taskTarget(tool, model)
                      const included = target && selected?.some(item => sameTarget(item, target))
                      return (
                        <Button
                          key={key}
                          variant="unstyled"
                          type="button"
                          className={controlOption + ' hover:bg-muted'}
                          style={{ height, minHeight: height }}
                          disabled={included || tool.selectableModels?.get(key) !== model}
                          aria-pressed={included}
                          data-testid={
                            selected && i === active
                              ? 'workbench-parallel-model-' + id
                              : 'workbench-tool-model-' + tool.id + '-' + id
                          }
                          data-model-id={id}
                          onClick={() => choose(tool, model)}
                        >
                          <span className="min-w-0 flex-1 truncate text-left">
                            {getModelDisplayLabel(model)}
                          </span>
                          {familyLabel && familyLabel !== tool.label && (
                            <span className="max-w-[40%] truncate text-xs text-text-secondary">
                              {familyLabel}
                            </span>
                          )}
                          {included && <Check className="size-4 shrink-0 text-link" aria-hidden />}
                        </Button>
                      )
                    })}
                  </div>
                )}
              </section>
            )
          })}
      </div>
    </div>
  )
}
