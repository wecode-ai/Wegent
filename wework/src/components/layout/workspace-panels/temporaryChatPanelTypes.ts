import type { ScrollableMessageAreaProps } from '@wegent/collaboration/conversation'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import type { AssistantInteractionRequest } from '@wegent/collaboration'
import type { WorkspaceFileOpenOptions } from '@/types/workspace-files'
import { type PrivateHistorySource } from '@/lib/privateConversationHistory'
import type { ConversationModelControls } from './conversationModelControls'
import { type ReactNode, type RefObject } from 'react'
import { type RequestUserInputPayload } from '@/components/chat/RequestUserInputCard'
import type { ChatInputHandle, ProjectWorkControls } from '@/components/chat/ChatInput'
import type { WorkbenchPaneContextValue } from '@/features/workbench/workbenchContextTypes'
import type { ProjectWithTasks, RuntimeSendRequest, RuntimeTaskAddress } from '@/types/api'
import type { RuntimeTaskComposerCreateOptions } from '@/types/workbench'
import type { AssistantMessageMotion } from './assistantMessageMotion'
import type { ExternalProjectDirectory } from '@/features/todo/standInExternalApproval'
export interface TemporaryChatPanelProps {
  externalProjects?: ExternalProjectDirectory
  currentProject: ProjectWithTasks | null
  projectChatOverride?: WorkbenchPaneContextValue['projectChat']
  source: RuntimeTaskAddress | null
  catalogWorkspace?: Pick<RuntimeTaskAddress, 'deviceId' | 'workspacePath'> | null
  instanceId: string
  /** Keeps unsent files with the text draft of this instance after the panel unmounts. */
  retainDraftAttachments?: boolean
  testId?: string
  initialInput?: string
  draftRequest?: { id: number; text: string }
  onDraftRequestConsumed?(id: number): void
  autoSubmitInitialInput?: boolean
  initialAddress?: RuntimeTaskAddress | null
  controlledAddress?: RuntimeTaskAddress | null
  draft?: {
    value: string
    onChange(value: string): void
    beginSubmission?(value: string): {
      clientMessageId: string
      clearIfUnchanged(): void
      release(): void
    }
  }
  createTask?: (
    message: string,
    options: RuntimeTaskComposerCreateOptions
  ) => Promise<RuntimeTaskAddress | false>
  assistantSend?: (input: {
    message: string
    clientUserMessageId: string
    attachmentIds?: number[]
    interruptWhenBusy?: boolean
    runtimeOptions?: AssistantInteractionRequest['runtimeOptions']
  }) => Promise<{ sent: boolean; queued?: boolean; error?: string | null }>
  onAddressChange?: (address: RuntimeTaskAddress | null) => void
  runtimeContext?: Pick<
    RuntimeSendRequest,
    'cloudProjectId' | 'origin' | 'additionalContext' | 'conversationContext' | 'assistantPrompt'
  >
  sendEphemeral?: boolean
  emptyStateText?: string
  placeholder?: string
  showExecutionTools?: boolean
  showModelSelector?: boolean
  hideProcessing?: boolean
  isAssistantView?: boolean
  isDefaultAssistant?: boolean
  initialAssistantMessageMotion?: AssistantMessageMotion
  markReadWhenActive?: boolean
  nativeConversation?: boolean
  allowExecutionToolSwitch?: boolean
  allowConversationToolSelection?: boolean
  allowMessagesDuringApproval?: boolean
  modelControls?: ConversationModelControls
  allowInitialGoal?: boolean
  expanded?: boolean
  wideComposer?: boolean
  showWorkbenchBackground?: boolean
  collapseComposerWhenIdle?: boolean
  readOnly?: boolean
  /** Keep approvals and user-input cards interactive even when readOnly hides the composer. */
  allowRequestUserInput?: boolean
  active?: boolean
  searchActive?: boolean
  requireFindFocus?: boolean
  projectWork?: ProjectWorkControls
  showProjectWorkBar?: boolean
  projectWorkBarMiddleContext?: ReactNode
  projectWorkBarTrailingContext?: ReactNode
  composerHeader?: ReactNode
  assistantEditorRef?: RefObject<ChatInputHandle | null>
  renderComposerToolbarLeading?(starterVisible: boolean): ReactNode
  renderStarter?(composerTarget: HTMLElement | null, visible: boolean): ReactNode
  starterOpen?: boolean
  onValidSubmit?(): void
  timelineItem?: ScrollableMessageAreaProps['timelineItem']
  contentFooter?: ReactNode
  renderActivityResult?: ScrollableMessageAreaProps['renderActivityResult']
  renderMessageGaps?: (messages: WorkbenchMessage[]) => ReadonlyMap<string, ReactNode>
  onRestoreConversation?: () => void
  onFillSelectionToAnswer?: (text: string) => void
  initialScrollPosition?: 'restore' | 'latest'
  onOpenWorkspaceFile?: (path: string, options?: WorkspaceFileOpenOptions) => void
  onOpenRuntimeTask?: (address: RuntimeTaskAddress) => Promise<void> | void
  coordinateUserInput?: boolean
  focusedRequest?: RequestUserInputPayload | null
  sourceMessageIds?: string[]
  historySource?: PrivateHistorySource
  historySourceUnavailableText?: string
  onHistorySourceAvailabilityChange?(available: boolean): void
  focusRequestKey?: string
}
