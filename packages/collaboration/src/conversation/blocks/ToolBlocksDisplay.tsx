import { getProcessingAnchor, type OpenSubagent } from './subagentPresentation'
import { Fragment, memo, useCallback, useMemo, useState } from 'react'
import { recordComponentRenderDiagnostic } from '../conversationDiagnostics'
import { useConversationTranslation } from '../ConversationTranslation'
import { useToolInteractionServices } from '../ToolInteractionServices'
import {
  isRuntimeRateLimitWaitBlock,
  isRuntimeRetryWaitBlock,
} from '@wegent/chat-core/runtime-conversation-turns'
import type { RequestUserInputResponse } from '@wegent/chat-core/runtime'
import type { ProcessingBlock, SubagentBlock } from './types'
import {
  isHiddenRequestUserInputBlock,
  isRequestUserInputBlock,
  isSettledRequestUserInputBlock,
} from '@wegent/chat-core/runtime-user-input'
import { ToolBlockItem, type ToolApprovalDisplayState } from './ToolBlockItem'
import { runtimeRetryStatus } from './runtimeRetryStatus'
import type { FileEditDurationsByBlock } from './ToolFileChanges'
import {
  RequestUserInputCard,
  RequestUserInputSummary,
  type RequestUserInputPayload,
  type RequestUserInputCardProps,
} from '../RequestUserInputCard'
import type { AssistantPlanOpenRequest } from '../AssistantPlanCard'
import {
  buildProcessingDisplayRows,
  isContextCompactionToolBlock,
  type ProcessingDisplayRow,
} from './toolBlockActivity'
import {
  collapsePersistentProcessingExpansions,
  getProcessingDetailStateKey,
  useAnyPersistentProcessingExpansion,
  usePersistentProcessingExpansion,
} from './processingExpansionState'
import { getFileEditDurationsBySourceBlock, getFileEditDurationsForRows } from './fileEditDurations'
import { SubagentActivityGroup } from './SubagentBlockItem'
import { type ProcessingDisplayItem } from './processingDisplayTypes'
import {
  ProcessingSummaryHeader,
  LiveProcessingPreview,
  CollapsibleProcessingContent,
} from './ProcessingPreview'
import {
  countProcessingActivityKinds,
  countProcessingToolCalls,
  ToolActivityGroup,
  ContextCompactionIndicator,
} from './ProcessingActivity'

/**
 * What a turn's process section occupies while it is collapsed, which is how a finished turn renders:
 * the summary row's `min-h-8` (32px) plus the section's own `mb-3` (12px). `messagePretextLayout` keeps
 * its intrinsic-height estimate in step with this, so the height a row is laid out at before it is
 * measured does not depend on how many blocks the turn happened to run.
 */
export const COLLAPSED_PROCESSING_HEIGHT = 44

const EMPTY_HIDDEN_REQUEST_USER_INPUT_IDS = new Set<string>()
const renderDefaultUserInput = (props: RequestUserInputCardProps) => (
  <RequestUserInputCard {...props} />
)

interface ToolBlocksDisplayProps {
  blocks: ProcessingBlock[]
  fileEditDurationsBySourceBlock?: FileEditDurationsByBlock
  isStreaming: boolean
  // Wall-clock epoch ms when the turn started (the assistant turn's
  // created_at). Used as the duration anchor so the elapsed time survives a
  // page refresh: after a refresh the in-progress blocks are re-streamed with
  // fresh client timestamps, so anchoring to the first block would restart the
  // timer from the refresh moment.
  startedAt?: number
  forceExpanded?: boolean
  processingPhase?: 'live' | 'intermediate' | 'final'
  showInterToolThinking?: boolean
  thinkingContent?: string
  showThinkingBlocks?: boolean
  showSummary?: boolean
  stateKey?: string
  detailStateScopeKey?: string
  onOpenWorkspaceFile?: (path: string) => void
  onRequestUserInputSubmit?: (response: RequestUserInputResponse) => void
  onRequestUserInputIgnore?: (payload: RequestUserInputPayload) => void
  onOpenAssistantPlan?: (request: AssistantPlanOpenRequest) => void
  hideRequestUserInputBlocks?: boolean
  hiddenRequestUserInputIds?: ReadonlySet<string>
  hideSubagents?: boolean
  onOpenSubagent?: OpenSubagent
}

