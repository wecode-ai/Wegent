import { ChevronDown, FileText, Pencil, Search, SquareTerminal, Wrench } from 'lucide-react'
import type { ReactElement, ReactNode, TransitionEvent } from 'react'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CompositedSpinner } from '../../issue-detail/CompositedSpinner'
import { Button as ControlButton } from '../../markdown/Button'
import { AssistantThinkingIndicator } from '../AssistantThinkingIndicator'
import type { countProcessingActivityKinds } from './ProcessingActivity'
import { ContextCompactionIndicator, ToolActivityGroup } from './ProcessingActivity'
import { SubagentActivityGroup } from './SubagentBlockItem'
import { ToolBlockItem, type ToolApprovalDisplayState } from './ToolBlockItem'
import type { FileEditDurationsByBlock } from './ToolFileChanges'
import { type ToolActivityLabels } from './processingDisplayTypes'
import { getProcessingDetailStateKey } from './processingExpansionState'
import { isContextCompactionToolBlock, type ProcessingDisplayRow } from './toolBlockActivity'
import type { ProcessingBlock, SubagentBlock } from './types'
import {
  useProcessingSummaryDuration,
  type ProcessingSummaryTiming,
} from './useProcessingSummaryDuration'
import { Tooltip } from '../../controls/Tooltip'

export const ProcessingSummaryHeader = memo(function ProcessingSummaryHeader({
  canToggle,
  timing,
  expanded,
  isRunning,
  rows,
  stats,
  onToggle,
  title,
  announceTitle = false,
  labels,
}: {
  canToggle: boolean
  timing?: ProcessingSummaryTiming
  expanded: boolean
  isRunning: boolean
  rows: ProcessingDisplayRow[]
  stats: ReturnType<typeof countProcessingActivityKinds>
  onToggle: () => void
  title: string
  announceTitle?: boolean
  labels: ToolActivityLabels
}) {
  const duration = useProcessingSummaryDuration(timing)
  const titleContent = (
    <>
      {rows.length > 0 ? (
        <ChevronDown
          data-testid="processing-summary-chevron"
          className={`h-3.5 w-3.5 shrink-0 transition-transform ${expanded ? '' : '-rotate-90'}`}
          strokeWidth={2}
          aria-hidden="true"
        />
      ) : null}
      <span
        className="font-medium text-text-secondary"
        role={announceTitle ? 'status' : undefined}
        aria-live={announceTitle ? 'polite' : undefined}
        aria-atomic={announceTitle ? true : undefined}
      >
        {title}
      </span>
    </>
  )

  return (
    <div
      className="flex min-h-8 min-w-0 items-center gap-2 text-xs text-text-muted"
      data-testid="processing-summary-header"
    >
      {canToggle ? (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="processing-summary-toggle"
          className="inline-flex shrink-0 items-center gap-1 hover:text-text-primary"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-label={duration ? `${title} 已处理 ${duration}` : `${title} 已处理`}
        >
          {titleContent}
        </ControlButton>
      ) : (
        <span className="inline-flex shrink-0 items-center gap-1">{titleContent}</span>
      )}
      <ToolActivityStats stats={stats} labels={labels} />
      {isRunning || duration ? (
        <span className="ml-auto inline-flex shrink-0 items-center gap-1">
          {isRunning ? (
            <CompositedSpinner
              className="h-3 w-3 text-blue-500 [contain:paint]"
              strokeWidth={1.8}
            />
          ) : null}
          {duration}
        </span>
      ) : null}
    </div>
  )
})

function ToolActivityStats({
  stats,
  labels,
}: {
  stats: ReturnType<typeof countProcessingActivityKinds>
  labels: ToolActivityLabels
}) {
  const items = [
    {
      key: 'command',
      count: stats.command,
      label: labels.command,
      icon: SquareTerminal,
    },
    { key: 'file', count: stats.file, label: labels.file, icon: FileText },
    { key: 'search', count: stats.search, label: labels.search, icon: Search },
    { key: 'edit', count: stats.edit, label: labels.edit, icon: Pencil },
    { key: 'other', count: stats.other, label: labels.other, icon: Wrench },
  ].filter(item => item.count > 0)

  if (items.length === 0) return null

  return (
    <div
      className="flex min-w-0 items-center gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      data-testid="processing-tool-stats"
    >
      {items.map(({ key, count, label, icon: Icon }) => (
        <Tooltip key={key} label={`${label} ${count}`} onlyWhenTruncated="not-full">
          <span
            className="inline-flex shrink-0 items-center gap-1"
            aria-label={`${label} ${count}`}
          >
            <Icon className="h-3.5 w-3.5" strokeWidth={1.7} aria-hidden="true" />
            <span className="font-mono">{count}</span>
          </span>
        </Tooltip>
      ))}
    </div>
  )
}

