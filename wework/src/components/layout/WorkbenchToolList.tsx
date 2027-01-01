import { useCallback, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Check, ListChecks, Pin, PinOff, Search, X } from 'lucide-react'
import { isImeComposingEvent } from '@wegent/chat-core/ime'
import { unqualifiedExecutionToolId } from '@wegent/chat-core/runtime-model-selection'
import { IconButton, TextField } from '@wegent/collaboration/controls'
import { controlMenuOption } from '@wegent/collaboration/controls/recipes'
import { useElementHeight, useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useTranslation } from '@/hooks/useTranslation'
import { getModelBaseLabel } from '@/lib/model-ui'
import { getRuntimeProvider, type ConversationExecutionTool } from '@/providers'
import { WorkbenchToolIcon } from './WorkbenchToolIcon'
import { toolDirectory, type ToolDirectory } from './workbenchToolDirectory'
import { useWorkbenchToolSearch } from './useWorkbenchToolSearch'

type Tool = ConversationExecutionTool

interface WorkbenchToolListProps {
  tools: readonly Tool[]
  modelSetup?: Tool
  selectedToolId?: string
  browsingToolId?: string
  onChoose(tool: Tool): void
  mobile: boolean
  ownershipKey?: string
  enterParallel?: () => void
}

const headerHeight = 28
const overscan = 3

function ToolRow({
  tool,
  needsSetup,
  position,
  selected,
  browsing,
  duplicate,
  showModel,
  pinned,
  onChoose,
  togglePin,
}: {
  tool: Tool
  needsSetup: boolean
  position: number
  selected: boolean
  browsing?: boolean
  duplicate: boolean
  showModel: boolean
  pinned: boolean
  onChoose(tool: Tool): void
  togglePin(tool: Tool): void
}) {
  const { t } = useTranslation('common')
  const detail = duplicate
    ? unqualifiedExecutionToolId(tool.id)
    : showModel && tool.preferredModel
      ? getModelBaseLabel(tool.preferredModel)
      : undefined
  const action = needsSetup ? t('workbench.tool_configure_models') : undefined
  const name = action || detail ? tool.label + ' · ' + (action ?? detail) : tool.label
  const PinIcon = pinned ? PinOff : Pin
  return (
    <div className="group/tool flex h-full items-center gap-0.5" data-tool-row={position}>
      <Button
        type="button"
        variant="unstyled"
        data-testid={
          needsSetup
            ? 'workbench-harness-setup-' + tool.id
            : getRuntimeProvider(tool.runtime).modelPolicy.toolOptionTestId(tool.id)
        }
        data-tool-position={position}
        aria-label={name}
        aria-pressed={needsSetup ? undefined : selected}
        aria-current={browsing ? 'location' : undefined}
        data-selected={selected || undefined}
        data-highlighted={(browsing ?? selected) || undefined}
        className={`${controlMenuOption} flex h-full min-w-0 flex-1 items-center gap-1.5 px-2 text-left text-text-primary`}
        onClick={() => onChoose(tool)}
      >
        <WorkbenchToolIcon toolId={tool.id} />
        <span className="min-w-0 flex-1 leading-4">
          <span className="block truncate">{tool.label}</span>
          {detail && <span className="block truncate text-xs text-text-secondary">{detail}</span>}
        </span>
        {action && <span className="shrink-0 text-xs text-text-secondary">{action}</span>}
        {selected && <Check aria-hidden className="size-4 shrink-0 text-link" />}
      </Button>
      <div className="flex shrink-0 text-text-secondary md:pointer-fine:opacity-0 md:group-hover/tool:opacity-100 md:group-focus-within/tool:opacity-100">
        <IconButton
          type="button"
          density="compact"
          data-testid={`workbench-tool-pin-${tool.id}`}
          aria-label={t(pinned ? 'workbench.tool_unpin' : 'workbench.tool_pin', { name })}
          onClick={() => togglePin(tool)}
        >
          <PinIcon aria-hidden className="size-4" />
        </IconButton>
      </div>
    </div>
  )
}

