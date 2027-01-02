import type { ReactNode } from 'react'
import type { RefObject } from 'react'

import type {
  RequestUserInputResponse,
  RuntimeTurnNavigationItem,
  TurnFileChangesSummary,
} from '@wegent/chat-core/runtime'
import type {
  RuntimeConversationTurn,
  WorkbenchMessage,
} from '@wegent/chat-core/runtime-conversation'
import type { MarkdownFileOpenOptions as WorkspaceFileOpenOptions } from '../markdown/MarkdownServices'
import { type MessageListProps } from './MessageList'
import type { ConversationSearchTarget } from './useConversationSearchTarget'
import type { ConversationMessageTarget } from './turnNavigationTypes'
import type { ConversationViewportAnchor } from './conversationViewportCache'

import type { RequestUserInputPayload } from './RequestUserInputCard'
import type { AssistantPlanOpenRequest } from './AssistantPlanCard'

export const BOTTOM_THRESHOLD = 48
export const SCROLLED_TO_BOTTOM_THRESHOLD = 8
export const SCROLL_ANCHOR_SELECTOR = '[data-scroll-anchor]'
export type ConversationLayoutChangeReason = 'resize' | { materializedChunk: HTMLElement }
export interface RuntimeTranscriptGap {
  start: number
  end: number
}

export interface RuntimeTranscriptRange {
  start: number
  end: number
}

export interface UserViewportAnchor extends ConversationViewportAnchor {
  element: HTMLElement
  scrollTopPx: number
}

export interface ScrollableMessageAreaProps extends Pick<
  MessageListProps,
  | 'userMessageServices'
  | 'showProcessingStatus'
  | 'timelineItem'
  | 'virtualize'
  | 'useContentVisibility'
  | 'onVirtualMeasurement'
  | 'renderVisualization'
> {
  messages: WorkbenchMessage[]
  renderActivityResult?: MessageListProps['renderActivityResult']
  renderGapAfterMessage?: MessageListProps['renderGapAfterMessage']
  turns?: RuntimeConversationTurn[]
  loading?: boolean
  historyError?: ReactNode
  isWaitingForAssistant?: boolean
  waitingIndicatorStyle?: MessageListProps['waitingIndicatorStyle']
  animatedUserMessage?: MessageListProps['animatedUserMessage']
  hasMoreBefore?: boolean
  beforeCursor?: string | null
  loadingMoreBefore?: boolean
  historyLoadingMode?: 'automatic' | 'manual'
  turnNavigation?: RuntimeTurnNavigationItem[]
  onRequestTurnNavigation?: () => void
  loadedTranscriptRanges?: RuntimeTranscriptRange[]
  className?: string
  scrollerClassName?: string
  contentClassName?: string
  messageListClassName?: string
  layoutRevision?: string
  contentFooter?: ReactNode
  contentFooterClassName?: string
  stickyFooter?: ReactNode
  stickyFooterClassName?: string
  scrollButtonClassName?: string
  scrollTestId?: string
  overlayScrollbar?: boolean
  externalScrollRef?: RefObject<HTMLDivElement | null>
  externalScrollInteractionRef?: RefObject<HTMLElement | null>
  turnNavigationPortalTarget?: Element | null
  conversationKey?: string | number | null
  devices?: MessageListProps['devices']
  onContinueInNewConversation?: () => void
  onRetryFailedMessage?: (message: WorkbenchMessage) => void
  onSwitchModelForFailedMessage?: (message: WorkbenchMessage) => void
  onLoadFileChangesDiff?: (
    subtaskId: string,
    fileChanges?: TurnFileChangesSummary
  ) => Promise<string>
  onRevertFileChanges?: (
    subtaskId: string,
    fileChanges?: TurnFileChangesSummary
  ) => Promise<TurnFileChangesSummary>
  onOpenFileChangesReview?: (request: {
    subtaskId: string
    loadDiff: () => Promise<string>
    reviewTitle?: string
    defaultFileTreeVisible?: boolean
    focusFilePath?: string
  }) => void
  fileChangesDiffPreviewDisabledSubtaskId?: string | null
  onOpenWorkspaceFile?: (path: string, options?: WorkspaceFileOpenOptions) => void
  onOpenLocalSkillFile?: (path: string) => void
  onRequestUserInputSubmit?: (response: RequestUserInputResponse) => void
  onRequestUserInputIgnore?: (payload: RequestUserInputPayload) => void
  onOpenAssistantPlan?: (request: AssistantPlanOpenRequest) => void
  onOpenSubagent?: MessageListProps['onOpenSubagent']
  onEditLastUserMessage?: (
    message: WorkbenchMessage,
    content: string
  ) => Promise<boolean | void> | boolean | void
  canEditLastUserMessage?: boolean | ((message: WorkbenchMessage) => boolean)
  onForkMessage?: (message: WorkbenchMessage) => Promise<void> | void
  hideRequestUserInputBlocks?: boolean
  hiddenRequestUserInputIds?: ReadonlySet<string>
  onShareSelectionAsIssue?: MessageListProps['onShareSelectionAsIssue']
  onAddSelectionToConversation?: (text: string) => void
  onAskSelectionInSidebar?: (text: string) => void
  onFillSelectionToAnswer?: (text: string) => void
  autoScrollSuspended?: boolean
  searchTarget?: ConversationSearchTarget | null
  /** An explicit destination takes priority over inferred follow intent during history loading. */
  followSentMessageId?: string
  messageTarget?: ConversationMessageTarget | 'latest'
  searchNavigationPaused?: boolean
  onSearchNavigationFailure?: (target: ConversationSearchTarget) => void
  onLoadMoreBefore?: () => Promise<void> | void
  onLoadTurnNavigationItem?: (item: RuntimeTurnNavigationItem) => Promise<void> | void
  onLoadTranscriptGap?: (gap: RuntimeTranscriptGap) => Promise<void> | void
  initialScrollPosition?: 'restore' | 'latest'
}
