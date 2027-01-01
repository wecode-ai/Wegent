import { ChevronDown } from 'lucide-react'
import { connectorAuthText } from '../connectorAuth'
import {
  CollapsibleRoot,
  CollapsibleTrigger,
  CollapsiblePanel,
} from '../../controls/Collapsible'
import { isRuntimeRateLimitWaitBlock } from '@wegent/chat-core/runtime-conversation-turns'
import type { ReactNode, RefCallback } from 'react'
import { ActivityShimmerText } from '../../issue-card/ActivityShimmerText'
import { AssistantMarkdown } from '../../markdown/AssistantMarkdown'
import { Button as ControlButton } from '../../markdown/Button'
import type { MarkdownFileOpenOptions as WorkspaceFileOpenOptions } from '../../markdown/MarkdownServices'
import {
  AssistantPlanCard,
  type AssistantPlanOpenRequest,
} from '../AssistantPlanCard'
import { AutomaticRetryStatus } from '../AutomaticRetryStatus'
import { useConversationTranslation } from '../ConversationTranslation'
import { useToolInteractionServices } from '../ToolInteractionServices'
import { usePersistentProcessingExpansion } from './processingExpansionState'
import {
  getWorkspaceFilePath,
  hasBlockDetail,
  renderBlockDetail,
} from './ToolBlockDetails'
import { getBlockLabel } from './toolBlockLabels'
import {
  ProcessFileChangesBlockItem,
  ToolDurationText,
  type FileEditDurationsByBlock,
} from './ToolFileChanges'
import type { ProcessingBlock, SubagentBlock } from './types'
import { runtimeRetryStatus, runtimeRetryProgress } from './runtimeRetryStatus'

function reviewReason(output: unknown): string | undefined {
  try {
    const value = typeof output === 'string' ? JSON.parse(output) : output
    return typeof value?.rationale === 'string' ? value.rationale : undefined
  } catch {
    return undefined
  }
}

export type ToolApprovalDisplayState = 'pending' | 'declined' | 'expired' | 'cancelled'

interface ToolBlockItemProps {
  block: Exclude<ProcessingBlock, SubagentBlock>
  approvalState?: ToolApprovalDisplayState
  compact?: boolean
  durationStartedAt?: number
  durationEndAt?: number
  fileEditDurations?: FileEditDurationsByBlock
  forceExpanded?: boolean
  showThinkingContent?: boolean
  stateKey?: string
  onOpenWorkspaceFile?: (
    path: string,
    options?: WorkspaceFileOpenOptions,
  ) => void
  onOpenAssistantPlan?: (request: AssistantPlanOpenRequest) => void
  expandedDetailRef?: RefCallback<HTMLDivElement>
}

// Compact rows use min-h-8 on desktop. Mobile touch targets, focus rings and
// expanded content must retain natural layout and painting.
const collapsedPreviewClass =
  'md:[content-visibility:auto] md:[contain-intrinsic-block-size:auto_2rem] md:focus-within:[content-visibility:visible]'