export function WorkbenchToolList({
  tools,
  modelSetup,
  onChoose,
  selectedToolId,
  browsingToolId,
  mobile,
  ownershipKey,
  enterParallel,
}: WorkbenchToolListProps) {
  const { t } = useTranslation('common')
  const catalog = useMemo(() => toolDirectory(tools, ownershipKey), [tools, ownershipKey])
  const [change, setChange] = useState<{ base: ToolDirectory; order: ToolDirectory }>()
  const directory = change && change.base === catalog ? change.order : catalog
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const term = query.trim().toLocaleLowerCase()
  const search = useWorkbenchToolSearch(tools, term)
  const results = search.results
  const count = results?.length ?? tools.length
  const pinned = term ? 0 : directory.pinnedCount
  const height = mobile ? 48 : 36
  const groupOffset = !term && (pinned || !enterParallel) ? headerHeight : 0
  const secondGroup = pinned > 0 && pinned < count
  const contentHeight = count * height + groupOffset + (secondGroup ? headerHeight : 0)
  const at = (index: number) => (results ? results[index] : directory.at(index))
  const rowTop = useCallback(
    (index: number) =>
      index * height + groupOffset + (secondGroup && index >= pinned ? headerHeight : 0),
    [height, groupOffset, secondGroup, pinned]
  )

  const list = useRef<HTMLDivElement>(null)
  const [viewportHeight, observe] = useElementHeight<HTMLDivElement>()
  const [topRow, setTopRow] = useState(0)
  const [focus, setFocus] = useState<{ position: number }>()
  useFocusRequest(list, focus, {
    enabled: !!focus,
    selector: `[data-tool-position="${focus?.position}"]`,
    preventScroll: true,
  })
  const moveTo = useCallback(
    (node: HTMLDivElement, position: number) => {
      if (position <= 0) {
        node.scrollTop = 0
        setTopRow(0)
        return
      }
      const top = rowTop(position)
      const bottom = top + height
      if (top < node.scrollTop) node.scrollTop = top
      else if (bottom > node.scrollTop + node.clientHeight)
        node.scrollTop = bottom - node.clientHeight
      setTopRow(Math.floor(node.scrollTop / height))
    },
    [rowTop, height]
  )

  const browsingPosition = directory.position(browsingToolId)
  const visiblePosition = term
    ? 0
    : browsingPosition >= 0
      ? browsingPosition
      : directory.position(selectedToolId)
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      list.current = node
      if (!node) return
      moveTo(node, visiblePosition)
      return observe(node)
    },
    [observe, visiblePosition, moveTo]
  )

  function choose(tool: Tool) {
    setQuery('')
    onChoose(tool)
  }
  function keydown(event: KeyboardEvent<HTMLDivElement>) {
    const node = list.current
    if (!node || isImeComposingEvent(event) || event.metaKey || event.altKey || event.ctrlKey)
      return
    const inSearch = event.target === input.current
    if (event.key === 'Escape' && query) {
      event.preventDefault()
      event.stopPropagation()
      setQuery('')
      input.current?.focus()
      return
    }
    if (inSearch && event.key === 'Enter') {
      event.preventDefault()
      const first = at(0)
      if (first) choose(first)
      return
    }
    if (!count || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
    const current = Number(
      (event.target as HTMLElement).closest('[data-tool-row]')?.getAttribute('data-tool-row') ?? -1
    )
    event.preventDefault()
    const position =
      event.key === 'ArrowDown' ? (current + 1) % count : current <= 0 ? count - 1 : current - 1
    moveTo(node, position)
    setFocus({ position })
  }

  const first = Math.max(0, topRow - Math.ceil((2 * headerHeight) / height) - overscan)
  const end = Math.min(count, topRow + Math.ceil((viewportHeight || 300) / height) + overscan)
  const label = t('workbench.tool_search')
  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={keydown}>
      <div className="mx-2 mb-1 mt-2 flex shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background pl-2 pr-1 text-text-secondary keyboard:focus-within:ring-2 keyboard:focus-within:ring-focus/40">
        <Search className="size-4 shrink-0" aria-hidden />
        <TextField
          ref={input}
          appearance="plain"
          density="compact"
          data-testid="workbench-tool-search"
          autoComplete="off"
          aria-label={label}
          placeholder={label}
          value={query}
          className="min-w-0 flex-1"
          onChange={event => {
            if (list.current) moveTo(list.current, 0)
            setQuery(event.currentTarget.value)
          }}
        />
        {query && (
          <IconButton
            type="button"
            density="compact"
            data-testid="workbench-tool-search-clear"
            aria-label={t('workbench.project_picker_clear_search')}
            onClick={() => {
              setQuery('')
              input.current?.focus()
            }}
          >
            <X className="size-4" aria-hidden />
          </IconButton>
        )}
      </div>
      {enterParallel && (
        <div
          data-testid="workbench-tool-heading"
          className="flex shrink-0 items-center justify-between pl-3.5 pr-1.5 text-xs font-medium text-text-secondary"
        >
          {t('workbench.tools_all')}
          <IconButton
            type="button"
            density="compact"
            data-testid="model-selector-parallel-toggle"
            aria-label={t('workbench.parallel_models')}
            showTooltip
            onClick={enterParallel}
          >
            <ListChecks aria-hidden className="size-4" />
          </IconButton>
        </div>
      )}
      <div
        ref={attach}
        data-testid="workbench-agent-tabs"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5"
        onScroll={event => setTopRow(Math.floor(event.currentTarget.scrollTop / height))}
      >
        {!count ? (
          <div role="status" className="px-2 py-3 text-center text-sm text-text-secondary">
            {search.pending
              ? t('workbench.search_loading')
              : search.failed
                ? t('workbench.search_failed')
                : term
                  ? t('workbench.global_search_no_results')
                  : t('workbench.conversation_tools_empty')}
          </div>
        ) : (
          <div className="relative" style={{ height: contentHeight }}>
            {groupOffset > 0 && (
              <div
                className="absolute inset-x-2 top-0 flex items-center gap-1 text-xs font-medium text-text-secondary"
                style={{ height: headerHeight }}
              >
                {pinned ? (
                  <>
                    <Pin aria-hidden className="size-3" />
                    {t('workbench.pinned')}
                  </>
                ) : (
                  t('workbench.tools_all')
                )}
              </div>
            )}
            {secondGroup && (
              <div
                className="absolute inset-x-2 flex items-center text-xs font-medium text-text-secondary"
                style={{ height: headerHeight, top: headerHeight + pinned * height }}
              >
                {t('workbench.tools_other')} · {count - pinned}
              </div>
            )}
            {Array.from({ length: Math.max(0, end - first) }, (_, i) => {
              const position = first + i
              const tool = at(position)!
              return (
                <div
                  key={tool.id}
                  className="absolute inset-x-0"
                  style={{ top: rowTop(position), height }}
                >
                  <ToolRow
                    tool={tool}
                    needsSetup={tool === modelSetup}
                    selected={tool !== modelSetup && selectedToolId === tool.id}
                    browsing={browsingPosition >= 0 ? browsingToolId === tool.id : undefined}
                    pinned={directory.isPinned(tool.id)}
                    duplicate={directory.duplicates.has(tool.label)}
                    showModel={mobile && !term}
                    position={position}
                    onChoose={choose}
                    togglePin={target =>
                      setChange({ base: catalog, order: directory.togglePin(target.id) })
                    }
                  />
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