export const ToolBlocksDisplay = memo(function ToolBlocksDisplay({
  blocks,
  fileEditDurationsBySourceBlock,
  isStreaming,
  startedAt,
  forceExpanded = false,
  processingPhase = 'live',
  showInterToolThinking = false,
  thinkingContent,
  showThinkingBlocks = false,
  showSummary = true,
  stateKey,
  detailStateScopeKey,
  onOpenWorkspaceFile,
  onRequestUserInputSubmit,
  onRequestUserInputIgnore,
  onOpenAssistantPlan,
  hideRequestUserInputBlocks = false,
  hiddenRequestUserInputIds,
  hideSubagents,
  onOpenSubagent,
}: ToolBlocksDisplayProps) {
  recordComponentRenderDiagnostic('tool-blocks-display')
  const { t } = useConversationTranslation()
  const activityLabels = useMemo(
    () => ({
      command: t('tool_activity.command'),
      file: t('tool_activity.file'),
      search: t('tool_activity.search'),
      edit: t('tool_activity.edit'),
      other: t('tool_activity.other'),
    }),
    [t]
  )
  const renderUserInput =
    useToolInteractionServices().renderRequestUserInput ?? renderDefaultUserInput
  const { retryBlock, hasRunningBlock } = useMemo(
    () => ({
      retryBlock:
        blocks.find(isRuntimeRateLimitWaitBlock) ??
        blocks.find(
          block =>
            isRuntimeRetryWaitBlock(block) &&
            block.type === 'tool' &&
            block.toolInput?.retry_reason === 'overload'
        ) ??
        blocks.find(isRuntimeRetryWaitBlock),
      hasRunningBlock: blocks.some(block => block.status !== 'done' && block.status !== 'error'),
    }),
    [blocks]
  )
  const retryWaiting = Boolean(retryBlock)
  const isRunning =
    (isStreaming && (processingPhase === 'live' || showInterToolThinking)) || hasRunningBlock
  const groupExpansionKeys = useMemo(
    () =>
      detailStateScopeKey
        ? blocks.map(block => `${detailStateScopeKey}:group:${block.id}`)
        : stateKey
          ? [`${stateKey}:processing`]
          : undefined,
    [blocks, detailStateScopeKey, stateKey]
  )
  const [userExpanded, setUserExpanded] = usePersistentProcessingExpansion(groupExpansionKeys)
  const [livePreviewCollapsed, setLivePreviewCollapsed] = useState(false)
  const [hasLocallyExpandedPreviewDetail, setHasLocallyExpandedPreviewDetail] = useState(false)
  const [mountedAt] = useState(() => Date.now())
  const turnStartedAt = startedAt ?? mountedAt
  const { displayItems, toolApprovals } = useMemo(() => {
    const hiddenIds = hiddenRequestUserInputIds ?? EMPTY_HIDDEN_REQUEST_USER_INPUT_IDS
    const items: ProcessingDisplayItem[] = []
    const toolApprovals = new Map<string, ToolApprovalDisplayState>()
    let pendingRegularBlocks: ProcessingBlock[] = []

    const flushRegularBlocks = () => {
      if (pendingRegularBlocks.length === 0) return
      const rows = buildProcessingDisplayRows(pendingRegularBlocks, {
        groupCompletedTools: false,
      })
      let pendingSubagents: SubagentBlock[] = []
      const flushSubagents = () => {
        if (pendingSubagents.length === 0) return
        items.push({
          type: 'subagent_group',
          // Appending a sibling must not remount agents that are already working.
          id: `subagents:${getProcessingAnchor(pendingSubagents[0])}`,
          blocks: pendingSubagents,
        })
        pendingSubagents = []
      }

      rows.forEach(row => {
        if (row.type === 'block' && row.block.type === 'subagent') {
          pendingSubagents.push(row.block)
          return
        }
        flushSubagents()
        items.push(row)
      })
      flushSubagents()
      pendingRegularBlocks = []
    }

    blocks.forEach(block => {
      if (hideSubagents && block.type === 'subagent') return
      if (!isRequestUserInputBlock(block)) {
        pendingRegularBlocks.push(block)
        return
      }

      const { toolCallId, interactionKind, interactionStatus, response } = block.renderPayload
      if (toolCallId && interactionKind === 'mcp_form') {
        if (
          interactionStatus === 'pending' ||
          interactionStatus === 'expired' ||
          interactionStatus === 'cancelled'
        ) {
          toolApprovals.set(toolCallId, interactionStatus)
        } else if (interactionStatus === 'answered') {
          if (response?.answers?.__mcp_approval?.answers?.[0] === 'Decline') {
            toolApprovals.set(toolCallId, 'declined')
          } else {
            toolApprovals.delete(toolCallId)
          }
        }
      }

      const isUnansweredRequest = block.status !== 'error' && !isSettledRequestUserInputBlock(block)
      const shouldHidePendingRequest =
        isUnansweredRequest &&
        (hideRequestUserInputBlocks || isHiddenRequestUserInputBlock(block, hiddenIds))
      if (shouldHidePendingRequest) return

      flushRegularBlocks()
      items.push({
        type: 'request_user_input',
        id: block.id,
        block,
      })
    })

    flushRegularBlocks()
    return { displayItems: items, toolApprovals }
  }, [blocks, hiddenRequestUserInputIds, hideRequestUserInputBlocks, hideSubagents])
  const rows = useMemo(
    () =>
      displayItems.filter(
        (item): item is ProcessingDisplayRow =>
          item.type !== 'request_user_input' && item.type !== 'subagent_group'
      ),
    [displayItems]
  )
  const effectiveDetailStateScopeKey = detailStateScopeKey ?? stateKey
  const previewDetailStateKeys = useMemo(
    () =>
      effectiveDetailStateScopeKey
        ? rows.map(row => getProcessingDetailStateKey(effectiveDetailStateScopeKey, row.id))
        : [],
    [effectiveDetailStateScopeKey, rows]
  )
  const hasExpandedPreviewDetail =
    useAnyPersistentProcessingExpansion(previewDetailStateKeys) || hasLocallyExpandedPreviewDetail
  const sourceFileEditDurations = useMemo(
    () => fileEditDurationsBySourceBlock ?? getFileEditDurationsBySourceBlock(blocks),
    [blocks, fileEditDurationsBySourceBlock]
  )
  const fileEditDurations = useMemo(
    () => getFileEditDurationsForRows(sourceFileEditDurations, rows),
    [rows, sourceFileEditDurations]
  )
  const hasLockedOpenItems = useMemo(
    () =>
      displayItems.some(
        item => item.type === 'request_user_input' || item.type === 'subagent_group'
      ) ||
      blocks.some(
        block =>
          (block.type === 'plan' && block.content.trim()) ||
          (isContextCompactionToolBlock(block) &&
            block.status !== 'done' &&
            block.status !== 'error')
      ),
    [blocks, displayItems]
  )
  const isLockedOpen = forceExpanded || !showSummary || hasLockedOpenItems
  const { hasToolActivity, hasRunningToolActivity, activityStats, toolTitle } = useMemo(() => {
    const hasToolActivity = rows.some(
      row =>
        row.type === 'activity_group' ||
        row.block.type === 'tool' ||
        row.block.type === 'file_changes'
    )
    const hasRunningToolActivity = rows.some(row =>
      row.type === 'activity_group'
        ? row.blocks.some(block => block.status !== 'done' && block.status !== 'error')
        : (row.block.type === 'tool' || row.block.type === 'file_changes') &&
          row.block.status !== 'done' &&
          row.block.status !== 'error'
    )
    const activityStats = countProcessingActivityKinds(rows)
    const toolCallCount = countProcessingToolCalls(activityStats)
    let toolTitle = t('thinking.completed')
    if (hasToolActivity) {
      const hasOnlyEditActivity =
        activityStats.edit > 0 &&
        activityStats.command === 0 &&
        activityStats.file === 0 &&
        activityStats.search === 0 &&
        activityStats.other === 0
      const toolSummary = t('tool_activity.summary', {
        count: toolCallCount,
      })
      toolTitle = hasOnlyEditActivity
        ? t('tool_activity.edit_summary', { count: activityStats.edit })
        : activityStats.edit > 0
          ? t('tool_activity.mixed_summary', {
              count: activityStats.edit,
              toolSummary,
            })
          : toolSummary
    }
    return {
      hasToolActivity,
      hasRunningToolActivity,
      activityStats,
      toolTitle,
    }
  }, [rows, t])
  const hasClosedToolSegment = processingPhase !== 'live'
  const usesUnifiedToolList = showSummary && !isLockedOpen
  const expanded = isLockedOpen || (userExpanded && !usesUnifiedToolList)
  const canToggleSummary =
    showSummary && !isLockedOpen && !hasRunningToolActivity && rows.length > 0
  const hasLivePreview =
    isRunning &&
    (!hasClosedToolSegment || hasRunningToolActivity || showInterToolThinking) &&
    !expanded &&
    rows.length > 0
  const previewRows = useMemo(
    () =>
      !expanded &&
      (hasRunningToolActivity ||
        (hasLivePreview && !livePreviewCollapsed) ||
        hasExpandedPreviewDetail ||
        (usesUnifiedToolList && userExpanded))
        ? rows
        : [],
    [
      expanded,
      hasExpandedPreviewDetail,
      hasLivePreview,
      hasRunningToolActivity,
      livePreviewCollapsed,
      rows,
      userExpanded,
      usesUnifiedToolList,
    ]
  )
  const summaryExpanded = expanded || previewRows.length > 0
  const toggleSummary = useCallback(() => {
    if (hasLivePreview) {
      if (!livePreviewCollapsed) {
        setHasLocallyExpandedPreviewDetail(false)
        collapsePersistentProcessingExpansions(previewDetailStateKeys)
      }
      setLivePreviewCollapsed(value => !value)
      return
    }
    if (summaryExpanded) {
      setHasLocallyExpandedPreviewDetail(false)
      collapsePersistentProcessingExpansions(previewDetailStateKeys)
      setUserExpanded(false)
      return
    }
    setUserExpanded(true)
  }, [
    hasLivePreview,
    livePreviewCollapsed,
    previewDetailStateKeys,
    setUserExpanded,
    summaryExpanded,
  ])
  const summaryTitle =
    retryBlock?.type === 'tool'
      ? runtimeRetryStatus(retryBlock, t)
      : toolApprovals.size > 0
        ? t('tool_activity.approval_summary')
        : toolTitle
  const processingContent = useMemo(
    () =>
      expanded ? (
        <div className="flex min-w-0 flex-col gap-3 pt-0.5">
          {displayItems.map(item => {
            if (item.type === 'request_user_input') {
              return isSettledRequestUserInputBlock(item.block) ? (
                <RequestUserInputSummary key={item.id} payload={item.block.renderPayload} />
              ) : (
                <Fragment key={item.id}>
                  {renderUserInput({
                    payload: item.block.renderPayload,
                    disabled: item.block.status === 'error',
                    onSubmit: onRequestUserInputSubmit,
                    onIgnore: onRequestUserInputIgnore
                      ? () => onRequestUserInputIgnore(item.block.renderPayload)
                      : undefined,
                  })}
                </Fragment>
              )
            }

            return item.type === 'subagent_group' ? (
              <SubagentActivityGroup
                key={item.id}
                blocks={item.blocks}
                onOpenSubagent={onOpenSubagent}
              />
            ) : item.type === 'activity_group' ? (
              <ToolActivityGroup
                key={item.id}
                row={item}
                onOpenWorkspaceFile={onOpenWorkspaceFile}
              />
            ) : item.block.type === 'subagent' ? (
              <SubagentActivityGroup
                key={item.id}
                blocks={[item.block]}
                onOpenSubagent={onOpenSubagent}
              />
            ) : isContextCompactionToolBlock(item.block) ? (
              <ContextCompactionIndicator key={item.id} block={item.block} />
            ) : (
              <ToolBlockItem
                key={item.id}
                block={item.block}
                approvalState={toolApprovals.get(item.block.id)}
                stateKey={
                  effectiveDetailStateScopeKey
                    ? getProcessingDetailStateKey(effectiveDetailStateScopeKey, item.id)
                    : undefined
                }
                onOpenWorkspaceFile={onOpenWorkspaceFile}
                onOpenAssistantPlan={onOpenAssistantPlan}
                showThinkingContent={showThinkingBlocks}
                fileEditDurations={fileEditDurations}
              />
            )
          })}
        </div>
      ) : null,
    [
      displayItems,
      toolApprovals,
      expanded,
      onOpenWorkspaceFile,
      onOpenAssistantPlan,
      showThinkingBlocks,
      fileEditDurations,
      onRequestUserInputIgnore,
      onRequestUserInputSubmit,
      renderUserInput,
      effectiveDetailStateScopeKey,
      onOpenSubagent,
    ]
  )

  if (blocks.length === 0 && !isStreaming) return null
  if (hideSubagents && !showSummary && !displayItems.length) return null

  const processingBody = (
    <>
      {showSummary ? (
        <ProcessingSummaryHeader
          canToggle={canToggleSummary}
          timing={hasToolActivity ? undefined : { blocks, startedAt: turnStartedAt, isRunning }}
          expanded={summaryExpanded}
          isRunning={isRunning && !hasClosedToolSegment && !retryWaiting}
          rows={rows}
          stats={activityStats}
          onToggle={toggleSummary}
          title={summaryTitle}
          announceTitle={retryWaiting}
          labels={activityLabels}
        />
      ) : null}
      <CollapsibleProcessingContent expanded={expanded}>
        {processingContent}
      </CollapsibleProcessingContent>
      {previewRows.length > 0 ? (
        <LiveProcessingPreview
          rows={previewRows}
          toolApprovals={toolApprovals}
          showThinking={
            isStreaming &&
            !retryWaiting &&
            hasToolActivity &&
            !hasRunningToolActivity &&
            (processingPhase === 'live' || showInterToolThinking)
          }
          thinkingContent={thinkingContent}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
          fileEditDurations={fileEditDurations}
          detailStateScopeKey={effectiveDetailStateScopeKey}
          onExpandedDetailChange={setHasLocallyExpandedPreviewDetail}
          onOpenSubagent={onOpenSubagent}
        />
      ) : null}
    </>
  )
  return <div className="mb-3 min-w-0 w-full">{processingBody}</div>
})