export function ToolBlockItem({
  block,
  approvalState,
  compact = false,
  durationStartedAt,
  durationEndAt,
  fileEditDurations,
  forceExpanded = false,
  showThinkingContent = false,
  stateKey,
  onOpenWorkspaceFile,
  onOpenAssistantPlan,
  expandedDetailRef,
}: ToolBlockItemProps) {
  const { t, translate } = useConversationTranslation()
  const [userExpanded, setUserExpanded] = usePersistentProcessingExpansion(
    stateKey ??
      (block.type === 'tool' && block.toolName === 'auto_approval_review'
        ? `approval-review:${block.id}`
        : undefined),
  )
  const isRunning = !approvalState && block.status !== 'done' && block.status !== 'error'
  const hasDetail = block.type === 'tool' && hasBlockDetail(block)
  const expanded = hasDetail && (forceExpanded || userExpanded)

  if (block.type === 'text' || block.type === 'thinking') {
    if (block.type === 'thinking' && !showThinkingContent) return null
    return (
      <ProcessTextBlockItem
        block={block}
        isRunning={isRunning}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />
    )
  }
  if (block.type === 'plan') {
    return (
      <PlanBlockItem block={block} onOpenAssistantPlan={onOpenAssistantPlan} />
    )
  }
  if (block.type === 'file_changes') {
    return (
      <ProcessFileChangesBlockItem
        block={block}
        fileEditDurations={fileEditDurations}
        expandedDetailRef={expandedDetailRef}
        stateKey={stateKey}
      />
    )
  }

  if (block.toolName === 'auto_approval_review') {
    const label = t(
      block.status === 'done'
        ? 'tool_activity.review_approved'
        : block.status === 'error'
          ? 'tool_activity.review_blocked'
          : 'tool_activity.review_running',
    )
    return (
      <CollapsibleRoot
        className="min-w-0 py-1 text-sm text-text-muted"
        data-testid="auto-approval-review"
        data-processing-block-id={block.id}
        open={forceExpanded || userExpanded}
        onOpenChange={(nextOpen) => {
          if (nextOpen !== userExpanded) setUserExpanded(nextOpen)
        }}
      >
        <CollapsibleTrigger
          className="cursor-pointer rounded keyboard:focus-visible:outline keyboard:focus-visible:outline-2"
          data-testid="auto-approval-review-details"
          aria-expanded={forceExpanded || userExpanded}
        >
          {label}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div
            ref={expanded ? expandedDetailRef : undefined}
            className="mt-2 space-y-2 whitespace-pre-wrap break-words"
            data-testid="auto-approval-review-evidence"
          >
            {reviewReason(block.toolOutput) && (
              <p>{reviewReason(block.toolOutput)}</p>
            )}
          </div>
        </CollapsiblePanel>
      </CollapsibleRoot>
    )
  }

  if (block.toolName === 'runtime_reconnecting') {
    if (!isRunning) return null
    const status = runtimeRetryStatus(block, t)
    if (block.toolInput?.retry_reason === 'overload') {
      return (
        <AutomaticRetryStatus
          reason="overload"
          retryAt={Number(block.toolInput.retry_at) || null}
          progress={runtimeRetryProgress(block)}
          translate={translate}
        />
      )
    }
    if (isRuntimeRateLimitWaitBlock(block)) {
      return (
        <div
          className="min-w-0 truncate py-1 text-sm text-text-muted"
          data-testid="runtime-rate-limit-wait-status"
          role="status"
        >
          {status}
        </div>
      )
    }
    const isChatGPTModel = block.toolInput?.model_kind === 'codex-official'
    if (isChatGPTModel && block.toolInput?.retry_reason === 'connection') {
      return (
        <div
          className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 py-1 text-sm text-text-muted"
          data-testid="runtime-reconnecting-chatgpt-status"
          role="status"
        >
          <span>{status}</span>
          <ProxySettingsButton />
        </div>
      )
    }
    return (
      <div
        className="min-w-0 truncate py-1 text-sm text-text-muted"
        data-testid="runtime-reconnecting-status"
        role="status"
      >
        <ActivityShimmerText variant="tool">{status}</ActivityShimmerText>
      </div>
    )
  }

  const { icon, label: toolLabel } = getBlockLabel(block, translate)
  const label = approvalState ? t(`tool_activity.approval_${approvalState}`) : toolLabel
  const workspaceFilePath = getWorkspaceFilePath(block)
  const labelContent = (
    <>
      {icon}
      {isRunning ? (
        <ActivityShimmerText variant="tool" className="min-w-0 truncate">
          {label}
        </ActivityShimmerText>
      ) : (
        <span className="min-w-0 truncate">{label}</span>
      )}
      {isRunning && (
        <span className="animate-pulse text-xs will-change-opacity">...</span>
      )}
    </>
  )

  return (
    <div
      className={`min-w-0 overflow-x-clip text-sm ${compact && !expanded && !isRunning ? collapsedPreviewClass : ''}`}
      data-processing-block-id={block.id}
    >
      <div
        className={`flex w-full max-w-full items-center gap-1.5 text-text-muted ${compact ? 'min-h-8' : ''}`}
      >
        {workspaceFilePath && onOpenWorkspaceFile ? (
          <WorkspaceFileButton path={workspaceFilePath} onOpen={onOpenWorkspaceFile}>
            {labelContent}
          </WorkspaceFileButton>
        ) : hasDetail ? (
          <ControlButton
            variant="unstyled"
            type="button"
            data-tool-detail-toggle
            aria-expanded={expanded}
            onClick={() => setUserExpanded((value) => !value)}
            className="flex min-w-0 items-center gap-1.5 hover:text-text-primary"
          >
            {labelContent}
          </ControlButton>
        ) : (
          <span className="flex min-w-0 items-center gap-1.5">
            {labelContent}
          </span>
        )}
        {hasDetail ? (
          <ControlButton
            variant="unstyled"
            type="button"
            data-tool-detail-toggle
            onClick={() => setUserExpanded((value) => !value)}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-muted hover:text-text-primary"
            aria-label={expanded ? '收起工具详情' : '展开工具详情'}
            aria-expanded={expanded}
          >
            <ChevronDown className={`h-3 w-3 transition-transform ${expanded ? '' : '-rotate-90'}`} />
          </ControlButton>
        ) : null}
        <span
          className="ml-auto shrink-0 pl-2 font-mono text-xs text-text-muted"
          data-testid="tool-block-duration"
        >
          <ToolDurationText
            startedAt={durationStartedAt ?? block.createdAt}
            fallbackEndAt={durationEndAt ?? block.completedAt}
            isRunning={isRunning}
          />
        </span>
      </div>
      {expanded ? (
        <div ref={expandedDetailRef} className="mt-2 min-w-0 overflow-x-clip">
          {renderBlockDetail(block)}
        </div>
      ) : null}
    </div>
  )
}