export function LiveProcessingPreview({
  rows,
  toolApprovals,
  showThinking,
  thinkingContent,
  onOpenWorkspaceFile,
  fileEditDurations,
  detailStateScopeKey,
  onExpandedDetailChange,
  onOpenSubagent,
}: {
  rows: ProcessingDisplayRow[]
  toolApprovals?: ReadonlyMap<string, ToolApprovalDisplayState>
  showThinking: boolean
  thinkingContent?: string
  onOpenWorkspaceFile?: (path: string) => void
  fileEditDurations: FileEditDurationsByBlock
  detailStateScopeKey?: string
  onExpandedDetailChange?: (expanded: boolean) => void
  onOpenSubagent?: (block: SubagentBlock) => void
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [expandedRowIds, setExpandedRowIds] = useState<Set<string>>(() => new Set())
  const hasExpandedDetail = expandedRowIds.size > 0 && rows.some(row => expandedRowIds.has(row.id))
  const updateExpandedRow = useCallback((rowId: string, expanded: boolean) => {
    setExpandedRowIds(current => {
      if (current.has(rowId) === expanded) return current
      const next = new Set(current)
      if (expanded) next.add(rowId)
      else next.delete(rowId)
      return next
    })
  }, [])

  useLayoutEffect(() => {
    onExpandedDetailChange?.(hasExpandedDetail)
  }, [hasExpandedDetail, onExpandedDetailChange])

  useLayoutEffect(() => {
    if (hasExpandedDetail) return
    // Coalesce tool updates before scrolling the preview.
    const frame = requestAnimationFrame(() => {
      const scrollArea = scrollRef.current
      // The browser clamps the offset to the current scroll range.
      if (scrollArea) scrollArea.scrollTop = Number.MAX_SAFE_INTEGER
    })
    return () => cancelAnimationFrame(frame)
  }, [rows.length, showThinking, hasExpandedDetail])

  const renderBlock = useMemo(() => {
    const elements = new WeakMap<
      ProcessingBlock,
      { element: ReactElement; approvalState?: ToolApprovalDisplayState }
    >()
    return (
      block: ProcessingBlock,
      approvalState?: ToolApprovalDisplayState,
      fileEditDurations?: FileEditDurationsByBlock
    ) => {
      const cached = elements.get(block)
      if (cached && cached.approvalState === approvalState) return cached.element
      const element = (
        <LiveProcessingPreviewRow
          key={block.id}
          block={block}
          approvalState={approvalState}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
          fileEditDurations={fileEditDurations}
          onExpandedChange={updateExpandedRow}
          stateKey={
            detailStateScopeKey
              ? getProcessingDetailStateKey(detailStateScopeKey, block.id)
              : undefined
          }
          onOpenSubagent={onOpenSubagent}
        />
      )
      // Historical tools retain their block identity when another tool streams.
      if (block.type !== 'file_changes') elements.set(block, { element, approvalState })
      return element
    }
  }, [onOpenWorkspaceFile, detailStateScopeKey, updateExpandedRow, onOpenSubagent])

  // Reasoning deltas update the footer without reconciling the tool history.
  const toolRows = useMemo(
    () =>
      rows.map(row =>
        row.type === 'activity_group' ? (
          <div key={row.id} className="min-h-8 min-w-0 py-1">
            <ToolActivityGroup
              row={row}
              initialExpanded={false}
              onOpenWorkspaceFile={onOpenWorkspaceFile}
            />
          </div>
        ) : (
          renderBlock(
            row.block,
            toolApprovals?.get(row.block.id),
            row.block.type === 'file_changes' ? fileEditDurations : undefined
          )
        )
      ),
    [rows, renderBlock, fileEditDurations, onOpenWorkspaceFile, toolApprovals]
  )

  return (
    <div className="ml-2 min-w-0 border-l border-border pl-3" data-testid="processing-live-preview">
      <div
        ref={scrollRef}
        className="scrollbar-soft flex min-w-0 flex-col"
        data-testid="processing-live-preview-scroll"
        style={{
          maxHeight: hasExpandedDetail ? 'none' : '7rem',
          overflowY: hasExpandedDetail ? 'visible' : 'auto',
        }}
      >
        {toolRows}
        {showThinking ? (
          <div className="flex min-h-8 items-center py-1 text-sm" data-testid="tool-block-thinking">
            <AssistantThinkingIndicator
              content={thinkingContent}
              testId="tool-thinking-indicator"
            />
          </div>
        ) : null}
      </div>
    </div>
  )
}

const LiveProcessingPreviewRow = memo(function LiveProcessingPreviewRow({
  block,
  approvalState,
  fileEditDurations,
  onOpenWorkspaceFile,
  onExpandedChange,
  stateKey,
  onOpenSubagent,
}: {
  block: ProcessingBlock
  approvalState?: ToolApprovalDisplayState
  fileEditDurations?: FileEditDurationsByBlock
  onOpenWorkspaceFile?: (path: string) => void
  onExpandedChange: (rowId: string, expanded: boolean) => void
  stateKey?: string
  onOpenSubagent?: (block: SubagentBlock) => void
}) {
  const handleExpandedChange = useCallback(
    (expanded: boolean) => onExpandedChange(block.id, expanded),
    [onExpandedChange, block.id]
  )
  const isTool = block.type === 'tool'

  if (isTool && isContextCompactionToolBlock(block)) {
    return <ContextCompactionIndicator block={block} />
  }

  if (block.type === 'subagent') {
    return <SubagentActivityGroup blocks={[block]} onOpenSubagent={onOpenSubagent} />
  }

  return (
    <ToolBlockItem
      block={block}
      approvalState={approvalState}
      compact={isTool}
      fileEditDurations={fileEditDurations}
      onOpenWorkspaceFile={isTool ? onOpenWorkspaceFile : undefined}
      onExpandedChange={handleExpandedChange}
      stateKey={stateKey}
    />
  )
})

export function CollapsibleProcessingContent({
  expanded,
  children,
  keepMounted = false,
  testId = 'processing-collapse-content',
}: {
  expanded: boolean
  children: ReactNode
  keepMounted?: boolean
  testId?: string
}) {
  const contentRef = useRef<HTMLDivElement>(null)
  const previousExpandedRef = useRef(expanded)
  const [isRendered, setIsRendered] = useState(() => expanded || keepMounted)
  const [maxHeight, setMaxHeight] = useState(() => (expanded ? 'none' : '0px'))
  const shouldRender = expanded || keepMounted || isRendered

  if (expanded && !isRendered) {
    setIsRendered(true)
  }

  useLayoutEffect(() => {
    if (!shouldRender) return

    const content = contentRef.current
    if (!content) return

    const wasExpanded = previousExpandedRef.current
    let frame: number | undefined

    if (expanded) {
      setMaxHeight(wasExpanded ? 'none' : `${content.scrollHeight}px`)
    } else {
      if (wasExpanded) {
        setMaxHeight(`${content.scrollHeight}px`)
        frame = requestAnimationFrame(() => setMaxHeight('0px'))
      } else {
        setMaxHeight('0px')
      }
    }

    previousExpandedRef.current = expanded

    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [expanded, shouldRender])

  const handleTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (event.propertyName !== 'max-height') return
    if (expanded) {
      setMaxHeight('none')
      return
    }
    if (!keepMounted) setIsRendered(false)
  }
  const allowOverflow = expanded && maxHeight === 'none'

  return (
    <div
      data-testid={testId}
      aria-hidden={!expanded}
      inert={!expanded ? true : undefined}
      onTransitionEnd={handleTransitionEnd}
      className={[
        'transition-[max-height,opacity] [transition-duration:260ms] [transition-timing-function:cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none',
        allowOverflow ? 'overflow-visible' : 'overflow-hidden',
        expanded ? 'opacity-100' : 'pointer-events-none opacity-0',
      ].join(' ')}
      style={{ maxHeight }}
    >
      {shouldRender ? (
        <div
          ref={contentRef}
          className={[
            'min-h-0 transition-transform [transition-duration:260ms] [transition-timing-function:cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none',
            allowOverflow ? 'overflow-visible' : 'overflow-hidden',
            expanded ? 'translate-y-0' : '-translate-y-1',
          ].join(' ')}
        >
          {children}
        </div>
      ) : null}
    </div>
  )
}
