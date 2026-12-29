// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

export type {
  ChatErrorInfo,
  ContextMetricsSnapshot,
  TaskDetail,
  TaskDetailSubtask,
  TaskHistoryCursor,
  TaskStatus,
} from './api-types'
export { nestMessageBlocks } from './message-blocks'
export { fetchAllPages } from './pagination'
export type { CardBlock, MessageBlock, MessageBlockStatus } from './message-blocks'
export {
  getLatestThinkingContent,
  isGenericTaskStatusError,
  limitWorkbenchProcessingBlock,
  nestWorkbenchProcessingBlocks,
  projectWorkbenchSubagentActivity,
  normalizeWorkbenchBlockStatus,
  reduceWorkbenchMessages,
  settleWorkbenchProcessingBlock,
  resolveStreamingThinkingContent,
} from './workbench-message-reducer'
export type {
  BaseWorkbenchProcessingBlock,
  WorkbenchMessage,
  WorkbenchMessageAction,
  WorkbenchMessageRole,
  WorkbenchMessageStatus,
  WorkbenchFileChangesBlock,
  WorkbenchPlanBlock,
  WorkbenchProcessingBlock,
  WorkbenchSubagentBlock,
  WorkbenchThinkingBlock,
  WorkbenchTextBlock,
  WorkbenchToolBlock,
  WorkbenchToolBlockStatus,
} from './workbench-message-reducer'
export {
  generateMessageId,
  getRuntimePhaseForTaskStatus,
  isActiveExecutionTaskStatus,
  isTerminalTaskStatus,
  isWaitingForUserTaskStatus,
  TaskStateMachine,
} from './task-state'
export type {
  MessageStatus,
  StateListener,
  StreamingRecoveryPayload,
  SyncOptions,
  TaskRecoveryReason,
  TaskRuntimeDerivedState,
  TaskRuntimePhase,
  TaskRuntimeState,
  TaskRuntimeVerifyResult,
  TaskStateMachineDeps,
  TaskStateSnapshot,
  TaskStatus as TaskStateStatus,
  UnifiedMessage,
} from './task-state'
export { createAuthenticatedSocketClient, createSocketClient } from './socket'
export type {
  AuthenticatedSocketClient,
  AuthenticatedSocketClientOptions,
  SocketAccount,
  SocketClientSocket,
  SocketClientState,
  SocketClientStateListener,
  SocketReconnectCallback,
} from './socket'

export * from './project-chat'

export * from './runtime-ipc'
export * from './runtime-transcript-transport'

export * from './runtime-conversation-client'

export {
  getAssistantContentPresentation,
  isCancelledAssistantMessage,
  projectRuntimeAssistantDisplay,
  shouldHideFailedAssistantContent,
  type AssistantProseRegion,
} from './runtime-turn-projection'