// Only actions that call host services need to subscribe to changes in the conversation.
function ProxySettingsButton() {
  const { t } = useConversationTranslation()
  const { openProxySettings } = useToolInteractionServices()
  return (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid="runtime-reconnecting-open-proxy-settings"
      onClick={openProxySettings}
      disabled={!openProxySettings}
      className="font-medium text-blue-600 hover:underline dark:text-blue-300"
    >
      {t('tool_activity.open_proxy_settings')}
    </ControlButton>
  )
}

function WorkspaceFileButton({
  path,
  onOpen,
  children,
}: {
  path: string
  onOpen: (path: string) => void
  children: ReactNode
}) {
  const { onOutputAction } = useToolInteractionServices()
  return (
    <ControlButton
      variant="unstyled"
      type="button"
      onClick={() => {
        onOpen(path)
        onOutputAction?.('open_file')
      }}
      className="flex min-w-0 items-center gap-1.5 hover:text-text-primary"
    >
      {children}
    </ControlButton>
  )
}

function PlanBlockItem({
  block,
  onOpenAssistantPlan,
}: {
  block: Extract<ProcessingBlock, { type: 'plan' }>
  onOpenAssistantPlan?: (request: AssistantPlanOpenRequest) => void
}) {
  if (!block.content.trim()) return null

  const isStreaming = block.status !== 'done' && block.status !== 'error'
  const openPlan = onOpenAssistantPlan
    ? () => {
        onOpenAssistantPlan({
          blockId: block.id,
          subtaskId: String(block.subtaskId),
          content: block.content,
        })
      }
    : undefined

  return (
    <div data-processing-block-id={block.id}>
      <AssistantPlanCard
        content={block.content}
        isStreaming={isStreaming}
        onOpenPlan={openPlan}
      />
    </div>
  )
}

function ProcessTextBlockItem({
  block,
  isRunning,
  onOpenWorkspaceFile,
}: {
  block: Extract<ProcessingBlock, { type: 'text' | 'thinking' }>
  isRunning: boolean
  onOpenWorkspaceFile?: (
    path: string,
    options?: WorkspaceFileOpenOptions,
  ) => void
}) {
  const { t } = useConversationTranslation()

  const auth = block.type === 'text' ? connectorAuthText(block, block.content) : null
  const content = auth?.content ?? block.content
  if (!content) return null

  return (
    <div
      className={`min-w-0 overflow-x-hidden text-chat ${block.type === 'thinking' ? 'text-text-secondary' : 'text-text-primary'}`}
      data-processing-block-id={block.id}
      data-search-region-id={block.id}
      data-message-selectable-text
      role={isRunning ? 'status' : undefined}
      aria-live={isRunning ? 'polite' : undefined}
      aria-label={isRunning ? t('process_text.running') : undefined}
      data-testid={
        block.type === 'thinking'
          ? 'process-thinking-block'
          : 'process-text-block'
      }
    >
      <div className="min-w-0">
        <AssistantMarkdown
          content={content}
          isStreaming={isRunning}
          variant="process"
          onOpenFile={onOpenWorkspaceFile}
        />
      </div>
    </div>
  )
}
