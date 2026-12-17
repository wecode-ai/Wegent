import {
  createScopedDraftStore,
  type ScopedDraftStore,
} from '@/features/workbench/scopedDraftStore'
import enCommon from '@/i18n/locales/en/common.json'
import zhCommon from '@/i18n/locales/zh-CN/common.json'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { StrictMode, useState, type ComponentProps } from 'react'
import { useStandInConversationModel } from '@/features/todo/useStandInConversationModel'
import { StandInConversation } from '@/features/todo/StandInConversation'
import type { StandInExecutorApi } from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { WorkspaceStandInSettings } from '@wegent/collaboration'
import { I18nextProvider } from 'react-i18next'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { DesktopConversationTranslation } from '@/components/chat/DesktopConversationTranslation'
import type { RuntimePaneMessageAction } from '@/features/workbench/runtimePaneMessages'
import { ToolBlocksDisplay } from '@/components/chat/blocks/ToolBlocksDisplay'
import { createConversationMentionReference } from '@/lib/conversation-mentions'
import { setComposerValue } from '@/test/composer'
import { createAssistantExecutionMentionReader } from '@/components/chat/composer/assistantExecutionMentions'
import {
  useComposerCatalogBinding,
  type ComposerCatalogBinding,
} from '@/components/chat/composer/ComposerCatalogContext'
import { RUNTIME_RETRY_CONTINUATION_PROMPT } from '@/components/layout/runtimeRetry'
import { runtimeTaskBindingAddress } from '@/features/todo/runtimeTaskBindingAddress'
import { RuntimeTaskMachine } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import { modelSelectionFromRuntimeHandle } from '@/features/workbench/runtimeContextUsage'
import type {
  Attachment,
  DeviceInfo,
  LocalDeviceApp,
  ModelOptions,
  ModelSelectionConfig,
  RuntimeContextUsage,
  RuntimeTaskAddress,
  UnifiedModel,
} from '@/types/api'
import type { RuntimeConversationTurn, WorkbenchMessage } from '@/types/workbench'
import { WorkbenchContext, type WorkbenchContextValue } from '@/features/workbench/useWorkbench'
import { RuntimeTaskRemindersContext } from '@/features/workbench/workbenchContexts'
import { EMPTY_RUNTIME_TASK_REMINDERS } from '@/features/workbench/runtimeTaskReminders'
import {
  projectRuntimeConversationTurns,
  reduceRuntimeConversationTurns,
} from '@wegent/chat-core/runtime-conversation-turns'
import { getPlatform } from '@/lib/platform'
import { TemporaryChatPanel } from './TemporaryChatPanel'
import { conversationOutcomePresentation } from './conversationOutcomePresentation'
import { registerProjectSpaceChatDraftTests } from './projectSpaceChatDraftTests'
import type { ConversationModelControls } from './conversationModelControls'
import * as runtimeModelSelection from '@/features/workbench/runtimeModelSelection'
import {
  clearWorkbenchWorkspaceLaunch,
  consumeWorkbenchWorkspaceLaunch,
} from '@/features/workbench/workspaceLaunchRequest'
import type { WorkspaceFileOpenOptions } from '@/types/workspace-files'
import { useExperienceDraftInput } from '../../../../dsh/ui-collaboration-exp/src/useExperienceDraftInput'
import { ConversationFindBar } from '@/components/chat/ConversationFindBar'
import type { ConversationFindController } from '@/components/chat/useConversationFind'

const attachment: Attachment = {
  id: -1,
  filename: 'sidebar-image.png',
  file_extension: '.png',
  mime_type: 'image/png',
  size_bytes: 128,
  local_path: '/tmp/sidebar-image.png',
  local_preview_url: 'blob:sidebar-image',
}

const address: RuntimeTaskAddress = {
  deviceId: 'device-1',
  taskId: 'task-1',
  workspacePath: '/tmp/workspace',
}

function TransactionalDraftPanel({
  scope,
  submittedValue,
}: {
  scope: string
  submittedValue?: string
}) {
  const draft = useExperienceDraftInput({
    accountKey: scope,
    scopeKey: 'private-native-draft',
  })
  return (
    <>
      <button data-testid="write-new-draft" onClick={() => draft.setValue('newer draft')}>
        Edit a new private message
      </button>
      <button data-testid="restore-original-draft" onClick={() => draft.setValue('发送附件')}>
        Edit back to original
      </button>
      {submittedValue && (
        <button
          data-testid="restore-submitted-draft"
          onClick={() => draft.setValue(submittedValue)}
        >
          Edit back to submitted text
        </button>
      )}
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId={scope}
        sendEphemeral={false}
        nativeConversation
        draft={{
          value: draft.value,
          onChange: draft.setValue,
          beginSubmission: draft.beginSubmission,
        }}
      />
    </>
  )
}

const mocks = vi.hoisted(() => ({
  markRead: vi.fn(),
  windowFocused: true,
  focusListener: undefined as undefined | ((focused: boolean) => void),
  renderToolBlocks: false,
  inputHost: undefined as
    | undefined
    | {
        getError: () => undefined
        isDisabled: () => boolean
        isSubmitting: () => boolean
        getDraft: () => Record<string, string>
        setDraft: ReturnType<typeof vi.fn>
        submit: ReturnType<typeof vi.fn>
      },
  catalogBindings: new Map<string, ComposerCatalogBinding>(),
  devices: [] as DeviceInfo[],
  readCatalog: vi.fn(),
  readTask: vi.fn(),
  mainListApps: vi.fn(),
  usageHandlers: [] as Array<{
    onRuntimeWorkChanged?: (event: { taskId: string; transcriptChanged?: boolean }) => void
    onContextUsageUpdated?: (usage: RuntimeContextUsage) => void
  }>,
  resetAttachments: vi.fn(),
  busy: false,
  realComposer: false,
  useActualModelExecutionFields: false,
  runtimeModels: [] as UnifiedModel[],
  continueInNewConversation: vi.fn(),
  setGlobalModel: vi.fn(),
  createTemporaryRuntimeTask: vi.fn(),
  globalModelReady: true,
  busySendError: false,
  lifecycleOwnerEpoch: 0,
  interruptAndSendRuntimePaneMessage: vi.fn(async () => true),
  sendRuntimePaneMessage: vi.fn(async () => true),
  sendRuntimePaneGuidance: vi.fn(),
  createTask: vi.fn(),
  loadRuntimeTranscriptForPane: vi.fn(),
  loadTurnFileChangesDiff: vi.fn(),
  revertTurnFileChanges: vi.fn(),
  cancelRuntimePaneTask: vi.fn(async () => true),
  syncTranscript: vi.fn(),
  conversationMessages: [] as WorkbenchMessage[],
  loadedTranscriptRanges: [] as { start: number; end: number }[],
  conversationTurns: [] as RuntimeConversationTurn[],
  conversationListeners: [] as Array<
    (action?: RuntimePaneMessageAction, coalesced?: boolean) => void
  >,
  lifecycleSnapshot: null as {
    task?: {
      taskId?: string
      threadId?: string
      snapshotRevision?: string
      updatedAt?: string | number | null
      modelSelection?: ModelSelectionConfig
      runtimeHandle?: Record<string, unknown>
    }
    unread?: boolean
    turn?: { id: string | null }
    derived: {
      isRunning: boolean
      isTurnActive: boolean
    }
  } | null,
  activeModelSelection: null as ModelSelectionConfig | null,
  taskSelectionResolved: null as boolean | null,
  isBootstrapping: false,
  runtimeWork: null as {
    projects: unknown[]
    chats: unknown[]
    totalTasks: number
  } | null,
  draftStore: null as unknown as ScopedDraftStore,
  setInputForScope: vi.fn(),
}))

vi.mock('@/desktop/windowFocus', () => ({
  isMainWindowFocused: () => mocks.windowFocused,
  subscribeMainWindowFocus: (listener: (focused: boolean) => void) => {
    mocks.focusListener = listener
    return () => {
      mocks.focusListener = undefined
    }
  },
}))

function CatalogBindingProbe({ scope }: { scope?: string }) {
  const catalog = useComposerCatalogBinding()
  if (scope) mocks.catalogBindings.set(scope, catalog)
  return null
}

vi.mock('@/features/notifications/useRuntimeInteractionInputHost', () => ({
  useRuntimeInteractionInputHost: () => mocks.inputHost,
}))

vi.mock('@/components/chat/ScrollableMessageArea', () => ({
  ScrollableMessageArea: ({
    messages,
    findController,
    onRetryFailedMessage,
    onSwitchModelForFailedMessage,
    onOpenWorkspaceFile,
    onOpenFileChangesReview,
    onOpenAssistantPlan,
    onRequestUserInputSubmit,
    onRequestUserInputIgnore,
    hasMoreBefore,
    loadedTranscriptRanges,
    loadingMoreBefore,
    onLoadMoreBefore,
    transcriptError,
    onRetryTranscript,
    messageTarget,
    hideRequestUserInputBlocks,
    isWaitingForAssistant,
    contentFooter,
  }: {
    messages: Array<{
      id: string
      attachments?: Attachment[]
      role?: string
      content?: string
      status?: string
      blocks?: WorkbenchMessage['blocks']
    }>
    onRetryFailedMessage?: (message: unknown) => void
    onSwitchModelForFailedMessage?: (message: unknown) => void
    onOpenWorkspaceFile?: (path: string, options?: WorkspaceFileOpenOptions) => void
    onOpenFileChangesReview?: () => void
    onOpenAssistantPlan?: () => void
    onRequestUserInputSubmit?: (response: {
      requestId: string
      answers: Record<string, { answers: string[] }>
    }) => void
    onRequestUserInputIgnore?: (payload: { kind: string; request_id: string }) => void
    hasMoreBefore?: boolean
    loadedTranscriptRanges?: { start: number; end: number }[]
    loadingMoreBefore?: boolean
    onLoadMoreBefore?: () => void
    transcriptError?: string | null
    onRetryTranscript?: () => void
    messageTarget?: { messageId: string; requestKey: string }
    hideRequestUserInputBlocks?: boolean
    isWaitingForAssistant?: boolean
    contentFooter?: React.ReactNode
    findController?: ConversationFindController
  }) => (
    <div
      data-testid="mock-message-list"
      data-loaded-transcript-ranges={JSON.stringify(loadedTranscriptRanges)}
      data-target-message={messageTarget?.messageId}
      data-waiting-for-assistant={isWaitingForAssistant}
    >
      {messages.map(message => (
        <span key={message.id}>{message.content}</span>
      ))}
      {findController ? <ConversationFindBar find={findController} /> : null}
      {contentFooter}
      {mocks.renderToolBlocks &&
        messages.map(message => (
          <ToolBlocksDisplay
            key={message.id}
            blocks={message.blocks ?? []}
            isStreaming
            hideRequestUserInputBlocks={hideRequestUserInputBlocks}
          />
        ))}
      {hasMoreBefore && (
        <button
          data-testid="mock-load-older"
          disabled={loadingMoreBefore}
          onClick={onLoadMoreBefore}
        >
          Older messages
        </button>
      )}
      {transcriptError && (
        <button data-testid="mock-retry-history" onClick={onRetryTranscript}>
          {transcriptError}
        </button>
      )}
      {messages.flatMap(message =>
        (message.attachments ?? []).map(messageAttachment => (
          <span key={messageAttachment.id} data-testid="sent-message-attachment">
            {messageAttachment.filename}:{messageAttachment.local_preview_url}
          </span>
        ))
      )}
      {onRetryFailedMessage &&
        messages
          .filter(message => message.role === 'assistant' && message.status === 'failed')
          .map(message => (
            <button
              key={message.id}
              type="button"
              data-testid="mock-retry"
              onClick={() => onRetryFailedMessage(message)}
            >
              重试
            </button>
          ))}
      {onSwitchModelForFailedMessage && messages[0] ? (
        <button
          type="button"
          data-testid="mock-switch-model"
          onClick={() => onSwitchModelForFailedMessage(messages[0])}
        >
          切换模型
        </button>
      ) : null}
      {onOpenWorkspaceFile ? (
        <button
          type="button"
          data-testid="mock-open-file"
          onClick={() =>
            onOpenWorkspaceFile('cart-fixture/cart-review.md', { lineStart: 3, lineEnd: 7 })
          }
        >
          打开文件
        </button>
      ) : null}
      {onOpenFileChangesReview ? (
        <button type="button" data-testid="mock-open-review" onClick={onOpenFileChangesReview}>
          打开 Review
        </button>
      ) : null}
      {onOpenAssistantPlan ? (
        <button type="button" data-testid="mock-open-plan" onClick={onOpenAssistantPlan}>
          打开 Plan
        </button>
      ) : null}
      {onRequestUserInputSubmit ? (
        <button
          type="button"
          data-testid="mock-submit-input"
          onClick={() =>
            onRequestUserInputSubmit({
              requestId: 'request-1',
              answers: { choice: { answers: ['继续'] } },
            })
          }
        >
          回答
        </button>
      ) : null}
      {onRequestUserInputIgnore ? (
        <button
          type="button"
          data-testid="mock-ignore-input"
          onClick={() =>
            onRequestUserInputIgnore({ kind: 'request_user_input', request_id: 'request-1' })
          }
        >
          忽略
        </button>
      ) : null}
    </div>
  ),
}))

vi.mock('@/components/layout/BufferedChatInput', async importOriginal => {
  const actual = await importOriginal<typeof import('@/components/layout/BufferedChatInput')>()
  const MockComposer = ({
    value,
    replaceDraftKey,
    onDraftEdit,
    onSubmit,
    disabled,
    submitDisabled,
    error,
    collapseWhenIdle,
    goalDraftActive,
    onSetGoal,
    onCancelGoalDraft,
    projectChat,
    queuedMessages,
    onSendQueuedAsGuidance,
  }: {
    value: string
    replaceDraftKey?: number
    onDraftEdit?: (value: string) => void
    onSubmit: (
      valueOverride?: string,
      options?: { interruptWhenBusy?: boolean }
    ) => Promise<boolean>
    queuedMessages?: Array<{ id: string; content: string }>
    onSendQueuedAsGuidance?: (id: string) => void
    disabled?: boolean
    submitDisabled?: boolean
    error?: string | null
    collapseWhenIdle?: boolean
    goalDraftActive?: boolean
    onSetGoal?: () => void
    onCancelGoalDraft?: () => void
    projectChat?: {
      scopeKey?: string
      activeModel?: UnifiedModel | null
      selectedModel?: UnifiedModel | null
      selectedModelOptions?: ModelOptions
      isModelSelectionReady?: boolean
      onModelSelectorOpenChange?: (open: boolean) => void
      setSelectedModelAndOptions?: (model: UnifiedModel, options: ModelOptions) => void
      contextUsage?: RuntimeContextUsage
      trialPluginName?: string
      showTrialGuide?: (title: string, app: LocalDeviceApp) => void
      dismissTrialGuide?: () => void
    }
  }) => (
    <div
      data-testid="mock-composer"
      data-draft-value={value}
      data-replace-draft-key={replaceDraftKey}
      data-collapse-when-idle={String(collapseWhenIdle)}
      data-selected-model={projectChat?.selectedModel?.name}
      data-active-model={projectChat?.activeModel?.name}
      data-selected-reasoning={projectChat?.selectedModelOptions?.reasoning}
      data-context-tokens={projectChat?.contextUsage?.last.totalTokens}
      data-trial-plugin={projectChat?.trialPluginName}
    >
      <CatalogBindingProbe scope={projectChat?.scopeKey} />
      <button
        type="button"
        data-testid="mock-switch-model"
        onClick={() =>
          projectChat?.setSelectedModelAndOptions?.(
            { name: 'side-model', type: 'runtime' },
            { reasoning: 'high' }
          )
        }
      >
        Switch model
      </button>
      <button
        type="button"
        data-testid="mock-model-selector"
        disabled={disabled}
        onClick={() => projectChat?.onModelSelectorOpenChange?.(true)}
      >
        Select model
      </button>
      <button
        type="button"
        data-testid="mock-edit-unpublished-draft"
        onClick={() => onDraftEdit?.('newer draft')}
      >
        Edit draft
      </button>
      <button
        type="button"
        data-testid="mock-select-plugin"
        onClick={() =>
          projectChat?.showTrialGuide?.('Side PDF', {
            id: 'pdf',
            name: 'Side PDF',
            trialTemplates: [{ name: 'Read', path: 'read' }],
          })
        }
      >
        Select plugin
      </button>
      <button
        type="button"
        data-testid="mock-dismiss-plugin"
        onClick={projectChat?.dismissTrialGuide}
      >
        Dismiss plugin
      </button>
      {onSetGoal ? (
        <button type="button" data-testid="set-goal-button" onClick={onSetGoal}>
          设置目标
        </button>
      ) : null}
      {goalDraftActive ? (
        <button type="button" data-testid="goal-draft-pill" onClick={onCancelGoalDraft}>
          目标
        </button>
      ) : null}
      <button
        type="button"
        data-testid="mock-send"
        disabled={disabled || submitDisabled || projectChat?.isModelSelectionReady === false}
        onClick={() => void onSubmit('发送附件')}
      >
        发送
      </button>
      <button
        data-testid="mock-interrupt"
        onClick={() => void onSubmit('立即发送', { interruptWhenBusy: true })}
      >
        打断发送
      </button>
      {queuedMessages?.map(message => (
        <span key={message.id} data-testid="mock-queue-row">
          {message.content}
          <button data-testid="mock-guide" onClick={() => onSendQueuedAsGuidance?.(message.id)}>
            Guide
          </button>
        </span>
      ))}
      {error ? <span data-testid="mock-error">{error}</span> : null}
    </div>
  )
  return {
    BufferedChatInput: (props: ComponentProps<typeof actual.BufferedChatInput>) =>
      mocks.realComposer ? <actual.BufferedChatInput {...props} /> : <MockComposer {...props} />,
  }
})

vi.mock('@/features/workbench/useWorkbench', async importOriginal => {
  const services = {
    standInApi: { readTask: mocks.readTask },
    deviceApi: { readWorkspaceFileChunk: vi.fn() },
    composerCatalogApi: { readCatalog: mocks.readCatalog },
  }
  const subscribeRuntimeTaskStream = (
    _address: RuntimeTaskAddress,
    handlers: { onContextUsageUpdated?: (usage: RuntimeContextUsage) => void }
  ) => {
    mocks.usageHandlers.push(handlers)
    return () => {
      mocks.usageHandlers = mocks.usageHandlers.filter(candidate => candidate !== handlers)
    }
  }
  return {
    ...(await importOriginal<typeof import('@/features/workbench/useWorkbench')>()),
    useWorkbenchPaneContext: () => ({
      services,
      state: {
        devices: mocks.devices,
        isBootstrapping: mocks.isBootstrapping,
        runtimeWork: mocks.runtimeWork,
      },
      projectChat: {
        draftStore: mocks.draftStore,
        setInputForScope: mocks.setInputForScope,
        listLocalApps: mocks.mainListApps,
        trialPluginName: 'Main plugin',
        trialTemplates: [{ name: 'Main task', path: 'main' }],
        contextUsage: { last: { totalTokens: 999 } },
        models: [],
        skills: [],
        selectedSkills: [],
        isOptionsLocked: false,
        toggleSkill: vi.fn(),
        selectedModel: mocks.runtimeModels[0] ?? null,
        continueInNewConversation: mocks.continueInNewConversation,
        setSelectedModel: mocks.setGlobalModel,
        setSelectedModelAndOptions: mocks.setGlobalModel,
        setSelectedModelOption: mocks.setGlobalModel,
        isModelSelectionReady: mocks.globalModelReady,
        selectedModelOptions: {},
        resolveRuntimeTaskModelSelection: (taskAddress: RuntimeTaskAddress) => {
          const selection =
            mocks.activeModelSelection ?? modelSelectionFromRuntimeHandle(taskAddress.runtimeHandle)
          const model = selection
            ? (mocks.runtimeModels.find(model => model.name === selection.modelName) ?? {
                name: selection.modelName,
                displayName: selection.modelName,
                type: selection.modelType,
              })
            : null
          return {
            selectionResolved:
              mocks.taskSelectionResolved ??
              Boolean(selection || taskAddress.runtimeHandle || mocks.runtimeWork !== null),
            selectionReady:
              mocks.taskSelectionResolved ??
              Boolean(selection || taskAddress.runtimeHandle || mocks.runtimeWork !== null),
            taskSelection: selection,
            selectedModel: model,
            activeModel: model,
            supportsModelProviderSwitch:
              taskAddress.runtimeHandle?.modelProviderRouting === 'thread',
            selectedModelOptions: selection?.options ?? {},
          }
        },
        setRuntimeTaskSelectedModel: vi.fn(),
        setRuntimeTaskSelectedModelAndOptions: vi.fn(),
        setRuntimeTaskSelectedModelOption: vi.fn(),
      },
      createTemporaryRuntimeTask: mocks.createTemporaryRuntimeTask,
      createProjectRuntimeTask: mocks.createTask,
      sendRuntimePaneMessage: mocks.sendRuntimePaneMessage,
      interruptAndSendRuntimePaneMessage: mocks.interruptAndSendRuntimePaneMessage,
      sendRuntimePaneGuidance: mocks.sendRuntimePaneGuidance,
      cancelRuntimePaneTask: mocks.cancelRuntimePaneTask,
      subscribeRuntimeTaskStream,
      loadRuntimeTranscriptForPane: mocks.loadRuntimeTranscriptForPane,
      loadTurnFileChangesDiff: mocks.loadTurnFileChangesDiff,
      revertTurnFileChanges: mocks.revertTurnFileChanges,
    }),
  }
})

vi.mock('@/features/workbench/useWorkbenchAttachments', () => ({
  useWorkbenchAttachments: () => ({
    attachments: [attachment],
    captureAttachmentsForScope: () => [attachment],
    uploadingFiles: [],
    errors: new Map(),
    isAttachmentReadyToSend: true,
    handleFileSelect: vi.fn(),
    addExistingAttachment: vi.fn(),
    removeAttachment: vi.fn(),
    resetAttachments: mocks.resetAttachments,
  }),
}))

vi.mock('@/features/workbench/runtimeModelSelection', async importOriginal => {
  const actual = await importOriginal<typeof runtimeModelSelection>()
  return {
    ...actual,
    selectedModelExecutionFields: (
      model: UnifiedModel | null,
      options: ModelOptions | undefined
    ) => {
      if (mocks.useActualModelExecutionFields)
        return actual.selectedModelExecutionFields(model, options)
      return model
        ? { modelId: model.name, modelType: model.type, modelOptions: options ?? {} }
        : {}
    },
  }
})

vi.mock('@/features/workbench/runtimePaneStatus', async importOriginal => ({
  ...(await importOriginal<typeof import('@/features/workbench/runtimePaneStatus')>()),
  deriveRuntimePaneStatus: () => ({
    isBusy: mocks.busy,
    isPersistentTurnActive: false,
    isResponseActive: mocks.lifecycleSnapshot?.derived.isTurnActive ?? false,
  }),
  isRuntimeTaskBusyError: () => mocks.busySendError,
}))

vi.mock('@/features/workbench/runtimeConversationCache', () => ({
  runtimeConversationKey: ({ deviceId, taskId }: RuntimeTaskAddress) => `${deviceId}:${taskId}`,
  appendOptimisticRuntimeConversationGuidance: (
    _address: RuntimeTaskAddress,
    _turn: string,
    message: { id: string; content: string }
  ) => [{ ...message, role: 'user', status: 'pending', runtimeGuidance: true }],
  abortRuntimeConversationHydration: vi.fn(),
  getRuntimeConversationTurnIds: () => new Set<string>(),
  appendAcceptedRuntimeConversationMessage: (_address: RuntimeTaskAddress, message: unknown) => [
    message,
  ],
  applyRuntimeConversationAction: (
    _address: RuntimeTaskAddress,
    action: { type: string; message?: unknown }
  ) => (action.type === 'user_added' && action.message ? [action.message] : []),
  beginRuntimeConversationHydration: vi.fn(),
  completeRuntimeConversationHydration: () => mocks.conversationMessages,
  getRuntimeConversationLoadedRanges: () => mocks.loadedTranscriptRanges,
  getRuntimeConversationMessages: () => mocks.conversationMessages,
  getRuntimeConversationTurns: () => mocks.conversationTurns,
  removeRuntimeConversationTurn: () => [],
  subscribeRuntimeConversation: (
    _address: RuntimeTaskAddress,
    listener: (typeof mocks.conversationListeners)[number]
  ) => {
    mocks.conversationListeners.push(listener)
    return () => {
      mocks.conversationListeners = mocks.conversationListeners.filter(
        candidate => candidate !== listener
      )
    }
  },
  updateRuntimeConversationBlocks: () => mocks.conversationMessages,
}))

vi.mock('@/features/workbench/runtimeTaskLifecycle', async () => {
  const { useMemo, useSyncExternalStore } = await import('react')
  let epoch = -1
  let revision = 0
  let snapshot = mocks.lifecycleSnapshot
  let listeners = new Set<() => void>()
  Object.defineProperty(mocks, 'lifecycleSnapshot', {
    get: () => snapshot,
    set(next: typeof snapshot) {
      if (next === snapshot) return
      snapshot = next
      revision += 1
      for (const listener of listeners) listener()
    },
  })
  const createStore = () => {
    const subscribers = new Set<() => void>()
    listeners = subscribers
    return {
      markRead: mocks.markRead,
      getTask: () => snapshot,
      getTaskRevision: () => revision,
      syncTranscript: mocks.syncTranscript,
      sendRequested: vi.fn(),
      sendAccepted: vi.fn(),
      sendRejected: vi.fn(),
      subscribeTask(_address: RuntimeTaskAddress, listener: () => void) {
        return this.subscribe(listener)
      },
      subscribe(listener: () => void) {
        subscribers.add(listener)
        return () => subscribers.delete(listener)
      },
    }
  }
  let store = createStore()
  const currentStore = () => {
    if (epoch !== mocks.lifecycleOwnerEpoch) {
      epoch = mocks.lifecycleOwnerEpoch
      revision = 0
      store = createStore()
    }
    return store
  }
  return {
    runtimeTaskLifecycleTransitionChanged: (a: unknown, b: unknown) => a !== b,
    useRuntimeTaskLifecycle: () => {
      const owner = currentStore()
      return useSyncExternalStore(owner.subscribe, owner.getTask, owner.getTask)
    },
    useRuntimeTaskLifecycleSelection: <T,>(
      _address: RuntimeTaskAddress | null | undefined,
      select: (snapshot: typeof mocks.lifecycleSnapshot) => T,
      equal: (previous: T, next: T) => boolean
    ): T => {
      const owner = currentStore()
      const getSnapshot = useMemo(() => {
        let task = owner.getTask()
        let selected = select(task)
        return () => {
          const next = owner.getTask()
          if (next !== task) {
            task = next
            const nextSelected = select(next)
            if (!equal(selected, nextSelected)) selected = nextSelected
          }
          return selected
        }
      }, [owner, select, equal])
      return useSyncExternalStore(owner.subscribe, getSnapshot, getSnapshot)
    },
    useRuntimeTaskLifecycleStore: currentStore,
  }
})

// Use ModelSelector's synchronous button activation for fixture setup. This avoids
// positioning the popup between pointer events on every provider round trip.
async function selectModelOption(name: string) {
  const trigger = screen.getByTestId('model-selector-button')
  expect(trigger).toBeEnabled()
  act(() => trigger.click())
  const advanced = screen.queryByTestId('model-advanced-toggle')
  if (advanced) act(() => advanced.click())
  const option = await screen.findByTestId(`model-option-${name}`)
  expect(option).toBeEnabled()
  act(() => option.click())
}

it('keeps Dots acknowledgements independent while projecting a newer streamed turn', () => {
  const createdAt = '2026-01-01T00:00:00.000Z'
  const block = { subtaskId: 'first', status: 'done', createdAt: Date.parse(createdAt) } as const
  const first: RuntimeConversationTurn = {
    id: 'first',
    status: 'streaming',
    items: [
      {
        id: 'tool',
        type: 'block',
        block: { ...block, id: 'tool', type: 'tool', toolName: 'exec_command' },
      },
      {
        id: 'ack',
        type: 'block',
        block: { ...block, id: 'ack', type: 'text', content: 'I will check the disk.' },
      },
      { id: 'result', type: 'assistant_text', content: 'The disk has free space.', createdAt },
    ],
  }
  const next: RuntimeConversationTurn = { id: 'next', status: 'streaming', items: [] }
  const before = conversationOutcomePresentation([], [first, next])
  const after = conversationOutcomePresentation(
    [],
    [
      first,
      {
        ...next,
        items: [{ id: 'followup', type: 'assistant_text', content: 'Checking again.', createdAt }],
      },
    ]
  )

  expect(after.messages.map(({ content }) => content)).toEqual([
    'I will check the disk.',
    'The disk has free space.',
    'Checking again.',
  ])
  expect(after.messages[0]?.blocks).toEqual([])
  expect(after.messages[0]).toBe(before.messages[0])
  expect(after.messages[1]).toBe(before.messages[1])

  const updatedTurn = reduceRuntimeConversationTurns([first], {
    type: 'assistant_chunk',
    subtaskId: 'first',
    itemId: 'result',
    content: ' I checked the mounted volumes too.',
  })
  const updated = conversationOutcomePresentation([], updatedTurn)
  expect(updated.messages[0]).toBe(before.messages[0])
  expect(updated.messages[1]?.content).toBe(
    'The disk has free space. I checked the mounted volumes too.'
  )
})

describe('TemporaryChatPanel', () => {
  registerProjectSpaceChatDraftTests(mocks)

  it('keeps a model change in its unsent temporary chat and uses it to start the thread', async () => {
    mocks.runtimeModels = [{ name: 'main-model', type: 'runtime' }]
    render(
      <>
        <TemporaryChatPanel currentProject={null} source={address} instanceId="side-one" />
        <TemporaryChatPanel currentProject={null} source={address} instanceId="side-two" />
      </>
    )
    const [first, second] = screen.getAllByTestId('mock-composer')
    expect(first).toHaveAttribute('data-selected-model', 'main-model')
    await userEvent.click(screen.getAllByTestId('mock-switch-model')[0])
    expect(mocks.setGlobalModel).not.toHaveBeenCalled()
    expect(first).toHaveAttribute('data-selected-model', 'side-model')
    expect(second).toHaveAttribute('data-selected-model', 'main-model')

    await userEvent.click(screen.getAllByTestId('mock-send')[0])
    expect(mocks.createTemporaryRuntimeTask).toHaveBeenCalledExactlyOnceWith(
      '发送附件',
      expect.objectContaining({
        source: address,
        executionModel: {
          modelId: 'side-model',
          modelType: 'runtime',
          modelOptions: { reasoning: 'high' },
        },
      })
    )
    expect(first).toHaveAttribute('data-selected-model', 'side-model')
  })

  it('restores a private edit when the pane closes before the buffered write', () => {
    mocks.realComposer = true
    mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
    const pane = <TransactionalDraftPanel scope="closed-before-draft-flush" />
    const view = render(pane)
    const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
    act(() => {
      editor.value = 'Unsent project discussion'
    })

    view.unmount()
    render(pane)

    expect(screen.getByTestId('chat-message-input')).toHaveValue('Unsent project discussion')
  })

  it.each(['accepted', 'newer-edit', 'edited-back', 'failed', 'rejected'] as const)(
    'submits an immediate buffered native edit transactionally: %s',
    async outcome => {
      mocks.realComposer = true
      mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
      let resolve!: (sent: boolean) => void
      let reject!: (cause: Error) => void
      mocks.sendRuntimePaneMessage.mockReturnValueOnce(
        new Promise<boolean>((done, fail) => {
          resolve = done
          reject = fail
        })
      )
      const message = 'Immediately submitted private message'
      render(
        <TransactionalDraftPanel
          scope={`real-buffered-native-${outcome}`}
          submittedValue={message}
        />
      )
      await userEvent.click(screen.getByTestId('restore-original-draft'))
      await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
      const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
      await act(async () => {
        editor.value = message
        fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
      })
      expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message, clientUserMessageId: expect.any(String), address }),
        expect.any(Object)
      )
      expect(editor).toHaveValue(message)
      if (outcome === 'newer-edit' || outcome === 'edited-back') {
        fireEvent.click(screen.getByTestId('write-new-draft'))
        expect(editor).toHaveValue('newer draft')
        if (outcome === 'edited-back')
          fireEvent.click(screen.getByTestId('restore-submitted-draft'))
      }
      await act(async () => {
        if (outcome === 'rejected') reject(new Error('Native connection lost'))
        else resolve(outcome !== 'failed')
      })
      expect(editor).toHaveValue(
        outcome === 'accepted' ? '' : outcome === 'newer-edit' ? 'newer draft' : message
      )
      if (outcome === 'failed' || outcome === 'rejected') {
        const firstId = mocks.sendRuntimePaneMessage.mock.calls[0][0].clientUserMessageId
        fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })
        await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(2))
        expect(mocks.sendRuntimePaneMessage.mock.calls[1][0].clientUserMessageId).toBe(firstId)
        await waitFor(() => expect(editor).toHaveValue(''))
      }
    }
  )

  it.each(['rejected', 'failed'] as const)(
    'keeps a new private draft after remount when the old native send %s',
    async failure => {
      mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
      let resolve!: (sent: boolean) => void
      let reject!: (cause: Error) => void
      mocks.sendRuntimePaneMessage.mockReturnValueOnce(
        new Promise<boolean>((done, fail) => {
          resolve = done
          reject = fail
        })
      )
      const scope = `transactional-failure-${failure}`
      const first = render(<TransactionalDraftPanel scope={scope} />)
      await userEvent.click(screen.getByTestId('restore-original-draft'))
      await waitFor(() => expect(screen.getByTestId('mock-send')).toBeEnabled())
      await userEvent.click(screen.getByTestId('mock-send'))
      expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce()
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', '发送附件')
      first.unmount()
      const second = render(<TransactionalDraftPanel scope={scope} />)
      await userEvent.click(screen.getByTestId('write-new-draft'))
      await act(async () => {
        if (failure === 'rejected') reject(new Error('Native connection lost'))
        else resolve(false)
      })
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', 'newer draft')
      second.unmount()
      render(<TransactionalDraftPanel scope={scope} />)
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', 'newer draft')
    }
  )

  it.each(['unchanged', 'edited', 'edited-back'] as const)(
    'consumes only the submitted native draft revision after remount: %s',
    async change => {
      mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
      let resolve!: (sent: boolean) => void
      mocks.sendRuntimePaneMessage.mockReturnValueOnce(
        new Promise<boolean>(done => {
          resolve = done
        })
      )
      const scope = `transactional-success-${change}`
      const first = render(<TransactionalDraftPanel scope={scope} />)
      await userEvent.click(screen.getByTestId('restore-original-draft'))
      await waitFor(() => expect(screen.getByTestId('mock-send')).toBeEnabled())
      await userEvent.click(screen.getByTestId('mock-send'))
      expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
        expect.objectContaining({ clientUserMessageId: expect.any(String), message: '发送附件' }),
        expect.any(Object)
      )
      first.unmount()
      const second = render(<TransactionalDraftPanel scope={scope} />)
      if (change !== 'unchanged') await userEvent.click(screen.getByTestId('write-new-draft'))
      if (change === 'edited-back')
        await userEvent.click(screen.getByTestId('restore-original-draft'))
      await act(async () => resolve(true))
      const expected =
        change === 'unchanged' ? '' : change === 'edited' ? 'newer draft' : '发送附件'
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', expected)
      second.unmount()
      render(<TransactionalDraftPanel scope={scope} />)
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', expected)
    }
  )

  it.each([false, true])(
    'retains the native message identity across retry when busy is %s',
    async busy => {
      mocks.busy = busy
      mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
      mocks.sendRuntimePaneMessage.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
      const scope = `transactional-private-retry-${busy}`
      const first = render(<TransactionalDraftPanel scope={scope} />)
      await userEvent.click(screen.getByTestId('restore-original-draft'))
      await waitFor(() => expect(screen.getByTestId('mock-send')).toBeEnabled())
      await userEvent.click(screen.getByTestId('mock-send'))
      await waitFor(() => expect(screen.getByTestId('mock-send')).toBeEnabled())
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', '发送附件')
      const firstId = mocks.sendRuntimePaneMessage.mock.calls[0][0].clientUserMessageId
      expect(mocks.sendRuntimePaneMessage.mock.calls[0][0]).toMatchObject({ queueIfBusy: true })
      expect(mocks.sendRuntimePaneGuidance).not.toHaveBeenCalled()
      first.unmount()
      render(<TransactionalDraftPanel scope={scope} />)
      await waitFor(() => expect(screen.getByTestId('mock-send')).toBeEnabled())
      await userEvent.click(screen.getByTestId('mock-send'))
      await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(2))
      expect(mocks.sendRuntimePaneMessage.mock.calls[1][0].clientUserMessageId).toBe(firstId)
      expect(mocks.sendRuntimePaneGuidance).not.toHaveBeenCalled()
      expect(mocks.cancelRuntimePaneTask).not.toHaveBeenCalled()
      await waitFor(() =>
        expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', '')
      )
    }
  )

  it.each([
    { busy: true, turnActive: true },
    { busy: false, turnActive: false },
    { busy: true, turnActive: false },
  ])('durably sends native follow-ups once with $busy busy and $turnActive active', async state => {
    mocks.busy = state.busy
    mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
    mocks.lifecycleSnapshot = {
      turn: { id: 'parent-turn' },
      derived: { isRunning: state.busy, isTurnActive: state.turnActive },
    }
    const nativeAddress = { ...address, threadId: 'parent-thread' }
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={nativeAddress}
        initialAddress={nativeAddress}
        instanceId="native-chat"
        nativeConversation
      />
    )
    await waitFor(() => expect(screen.getByTestId('mock-send')).toBeEnabled())
    await userEvent.click(screen.getByTestId('mock-send'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        address: nativeAddress,
        message: '发送附件',
        queueIfBusy: true,
        clientUserMessageId: expect.any(String),
      }),
      expect.any(Object)
    )
    expect(mocks.sendRuntimePaneGuidance).not.toHaveBeenCalled()
    expect(mocks.interruptAndSendRuntimePaneMessage).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTestId('mock-send')).toBeEnabled())
    expect(mocks.cancelRuntimePaneTask).not.toHaveBeenCalled()
    expect(screen.queryByTestId('mock-queue-row')).not.toBeInTheDocument()
  })

  it.each([
    { preference: 'queue', action: 'primary', delivery: 'send' },
    { preference: 'guide', action: 'primary', delivery: 'guide' },
    { preference: 'queue', action: 'guide-current-turn-option', delivery: 'guide' },
    { preference: 'guide', action: 'send-after-turn-option', delivery: 'send' },
    { preference: 'queue', action: 'interrupt-and-send-option', delivery: 'interrupt' },
    { preference: 'queue', action: 'primary', delivery: 'send', private: true },
    { preference: 'guide', action: 'primary', delivery: 'guide', private: true },
    {
      preference: 'queue',
      action: 'interrupt-and-send-option',
      delivery: 'interrupt',
      private: true,
    },
    {
      preference: 'guide',
      action: 'primary',
      delivery: 'guide',
      private: true,
      rejection: 'conversation_context_mismatch',
    },
    {
      preference: 'guide',
      action: 'primary',
      delivery: 'guide',
      rejection: 'no_active_turn',
    },
    {
      preference: 'guide',
      action: 'guide-current-turn-option',
      delivery: 'guide',
      rejection: 'connection_lost',
    },
  ] as const)(
    'honors native $preference preference and $action with the actual composer',
    async entry => {
      const { preference, action, delivery } = entry
      const rejection = 'rejection' in entry ? entry.rejection : null
      const privateDiscussion = 'private' in entry && entry.private
      mocks.realComposer = true
      mocks.busy = true
      mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
      mocks.sendRuntimePaneGuidance.mockResolvedValue(
        rejection
          ? { sent: false, code: rejection, error: rejection }
          : { sent: true, turnId: 'parent-turn' }
      )
      const i18n = createInstance()
      await i18n.init({
        lng: 'en',
        resources: { en: { common: enCommon } },
        defaultNS: 'common',
        interpolation: { escapeValue: false },
      })
      const nativeAddress = { ...address, threadId: 'parent-thread' }
      render(
        <I18nextProvider i18n={i18n}>
          <WorkbenchContext.Provider
            value={
              {
                state: { user: { preferences: { follow_up_behavior: preference } } },
              } as WorkbenchContextValue
            }
          >
            <TemporaryChatPanel
              currentProject={null}
              source={nativeAddress}
              initialAddress={nativeAddress}
              initialInput="Progress follow-up"
              instanceId={`native-${preference}-${action}`}
              nativeConversation
              {...(privateDiscussion
                ? { runtimeContext: { conversationContext: 'private_discussion' as const } }
                : {})}
            />
          </WorkbenchContext.Provider>
        </I18nextProvider>
      )
      await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
      if (action === 'primary') await userEvent.click(screen.getByTestId('send-message-button'))
      else {
        await userEvent.click(screen.getByTestId('send-mode-menu-button'))
        await userEvent.click(screen.getByTestId(action))
      }
      const expected =
        delivery === 'guide'
          ? mocks.sendRuntimePaneGuidance
          : delivery === 'interrupt'
            ? mocks.interruptAndSendRuntimePaneMessage
            : mocks.sendRuntimePaneMessage
      await waitFor(() => expect(expected).toHaveBeenCalledOnce())
      expect(expected.mock.calls[0][0]).toMatchObject({
        address: nativeAddress,
        message: 'Progress follow-up',
        ...(delivery === 'send' ? { queueIfBusy: true } : {}),
        ...(privateDiscussion ? { conversationContext: 'private_discussion' } : {}),
      })
      expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(delivery === 'send' ? 1 : 0)
      expect(mocks.sendRuntimePaneGuidance).toHaveBeenCalledTimes(delivery === 'guide' ? 1 : 0)
      expect(mocks.interruptAndSendRuntimePaneMessage).toHaveBeenCalledTimes(
        delivery === 'interrupt' ? 1 : 0
      )
      expect(mocks.cancelRuntimePaneTask).not.toHaveBeenCalled()
      if (rejection) {
        await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
        expect(screen.getByTestId('chat-message-input')).toHaveTextContent('Progress follow-up')
        expect(screen.getByTestId('chat-input-error')).toHaveTextContent(rejection)
        expect(screen.getByTestId('conversation-queue-panel')).toHaveTextContent(rejection)
      }
    }
  )
  it('acknowledges visible stand-in messages only while the main window is focused', async () => {
    mocks.windowFocused = false
    mocks.lifecycleSnapshot = {
      unread: true,
      turn: { id: null },
      derived: { isRunning: false, isTurnActive: false },
    }
    const panel = (active: boolean) => (
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="read-stand-in"
        markReadWhenActive
        active={active}
      />
    )
    const view = render(panel(false))
    expect(mocks.markRead).not.toHaveBeenCalled()
    view.rerender(panel(true))
    expect(mocks.markRead).not.toHaveBeenCalled()
    act(() => {
      mocks.windowFocused = true
      mocks.focusListener?.(true)
    })
    expect(mocks.markRead).toHaveBeenCalledExactlyOnceWith(address)
    view.rerender(panel(false))
    expect(mocks.focusListener).toBeUndefined()
  })
  let pendingModelBody: Promise<void> | undefined

  beforeEach(async () => {
    // A timed-out finish hook must not let the next case reset state or mount.
    await pendingModelBody
    mocks.markRead.mockClear()
    mocks.windowFocused = true
    mocks.cancelRuntimePaneTask.mockClear()
    clearWorkbenchWorkspaceLaunch()
    mocks.renderToolBlocks = false
    mocks.inputHost = undefined
    mocks.catalogBindings.clear()
    mocks.devices = []
    mocks.mainListApps.mockClear()
    mocks.readCatalog.mockReset()
    mocks.readTask.mockReset()
    mocks.readCatalog.mockImplementation(async (target: RuntimeTaskAddress) => ({
      taskId: target.taskId,
      workspacePath: '/side',
      projectPluginIds: [],
      apps: [],
      skills: [],
      marketplaces: [],
      store: { storePath: '/store', plugins: [] },
      cloudInstalledPlugins: [],
    }))
    mocks.usageHandlers = []
    mocks.lifecycleOwnerEpoch++
    mocks.busy = false
    mocks.realComposer = false
    mocks.useActualModelExecutionFields = false
    mocks.runtimeModels = []
    mocks.continueInNewConversation.mockClear()
    mocks.setGlobalModel.mockClear()
    mocks.createTemporaryRuntimeTask.mockReset().mockResolvedValue(false)
    mocks.busySendError = false
    mocks.interruptAndSendRuntimePaneMessage.mockClear()
    mocks.resetAttachments.mockReset()
    mocks.sendRuntimePaneMessage.mockReset()
    mocks.sendRuntimePaneMessage.mockResolvedValue(true)
    mocks.sendRuntimePaneGuidance.mockReset()
    mocks.createTask.mockReset()
    mocks.loadRuntimeTranscriptForPane.mockReset()
    mocks.loadRuntimeTranscriptForPane.mockResolvedValue({
      running: false,
      messages: [],
      turns: [],
      contextUsage: null,
      turnNavigation: [],
      fullContent: false,
      rangeStart: null,
      rangeEnd: null,
      hasMoreBefore: false,
      beforeCursor: null,
      hasMoreAfter: false,
      afterCursor: null,
    })
    mocks.syncTranscript.mockReset()
    mocks.loadTurnFileChangesDiff.mockReset()
    mocks.revertTurnFileChanges.mockReset()
    mocks.cancelRuntimePaneTask.mockReset()
    mocks.cancelRuntimePaneTask.mockResolvedValue(true)
    mocks.conversationMessages = []
    mocks.loadedTranscriptRanges = []
    mocks.conversationTurns = []
    mocks.conversationListeners = []
    mocks.lifecycleSnapshot = null
    mocks.activeModelSelection = null
    mocks.isBootstrapping = false
    mocks.globalModelReady = true
    mocks.runtimeWork = null
    mocks.draftStore = createScopedDraftStore()
    mocks.setInputForScope.mockReset()
    mocks.setInputForScope.mockImplementation(mocks.draftStore.write)
  })

  it('limits a historical pane to the proven native turn instead of showing the entire task', async () => {
    mocks.conversationTurns = ['source-turn', 'other-turn'].map(id => ({
      id,
      clientUserMessageId: `${id}-user`,
      status: 'done',
      items: [
        {
          id: `${id}-user`,
          type: 'user_message',
          message: { id: `${id}-user`, role: 'user', content: `${id} user`, status: 'done' },
        },
        {
          id: `${id}-answer`,
          type: 'assistant_text',
          content: `${id} response`,
          createdAt: '2026-11-03T00:00:00Z',
        },
      ],
    }))
    mocks.conversationMessages = projectRuntimeConversationTurns(mocks.conversationTurns)
    const onAvailable = vi.fn()
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="historical-source"
        historySource={{ turnId: 'source-turn', userMessageIds: ['source-turn-user'] }}
        onHistorySourceAvailabilityChange={onAvailable}
      />
    )
    expect(screen.getByText('source-turn response')).toBeInTheDocument()
    expect(screen.queryByText('other-turn response')).not.toBeInTheDocument()
    expect(screen.queryByText('other-turn user')).not.toBeInTheDocument()
    expect(screen.getByTestId('mock-composer')).toBeInTheDocument()
    await waitFor(() => expect(onAvailable).toHaveBeenCalledWith(true))
  })

  it('does not expose unrelated queued task messages inside a historical pane', async () => {
    mocks.busy = true
    mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
    mocks.conversationTurns = [
      {
        id: 'source-turn',
        status: 'done',
        items: [
          {
            id: 'source-user',
            type: 'user_message',
            message: {
              id: 'source-user',
              role: 'user',
              content: 'Original source',
              status: 'done',
            },
          },
        ],
      },
    ]
    mocks.conversationMessages = projectRuntimeConversationTurns(mocks.conversationTurns)
    const original = render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="queue-outside-history"
      />
    )
    await userEvent.click(screen.getByTestId('mock-send'))
    expect(screen.getByTestId('mock-queue-row')).toBeInTheDocument()
    original.unmount()
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="history-with-other-queue"
        nativeConversation
        historySource={{ turnId: 'source-turn', userMessageIds: ['source-user'] }}
      />
    )
    expect(screen.queryByTestId('mock-queue-row')).not.toBeInTheDocument()
    expect(screen.getByText('Original source')).toBeInTheDocument()
  })

  it('keeps verified historical messages visible without any native mutation controls', async () => {
    mocks.busy = true
    mocks.conversationTurns = [
      {
        id: 'source-turn',
        status: 'failed',
        items: [
          {
            id: 'source-user',
            type: 'user_message',
            message: {
              id: 'source-user',
              role: 'user',
              content: 'Original source',
              status: 'done',
            },
          },
          {
            id: 'source-answer',
            type: 'assistant_text',
            content: 'Failed original answer',
            createdAt: '',
          },
        ],
      },
    ]
    mocks.conversationMessages = projectRuntimeConversationTurns(mocks.conversationTurns)
    const onAvailable = vi.fn()
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        controlledAddress={address}
        initialAddress={address}
        instanceId="readonly-source-controls"
        nativeConversation
        readOnly
        runtimeContext={{ conversationContext: 'private_discussion' }}
        historySource={{ turnId: 'source-turn', userMessageIds: ['source-user'] }}
        onHistorySourceAvailabilityChange={onAvailable}
      />
    )
    await waitFor(() => expect(onAvailable).toHaveBeenCalledWith(true))
    expect(screen.getByText('Original source')).toBeInTheDocument()
    expect(screen.getByText('Failed original answer')).toBeInTheDocument()
    for (const testId of [
      'mock-composer',
      'mock-send',
      'mock-retry',
      'mock-guide',
      'mock-interrupt',
      'mock-submit-input',
      'mock-ignore-input',
    ])
      expect(screen.queryByTestId(testId)).not.toBeInTheDocument()
    expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
    expect(mocks.sendRuntimePaneGuidance).not.toHaveBeenCalled()
    expect(mocks.interruptAndSendRuntimePaneMessage).not.toHaveBeenCalled()
    expect(mocks.cancelRuntimePaneTask).not.toHaveBeenCalled()
    expect(mocks.createTask).not.toHaveBeenCalled()
  })

  it.each(['read-only', 'inactive'] as const)(
    'does not pump another drawer queue while its private view is %s',
    async mode => {
      mocks.busy = true
      mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
      const original = render(
        <TemporaryChatPanel
          currentProject={null}
          source={address}
          initialAddress={address}
          instanceId={`original-queue-${mode}`}
        />
      )
      await userEvent.click(screen.getByTestId('mock-send'))
      expect(screen.getByTestId('mock-queue-row')).toBeInTheDocument()
      expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
      original.unmount()
      mocks.busy = false
      render(
        <TemporaryChatPanel
          currentProject={null}
          source={address}
          controlledAddress={address}
          initialAddress={address}
          instanceId={`private-queue-${mode}`}
          nativeConversation
          readOnly={mode === 'read-only'}
          active={mode !== 'inactive'}
          runtimeContext={{ conversationContext: 'private_discussion' }}
        />
      )
      await act(async () => {})
      expect(screen.queryByTestId('mock-composer')).not.toBeInTheDocument()
      expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
      expect(mocks.sendRuntimePaneGuidance).not.toHaveBeenCalled()
      expect(mocks.interruptAndSendRuntimePaneMessage).not.toHaveBeenCalled()
    }
  )

  it.each([
    { sourceScope: undefined, targetScope: 'private_discussion', delivery: 'send' },
    { sourceScope: 'private_discussion', targetScope: undefined, delivery: 'send' },
    { sourceScope: undefined, targetScope: 'private_discussion', delivery: 'guide' },
    { sourceScope: 'private_discussion', targetScope: undefined, delivery: 'guide' },
  ] as const)(
    'retains the original $sourceScope queued intent when another $targetScope pane drives $delivery',
    async ({ sourceScope, targetScope, delivery }) => {
      mocks.busy = true
      mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
      mocks.lifecycleSnapshot = {
        derived: { isRunning: true, isTurnActive: true },
        turn: { id: 'active-turn' },
      }
      mocks.sendRuntimePaneGuidance.mockResolvedValue({ sent: true })
      const original = render(
        <TemporaryChatPanel
          currentProject={null}
          source={address}
          initialAddress={address}
          instanceId={`source-queue-${sourceScope}-${delivery}`}
          runtimeContext={{
            conversationContext: sourceScope,
            origin: { source: 'manual', external_id: 'source-intent' },
            cloudProjectId: 'source-project',
            additionalContext: { source: { value: 'source-intent', kind: 'application' } },
          }}
        />
      )
      await userEvent.click(screen.getByTestId('mock-send'))
      expect(screen.getByTestId('mock-queue-row')).toBeInTheDocument()
      original.unmount()
      mocks.busy = delivery === 'guide'
      render(
        <TemporaryChatPanel
          currentProject={null}
          source={address}
          controlledAddress={address}
          initialAddress={address}
          instanceId={`target-queue-${targetScope}-${delivery}`}
          nativeConversation
          runtimeContext={{ conversationContext: targetScope }}
        />
      )
      if (delivery === 'guide') {
        await userEvent.click(screen.getByTestId('mock-guide'))
        expect(mocks.sendRuntimePaneGuidance).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            address,
            message: '发送附件',
            ...(sourceScope ? { conversationContext: sourceScope } : {}),
          })
        )
        expect(mocks.sendRuntimePaneGuidance.mock.calls[0][0].conversationContext).toBe(sourceScope)
        expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
      } else {
        await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(1))
        const request = mocks.sendRuntimePaneMessage.mock.calls[0][0]
        expect(request.conversationContext).toBe(sourceScope)
        expect(request).toMatchObject({
          address,
          message: '发送附件',
          origin: { source: 'manual', external_id: 'source-intent' },
          cloudProjectId: 'source-project',
          additionalContext: { source: { value: 'source-intent', kind: 'application' } },
          clientUserMessageId: expect.stringContaining('queued-side-chat-'),
        })
        expect(mocks.sendRuntimePaneGuidance).not.toHaveBeenCalled()
      }
    }
  )

  it('hides all transcript messages and the composer when a historical source cannot be proven', async () => {
    mocks.conversationMessages = [
      { id: 'newest-user', role: 'user', content: 'PRIVATE NEWEST CONTENT', status: 'done' },
    ]
    const onAvailable = vi.fn()
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="missing-historical-source"
        nativeConversation
        historySource={{ turnId: 'missing-native-turn', userMessageIds: ['missing-user'] }}
        historySourceUnavailableText="Historical source unavailable"
        onHistorySourceAvailabilityChange={onAvailable}
      />
    )
    await waitFor(() =>
      expect(screen.getByText('Historical source unavailable')).toBeInTheDocument()
    )
    expect(screen.queryByText('PRIVATE NEWEST CONTENT')).not.toBeInTheDocument()
    expect(screen.queryByTestId('mock-composer')).not.toBeInTheDocument()
    expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
    expect(mocks.sendRuntimePaneGuidance).not.toHaveBeenCalled()
    expect(onAvailable).toHaveBeenCalledWith(false)
  })

  it('loads earlier native pages to prove a source without exposing intervening conversations', async () => {
    mocks.conversationTurns = [
      {
        id: 'newest-turn',
        status: 'done',
        items: [
          {
            id: 'newest-user',
            type: 'user_message',
            message: {
              id: 'newest-user',
              role: 'user',
              content: 'UNRELATED NEWEST TEXT',
              status: 'done',
            },
          },
        ],
      },
    ]
    mocks.conversationMessages = projectRuntimeConversationTurns(mocks.conversationTurns)
    mocks.loadRuntimeTranscriptForPane.mockImplementation(
      async (_address: RuntimeTaskAddress, options?: { beforeCursor?: string }) => {
        if (options?.beforeCursor) {
          mocks.conversationTurns = [
            {
              id: 'older-source',
              status: 'done',
              items: [
                {
                  id: 'older-user',
                  type: 'user_message',
                  message: {
                    id: 'older-user',
                    role: 'user',
                    content: 'Proven historical request',
                    status: 'done',
                  },
                },
              ],
            },
            ...mocks.conversationTurns,
          ]
          mocks.conversationMessages = projectRuntimeConversationTurns(mocks.conversationTurns)
          return {
            messages: mocks.conversationMessages,
            turns: mocks.conversationTurns,
            hasMoreBefore: false,
            beforeCursor: null,
          }
        }
        return {
          messages: mocks.conversationMessages,
          turns: mocks.conversationTurns,
          hasMoreBefore: true,
          beforeCursor: 'older-page',
        }
      }
    )
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="paged-historical-source"
        sendEphemeral={false}
        historySource={{ turnId: 'older-source', userMessageIds: ['older-user'] }}
        historySourceUnavailableText="Historical source unavailable"
      />
    )
    await waitFor(() => expect(screen.getByText('Proven historical request')).toBeInTheDocument())
    expect(screen.queryByText('UNRELATED NEWEST TEXT')).not.toBeInTheDocument()
    expect(mocks.loadRuntimeTranscriptForPane).toHaveBeenCalledWith(address, {
      beforeCursor: 'older-page',
      limit: 5,
    })
  })

  it('uses the Issue draft workspace for plugins before the first send', async () => {
    const { AiChatModal } = await import('@/features/todo/AiChatModal')
    const draft = (workspacePath: string) => (
      <AiChatModal
        embedded
        open
        onClose={() => {}}
        localProjects={[]}
        task={{ id: 'issue', title: 'Issue', description: '', status: 'open' }}
        initialTaskRequest={{ schemaVersion: 2, deviceId: 'device-1', workspacePath, message: '' }}
      />
    )
    const view = render(draft('/one'))
    await waitFor(() => expect(mocks.catalogBindings.size).toBe(1))
    for (const workspacePath of ['/one', '/two']) {
      view.rerender(draft(workspacePath))
      await mocks.catalogBindings.values().next().value!.listApps!()
      expect(mocks.readCatalog).toHaveBeenLastCalledWith(
        expect.objectContaining({ deviceId: 'device-1', scope: 'workspace', workspacePath }),
        true
      )
    }
  })

  it('reads a cloud-bound local task catalog through its resolved IPC device', async () => {
    mocks.devices = [
      {
        id: 0,
        device_id: 'device-1',
        name: 'Local Executor',
        device_type: 'local',
        status: 'online',
        is_default: true,
        runtime_instance_id: 'runtime-1',
        runtime_routes: [
          {
            kind: 'cloud-relay',
            device_id: 'app-record-42',
            runtime_device_id: 'app-record-42',
            status: 'online',
          },
        ],
      },
    ]
    const bound = { ...address, deviceId: 'app-record-42' }
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={bound}
        initialAddress={bound}
        instanceId="registered-catalog"
      />
    )
    await waitFor(() => expect(mocks.catalogBindings.size).toBe(1))
    await mocks.catalogBindings.values().next().value!.listApps!()
    expect(mocks.readCatalog).toHaveBeenCalledWith(
      { deviceId: address.deviceId, taskId: address.taskId },
      true
    )
    expect(bound.deviceId).toBe('app-record-42')
  })

  it('opens files in the host workspace without navigating away from the temporary chat', async () => {
    mocks.conversationMessages = [
      {
        id: 'delivery',
        role: 'assistant',
        content: 'cart-review.md',
        status: 'done',
        createdAt: '',
      },
    ]
    const onOpenWorkspaceFile = vi.fn()
    const onOpenRuntimeTask = vi.fn()
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="temporary-file-preview"
        initialAddress={address}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        onOpenRuntimeTask={onOpenRuntimeTask}
      />
    )

    await userEvent.click(await screen.findByTestId('mock-open-file'))

    expect(onOpenWorkspaceFile).toHaveBeenCalledExactlyOnceWith('cart-fixture/cart-review.md', {
      lineStart: 3,
      lineEnd: 7,
    })
    expect(onOpenRuntimeTask).not.toHaveBeenCalled()
    expect(mocks.readTask).not.toHaveBeenCalled()
    expect(
      consumeWorkbenchWorkspaceLaunch(address.deviceId, address.workspacePath!, address.taskId)
    ).toBeNull()
  })

  it('preserves the first file action and line range while navigating to its owning task', async () => {
    mocks.conversationMessages = [
      {
        id: 'delivery',
        role: 'assistant',
        content: 'cart-review.md',
        status: 'done',
        createdAt: '',
      },
    ]
    const onOpenRuntimeTask = vi.fn(async () => {
      expect(
        consumeWorkbenchWorkspaceLaunch(address.deviceId, address.workspacePath!, 'wrong-task')
      ).toBeNull()
      expect(
        consumeWorkbenchWorkspaceLaunch(address.deviceId, address.workspacePath!, address.taskId)
      ).toEqual({
        taskId: address.taskId,
        openFile: {
          path: 'cart-fixture/cart-review.md',
          options: { lineStart: 3, lineEnd: 7 },
        },
      })
    })
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={null}
        instanceId="primary-deliverable"
        initialAddress={address}
        onOpenRuntimeTask={onOpenRuntimeTask}
      />
    )
    await userEvent.click(await screen.findByTestId('mock-open-file'))
    await waitFor(() => expect(onOpenRuntimeTask).toHaveBeenCalledExactlyOnceWith(address))
  })

  it('does not guess a workspace or attach another task metadata when opening a file', async () => {
    mocks.conversationMessages = [
      {
        id: 'delivery',
        role: 'assistant',
        content: 'cart-review.md',
        status: 'done',
        createdAt: '',
      },
    ]
    mocks.readTask.mockResolvedValue({ success: true, task: { ...address, taskId: 'other' } })
    const onOpenRuntimeTask = vi.fn()
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={null}
        instanceId="unresolved-deliverable"
        initialAddress={{ deviceId: address.deviceId, taskId: address.taskId }}
        onOpenRuntimeTask={onOpenRuntimeTask}
      />
    )
    await userEvent.click(await screen.findByTestId('mock-open-file'))
    await waitFor(() =>
      expect(mocks.readTask).toHaveBeenCalledWith(address.deviceId, address.taskId)
    )
    expect(onOpenRuntimeTask).not.toHaveBeenCalled()
    expect(
      consumeWorkbenchWorkspaceLaunch(address.deviceId, address.workspacePath!, address.taskId)
    ).toBeNull()
  })

  it('places contextual configuration decisions beside the composer and hides them when inactive', () => {
    const props = {
      currentProject: null,
      source: null,
      instanceId: 'configuration',
      composerHeader: <div data-testid="pending-configuration">Review changes</div>,
    }
    const { rerender } = render(<TemporaryChatPanel {...props} />)
    const decision = screen.getByTestId('pending-configuration')
    const composer = screen.getByTestId('mock-composer')
    expect(decision.parentElement).toContainElement(composer)
    expect(
      decision.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    rerender(<TemporaryChatPanel {...props} active={false} />)
    expect(screen.queryByTestId('pending-configuration')).not.toBeInTheDocument()
  })

  it('shows an external assistant notification without reloading the page', async () => {
    let finishInitial!: (value: { messages: never[]; turns: never[] }) => void
    mocks.loadRuntimeTranscriptForPane
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishInitial = resolve
          })
      )
      .mockImplementationOnce(async () => {
        mocks.conversationMessages = [
          {
            id: 'external-note',
            role: 'assistant',
            content: 'Meeting minutes arrived',
            status: 'done',
            createdAt: '',
          },
        ]
        return { messages: mocks.conversationMessages, turns: [] }
      })
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="live-notification"
        sendEphemeral={false}
      />
    )
    await waitFor(() => expect(mocks.loadRuntimeTranscriptForPane).toHaveBeenCalledTimes(1))
    act(() =>
      mocks.usageHandlers.forEach(handler =>
        handler.onRuntimeWorkChanged?.({ taskId: address.taskId, transcriptChanged: true })
      )
    )
    act(() =>
      mocks.usageHandlers.forEach(handler =>
        handler.onRuntimeWorkChanged?.({ taskId: address.taskId, transcriptChanged: true })
      )
    )
    await act(async () => finishInitial({ messages: [], turns: [] }))
    expect(await screen.findByText('Meeting minutes arrived')).toBeInTheDocument()
    expect(mocks.loadRuntimeTranscriptForPane).toHaveBeenCalledTimes(2)
  })

  it('preserves an open find query when initial history finishes loading', async () => {
    let finishInitial!: (value: {
      messages: WorkbenchMessage[]
      turns: RuntimeConversationTurn[]
      beforeCursor: string | null
    }) => void
    mocks.loadRuntimeTranscriptForPane.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishInitial = resolve
        })
    )
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="find-empty-loading"
        sendEphemeral={false}
        active
        searchActive
      />
    )
    await waitFor(() => expect(mocks.loadRuntimeTranscriptForPane).toHaveBeenCalledTimes(1))

    const primary = getPlatform() === 'mac' ? { metaKey: true } : { ctrlKey: true }
    fireEvent.keyDown(window, { key: 'f', ...primary })
    const findInput = await screen.findByTestId('conversation-find-input')
    fireEvent.change(findInput, { target: { value: 'needle' } })
    expect(findInput).toHaveValue('needle')

    mocks.conversationMessages = [
      {
        id: 'loaded-assistant',
        role: 'assistant',
        content: 'Loaded needle',
        status: 'done',
        createdAt: '',
      },
    ]
    mocks.conversationTurns = [
      {
        id: 'loaded-turn',
        status: 'done',
        items: [
          {
            id: 'loaded-assistant',
            type: 'assistant_text',
            content: 'Loaded needle',
            createdAt: '',
          },
        ],
      },
    ]
    await act(async () => {
      finishInitial({
        messages: mocks.conversationMessages,
        turns: mocks.conversationTurns,
        beforeCursor: null,
      })
    })

    expect(await screen.findByText('Loaded needle')).toBeInTheDocument()
    expect(await screen.findByTestId('conversation-find-input')).toHaveValue('needle')
    await waitFor(() => {
      expect(screen.getByTestId('conversation-find-count')).toHaveTextContent('1 / 1')
    })
  })

  it('keeps find available in the empty starter and blocks it behind an open template chooser', async () => {
    const primary = getPlatform() === 'mac' ? { metaKey: true } : { ctrlKey: true }
    const renderStarter = () => <div>Starter templates</div>
    const first = render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="find-empty-starter"
        sendEphemeral={false}
        active
        searchActive
        renderStarter={renderStarter}
        starterOpen={false}
      />
    )
    expect(await screen.findByText('Starter templates')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'f', ...primary })
    expect(await screen.findByTestId('conversation-find-input')).toBeInTheDocument()
    first.unmount()

    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="find-template-chooser"
        sendEphemeral={false}
        active
        searchActive
        renderStarter={renderStarter}
        starterOpen
      />
    )
    expect(await screen.findByText('Starter templates')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'f', ...primary })
    expect(screen.queryByTestId('conversation-find-input')).not.toBeInTheDocument()
  })

  it('loads earlier pages, keeps messages on failure and retries the same cursor', async () => {
    const olderTurn: RuntimeConversationTurn = {
      id: 'older-turn',
      status: 'done',
      items: [
        {
          id: 'older',
          type: 'user_message',
          message: {
            id: 'older',
            role: 'user',
            content: 'Earlier question',
            status: 'done',
            createdAt: '',
          },
        },
      ],
    }
    mocks.conversationMessages = [
      {
        id: 'latest',
        role: 'assistant',
        content: 'Latest reply',
        status: 'done',
        createdAt: '',
      },
    ]
    mocks.loadedTranscriptRanges = [{ start: 2, end: 4 }]
    mocks.loadRuntimeTranscriptForPane
      .mockResolvedValueOnce({ messages: [], turns: [], beforeCursor: 'older-page' })
      .mockRejectedValueOnce(new Error('Transfer interrupted'))
      .mockImplementationOnce(async () => {
        const transcript = { messages: [], turns: [olderTurn], beforeCursor: null }
        // The shared loader publishes canonical turns before resolving the page.
        mocks.loadedTranscriptRanges = [{ start: 0, end: 4 }]
        mocks.conversationMessages = [
          ...transcript.turns.flatMap(turn =>
            turn.items.flatMap(item => (item.type === 'user_message' ? [item.message] : []))
          ),
          ...mocks.conversationMessages,
        ]
        return transcript
      })
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="paged-history"
        sendEphemeral={false}
      />
    )
    await userEvent.click(await screen.findByTestId('mock-load-older'))
    expect(screen.getByTestId('mock-message-list')).toHaveAttribute(
      'data-loaded-transcript-ranges',
      '[{"start":2,"end":4}]'
    )
    expect(await screen.findByTestId('mock-retry-history')).toHaveTextContent(
      zhCommon.workbench.runtime_task_load_failed
    )
    expect(screen.getByText('Latest reply')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('mock-retry-history'))
    expect(await screen.findByText('Earlier question')).toBeInTheDocument()
    expect(screen.getByTestId('mock-message-list')).toHaveAttribute(
      'data-loaded-transcript-ranges',
      '[{"start":0,"end":4}]'
    )
    expect(screen.queryByTestId('mock-load-older')).not.toBeInTheDocument()
    expect(screen.queryByTestId('mock-retry-history')).not.toBeInTheDocument()
    expect(mocks.loadRuntimeTranscriptForPane).toHaveBeenLastCalledWith(address, {
      limit: 5,
      beforeCursor: 'older-page',
    })
    expect(mocks.loadRuntimeTranscriptForPane.mock.calls.slice(1)).toEqual([
      [address, { limit: 5, beforeCursor: 'older-page' }],
      [address, { limit: 5, beforeCursor: 'older-page' }],
    ])
  })

  it('retains cached messages and retries an initial load failure without a page cursor', async () => {
    mocks.conversationMessages = [
      {
        id: 'cached',
        role: 'assistant',
        content: 'Cached reply',
        status: 'done',
        createdAt: '',
      },
    ]
    mocks.loadRuntimeTranscriptForPane
      .mockRejectedValueOnce(new Error('Initial transfer interrupted'))
      .mockResolvedValueOnce({ messages: [], turns: [], beforeCursor: 'older-page' })
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="cached-history"
        sendEphemeral={false}
      />
    )
    expect(await screen.findByTestId('mock-retry-history')).toHaveTextContent(
      zhCommon.workbench.runtime_task_load_failed
    )
    expect(screen.getByText('Cached reply')).toBeInTheDocument()
    expect(screen.queryByTestId('mock-load-older')).not.toBeInTheDocument()
    await userEvent.click(screen.getByTestId('mock-retry-history'))
    expect(await screen.findByTestId('mock-load-older')).toBeInTheDocument()
    expect(screen.getByText('Cached reply')).toBeInTheDocument()
    expect(screen.queryByTestId('mock-retry-history')).not.toBeInTheDocument()
    expect(mocks.loadRuntimeTranscriptForPane.mock.calls).toEqual([[address], [address]])
  })

  it('shows a history error instead of an empty conversation and retries the bound address', async () => {
    const address = {
      deviceId: 'admin-cloud',
      taskId: 'bound-session',
      projectSession: { projectId: 'p', issueId: 'i' },
    }
    mocks.loadRuntimeTranscriptForPane.mockRejectedValueOnce(new Error('Original executor offline'))
    mocks.loadRuntimeTranscriptForPane.mockResolvedValue({
      messages: [],
      turns: [],
      running: false,
    })
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="failed-history"
        sendEphemeral={false}
        emptyStateText="Actually empty"
      />
    )
    expect(screen.getByTestId('temporary-conversation-loading')).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        zhCommon.workbench.runtime_task_load_failed
      )
    )
    expect(screen.queryByText('Actually empty')).not.toBeInTheDocument()
    await userEvent.click(screen.getByTestId('temporary-conversation-retry'))
    await waitFor(() => expect(screen.getByText('Actually empty')).toBeInTheDocument())
    expect(mocks.loadRuntimeTranscriptForPane).toHaveBeenLastCalledWith(address)
  })

  it.each([
    {
      locale: 'zh-CN',
      title: '暂时无法加载会话',
      detail: zhCommon.operation_errors.device,
      retry: '重试',
      latest: '最近一条',
    },
    {
      locale: 'en',
      title: 'Conversation is temporarily unavailable',
      detail: enCommon.operation_errors.device,
      retry: 'Retry',
      latest: 'Latest turn',
    },
  ])(
    'localizes the offline conversation and recovery controls in $locale',
    async ({ locale, title, detail, retry, latest }) => {
      const i18n = createInstance()
      await i18n.init({
        lng: locale,
        resources: { en: { common: enCommon }, 'zh-CN': { common: zhCommon } },
        defaultNS: 'common',
        interpolation: { escapeValue: false },
      })
      const offlineError = "device_offline: Device 'app-record-148' is offline"
      mocks.loadRuntimeTranscriptForPane.mockRejectedValueOnce(new Error(offlineError))
      const restore = vi.fn()
      render(
        <I18nextProvider i18n={i18n}>
          <TemporaryChatPanel
            currentProject={null}
            source={address}
            initialAddress={address}
            instanceId={`offline-${locale}`}
            sendEphemeral={false}
            expanded
            onRestoreConversation={restore}
          />
        </I18nextProvider>
      )
      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent(title)
      expect(alert).toHaveTextContent(detail)
      expect(alert).not.toHaveTextContent('activity.')
      expect(alert).not.toHaveTextContent(offlineError)
      expect(screen.getByTestId('temporary-conversation-retry')).toHaveTextContent(retry)
      await userEvent.click(screen.getByRole('button', { name: latest }))
      expect(restore).toHaveBeenCalledOnce()
      await userEvent.click(screen.getByRole('button', { name: retry }))
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
      expect(mocks.loadRuntimeTranscriptForPane).toHaveBeenLastCalledWith(address)
    }
  )

  it('owns its plugin guide independently from the main workbench', async () => {
    const address = { deviceId: 'device-1', taskId: 'side-trial-task' }
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="side-trial"
        initialAddress={address}
        sendEphemeral={false}
      />
    )
    expect(screen.getByTestId('mock-composer')).not.toHaveAttribute('data-trial-plugin')
    await userEvent.click(screen.getByTestId('mock-select-plugin'))
    expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-trial-plugin', 'Side PDF')
    await userEvent.click(screen.getByTestId('mock-dismiss-plugin'))
    expect(screen.getByTestId('mock-composer')).not.toHaveAttribute('data-trial-plugin')
  })

  it.each([false, true])(
    'preserves a turn only if it started during the read (%s)',
    async startedDuringRead => {
      mocks.lifecycleSnapshot = {
        derived: {
          isRunning: true,
          isTurnActive: !startedDuringRead,
        },
      }
      mocks.loadRuntimeTranscriptForPane.mockImplementationOnce(async () => {
        if (startedDuringRead)
          mocks.lifecycleSnapshot = {
            derived: { isRunning: true, isTurnActive: true },
          }
        return { running: false, messages: [], turns: [] }
      })

      render(
        <TemporaryChatPanel
          currentProject={null}
          source={address}
          instanceId="settled-task"
          initialAddress={address}
          sendEphemeral={false}
        />
      )

      await waitFor(() => expect(mocks.syncTranscript).toHaveBeenCalledTimes(1))
      expect(mocks.syncTranscript).toHaveBeenCalledWith(
        address,
        expect.objectContaining({ running: false }),
        { preserveActiveTurn: startedDuringRead }
      )
    }
  )

  it('uses the same optimistic user message when creating a formal task', async () => {
    mocks.createTask.mockImplementation(async (_message, options) => {
      options.onRuntimeTaskOptimisticOpen(address)
      return address
    })

    render(
      <TemporaryChatPanel
        currentProject={null}
        source={null}
        instanceId="sidebar-test"
        createTask={mocks.createTask}
      />
    )

    await userEvent.click(screen.getByTestId('mock-send'))

    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledTimes(1))
    expect(mocks.createTask).toHaveBeenCalledWith(
      '发送附件',
      expect.objectContaining({
        optimisticUserMessage: expect.objectContaining({
          id: expect.stringMatching(/^queued-side-chat-/),
          role: 'user',
          content: '发送附件',
        }),
      })
    )
    expect(mocks.loadRuntimeTranscriptForPane).not.toHaveBeenCalled()
  })

  it.each(['formal', 'temporary'] as const)(
    'passes conversation references to the first turn of a %s task',
    async kind => {
      const create = kind === 'formal' ? mocks.createTask : mocks.createTemporaryRuntimeTask
      create.mockResolvedValueOnce(address)
      const source = { deviceId: 'source-device', taskId: 'source-task' }
      const mention = createConversationMentionReference('Referenced task', source)

      render(
        <TemporaryChatPanel
          autoSubmitInitialInput
          currentProject={null}
          source={source}
          instanceId="reference-task"
          initialInput={mention}
          createTask={kind === 'formal' ? mocks.createTask : undefined}
        />
      )

      await waitFor(() => expect(create).toHaveBeenCalledTimes(1))
      const [message, options] = create.mock.lastCall!
      expect(message).toBe(mention)
      const context = options.additionalContext.referencedConversations
      expect(context.kind).toBe('application')
      const reference = context.value.match(/reference:[0-9a-f]{12}:1/)?.[0]
      expect(reference).toBeDefined()
      expect(context.addresses).toEqual({ [reference!]: [source.deviceId, source.taskId] })
    }
  )

  it.each([
    ['owning runtime', 'cloud-native-project', false],
    ['directory listing', undefined, false],
    ['saved directory reference', undefined, true],
  ] as const)(
    'passes the selected project from a %s on an assistant turn',
    async (_source, ownerProjectKey, savedReference) => {
      mocks.activeModelSelection = {
        modelName: 'assistant-model',
        modelType: 'public',
        options: {},
      }
      const deviceId = 'cloud-device'
      const workspacePath = '/home/cloud/Shared'
      const displayKey = `${deviceId}:${workspacePath}`
      const catalog = createAssistantExecutionMentionReader()(
        [{ device_id: deviceId, name: 'Cloud', device_type: 'cloud', status: 'online' }],
        [
          {
            project: { key: displayKey, name: 'Shared', ownerProjectKey },
            deviceWorkspaces: [{ deviceId, workspacePath, available: true, tasks: [] }],
          },
        ]
      )
      const [project] = catalog.projects('shared', 1)
      const target = {
        deviceId,
        projectKey: project.projectKey,
        workspacePath: project.workspacePath,
        nativeProjectKey: savedReference ? displayKey : project.nativeProjectKey,
      }
      const reference = `[$Shared · Cloud](wework-project://${encodeURIComponent(JSON.stringify(target))})`
      const message = `${reference} 创建任务`
      render(
        <TemporaryChatPanel
          currentProject={null}
          source={address}
          initialAddress={address}
          instanceId="assistant-execution-reference"
          isAssistantView
          nativeConversation
          autoSubmitInitialInput
          initialInput={message}
        />
      )

      await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
      const [request] = mocks.sendRuntimePaneMessage.mock.lastCall!
      expect(request.address).toMatchObject({ deviceId: address.deviceId, taskId: address.taskId })
      expect(request.message).toBe(message)
      const selection = request.additionalContext.selectedExecutionTargets
      expect(selection.kind).toBe('application')
      expect(JSON.parse(selection.value.split('\n').at(-1))).toEqual([
        {
          kind: 'project',
          deviceId: target.deviceId,
          ...(ownerProjectKey ? { projectKey: ownerProjectKey } : {}),
          workspacePath,
        },
      ])
    }
  )

  it('creates a new formal task with the submitted text as its initial goal', async () => {
    mocks.createTask.mockImplementation(async (_message, options) => {
      options.onRuntimeTaskOptimisticOpen(address)
      return address
    })

    render(
      <TemporaryChatPanel
        allowInitialGoal
        currentProject={null}
        source={null}
        instanceId="goal-task"
        createTask={mocks.createTask}
      />
    )

    await userEvent.click(screen.getByTestId('set-goal-button'))
    expect(screen.getByTestId('goal-draft-pill')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('mock-send'))

    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledTimes(1))
    expect(mocks.createTask).toHaveBeenCalledWith(
      '发送附件',
      expect.objectContaining({
        initialGoal: {
          objective: '发送附件',
          status: 'active',
          tokenBudget: null,
        },
      })
    )
    expect(screen.queryByTestId('goal-draft-pill')).not.toBeInTheDocument()
  })

  it.each(['picker', 'profile'] as const)('confirmed ACP switch via %s', async source => {
    const user = userEvent.setup({ skipHover: true })
    const i18n = createInstance()
    await i18n.init({
      lng: 'en',
      resources: { en: { common: enCommon } },
      defaultNS: 'common',
      interpolation: { escapeValue: false },
    })
    const previous = {
      ...address,
      runtime: source === 'profile' ? 'codex' : 'acp',
      ...(source === 'profile' ? { threadId: 'primary-codex-thread' } : {}),
      taskId: 'existing-assistant-task',
    }
    const replacement = { ...previous, runtime: 'acp', taskId: 'replacement-assistant-task' }
    const model = (id: string): UnifiedModel => ({
      name: id,
      type: 'runtime',
      provider: 'local',
      runtime: { family: 'acp' },
      config: { providerInstanceId: id, nativeModelId: 'native' },
    })
    const original: UnifiedModel =
      source === 'profile'
        ? {
            name: 'codex-model',
            type: 'runtime',
            provider: 'local',
            runtime: { family: 'codex' },
          }
        : model('original-acp')
    const selected = model('replacement-acp')
    const onAddressChange = vi.fn()
    mocks.realComposer = true
    mocks.useActualModelExecutionFields = true
    mocks.runtimeModels = [original, selected]
    mocks.activeModelSelection = {
      modelName: original.name,
      modelType: 'runtime',
      options: source === 'profile' ? {} : { providerInstanceId: original.name },
    }
    mocks.createTask.mockResolvedValueOnce(false).mockResolvedValueOnce(replacement)
    function Conversation() {
      const [current, setCurrent] = useState<UnifiedModel | null>(
        source === 'profile' ? selected : original
      )
      return (
        <I18nextProvider i18n={i18n}>
          <TemporaryChatPanel
            nativeConversation
            allowExecutionToolSwitch
            showModelSelector={source === 'picker'}
            currentProject={null}
            source={null}
            instanceId="acp-identity-switch"
            initialAddress={previous}
            initialInput="Keep this draft during the switch"
            createTask={mocks.createTask}
            onAddressChange={onAddressChange}
            modelControls={{
              models: [original, selected],
              selectedModel: current,
              selectedModelOptions: {},
              loading: false,
              setSelectedModel: setCurrent,
              setSelectedModelAndOptions: setCurrent,
              setSelectedModelOption: vi.fn(),
            }}
          />
        </I18nextProvider>
      )
    }
    render(<Conversation />)
    if (source === 'profile') {
      expect(screen.queryByTestId('model-selector-button')).not.toBeInTheDocument()
      expect(screen.getByTestId('send-message-button')).toBeDisabled()
      await user.click(await screen.findByTestId('stand-in-conversation-new-session'))
      await user.click(screen.getByTestId('stand-in-conversation-confirm-new-session'))
    } else {
      await user.click(screen.getByTestId('model-selector-button'))
      const advanced = screen.queryByTestId('model-advanced-toggle')
      if (advanced) await user.click(advanced)
      await user.click(await screen.findByTestId(`model-option-${selected.name}`))
      await user.click(screen.getByTestId('model-switch-warning-confirm-button'))
    }
    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(mocks.createTask).toHaveBeenCalledOnce())
    expect(screen.getByTestId('chat-message-input')).toHaveTextContent(
      'Keep this draft during the switch'
    )
    expect(onAddressChange).not.toHaveBeenCalledWith(replacement)
    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(onAddressChange).toHaveBeenLastCalledWith(replacement))
    expect(mocks.createTask).toHaveBeenLastCalledWith(
      'Keep this draft during the switch',
      expect.objectContaining({
        replaceConversation: previous,
        executionModel: expect.objectContaining({
          modelOptions: expect.objectContaining({ providerInstanceId: selected.name }),
        }),
      })
    )
    expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
  })

  it.each([
    { existing: true, target: 'cloud', role: 'primary', assistantTransport: true, busy: true },
    { existing: true, target: 'custom', role: 'role-sales', assistantTransport: true },
    { existing: false, target: 'cloud', role: 'primary' },
    { existing: true, target: 'cloud', role: 'primary', threadRouting: true },
    { existing: true, target: 'custom', role: 'role-sales', threadRouting: true },
    { existing: true, target: 'cloud', role: 'primary' },
    { existing: false, target: 'custom', role: 'role-sales' },
    { existing: true, target: 'custom', role: 'role-sales' },
    { existing: true, target: 'cloud', role: 'primary', busy: true },
    { existing: true, target: 'cloud', role: 'primary', globalCatalogEmpty: true },
    { existing: true, target: 'cloud', role: 'primary', oldModelRemoved: true },
    { existing: true, target: 'cloud', role: 'primary', localCatalogFailed: true },
    { existing: true, target: 'cloud', role: 'primary', legacyProvider: true, retry: true },
    {
      existing: true,
      target: 'cloud',
      role: 'primary',
      legacyProvider: true,
      retry: true,
      hideProcessing: true,
    },
    { existing: true, target: 'official', role: 'primary', providerFailure: true },
    {
      existing: true,
      target: 'official',
      role: 'primary',
      providerFailure: true,
      profileModelOnly: true,
    },
    { existing: true, target: 'custom', role: 'primary', profileModelOnly: true },
    { existing: true, target: 'official', role: 'primary', providerPending: true },
    { existing: true, target: 'cloud', role: 'primary', revertBeforeSend: true },
    {
      existing: true,
      target: 'cloud',
      role: 'primary',
      providerPending: true,
      changeTargetRoundtrip: true,
    },
  ])(
    'sends the $role chat with a $target model across providers (profileOnly=$profileModelOnly, existing=$existing, busy=$busy, empty=$globalCatalogEmpty, removed=$oldModelRemoved, catalogFailed=$localCatalogFailed, legacy=$legacyProvider, retry=$retry, processingHidden=$hideProcessing, pending=$providerPending, reverted=$revertBeforeSend, roundtrip=$changeTargetRoundtrip)',
    async ({
      existing,
      target,
      role,
      threadRouting = false,
      busy = false,
      globalCatalogEmpty = false,
      oldModelRemoved = false,
      localCatalogFailed = false,
      legacyProvider = false,
      retry = false,
      hideProcessing = false,
      providerFailure = false,
      profileModelOnly = false,
      providerPending = false,
      revertBeforeSend = false,
      changeTargetRoundtrip = false,
      assistantTransport = false,
    }) => {
      const user = userEvent.setup({ skipHover: true })
      // Follow-up text is fixture data; preserve typing's insertion into the current draft.
      async function fillFollowupDraft(text: string) {
        const editor = screen.getByTestId('chat-message-input') as HTMLElement & { value: string }
        await user.click(editor)
        const previousValue = editor.value
        const selection = editor.ownerDocument.getSelection()
        const range = selection?.getRangeAt(0)
        expect(range).toBeDefined()
        const prefix = range!.cloneRange()
        prefix.selectNodeContents(editor)
        prefix.setEnd(range!.startContainer, range!.startOffset)
        const start = prefix.toString().length
        prefix.setEnd(range!.endContainer, range!.endOffset)
        const end = prefix.toString().length
        const expectedValue = previousValue.slice(0, start) + text + previousValue.slice(end)
        await user.paste(text)
        expect(editor, JSON.stringify({ previousValue, start, end, text })).toHaveValue(
          expectedValue
        )
      }
      const assistantSend = vi.fn(async () => ({ sent: true }))
      mocks.realComposer = true
      mocks.busy = busy
      mocks.busySendError = busy
      if (busy) {
        mocks.sendRuntimePaneMessage.mockImplementation(async (_request, options) => {
          options.onError('Runtime task is already running')
          return false
        })
      }
      mocks.useActualModelExecutionFields = true
      const official: UnifiedModel = {
        name: oldModelRemoved ? 'gpt-5.5' : 'gpt-6.1-sol',
        type: 'runtime',
        provider: 'local',
        config: { weworkModelKind: 'codex-official', codexProviderId: 'openai' },
      }
      const cloud: UnifiedModel = {
        name: 'temporary-cloud',
        modelId: 'cloud-upstream',
        type: 'public',
        provider: 'openai',
        namespace: 'default',
        resourceUserId: 7,
        config: { protocol: 'openai-responses' },
      }
      const native = {
        runtime: 'codex' as const,
        provider: 'openai',
        model_id: official.name,
        label: 'ChatGPT Sol',
        is_default: true,
      }
      const profile: WorkspaceStandInSettings = {
        executionDeviceId: address.deviceId,
        enabled: true,
        prompt: '',
        version: 1,
        model:
          profileModelOnly && target === 'custom'
            ? { ...native, provider: 'company', model_id: 'company-codex' }
            : native,
        modelOptions: { reasoning: 'high' },
      }
      const before = structuredClone(profile)
      const services = {
        standInApi: {
          catalog: vi.fn(async () => {
            if (localCatalogFailed) throw new Error('Local catalog unavailable')
            return {
              models: [
                ...(oldModelRemoved ? [] : [native]),
                {
                  ...native,
                  provider: 'company',
                  model_id: 'company-codex',
                  label: 'Company Codex',
                  is_default: false,
                },
              ],
            }
          }),
        },
        modelApi: { listModels: vi.fn(async () => ({ data: [cloud] })) },
      } as unknown as WorkbenchServices
      const taskAddress = {
        ...address,
        taskId: `stand-in-chat-7-${role}`,
        threadId: 'original-thread',
        ...(threadRouting ? { runtimeHandle: { modelProviderRouting: 'thread' } } : {}),
      }
      mocks.runtimeModels = [
        official,
        cloud,
        {
          name: 'company-codex',
          type: 'runtime',
          provider: 'local',
          config: { weworkModelKind: 'codex-provider', codexProviderId: 'company' },
        },
      ]
      if (globalCatalogEmpty || localCatalogFailed) mocks.runtimeModels = []
      if (oldModelRemoved) {
        mocks.runtimeModels = mocks.runtimeModels.filter(model => model !== official)
      }
      mocks.activeModelSelection = {
        modelName: official.name,
        modelType: 'runtime',
        options: localCatalogFailed
          ? { runnerModelProvider: 'openai' }
          : { codexProviderId: 'openai' },
      }
      if (legacyProvider) {
        mocks.activeModelSelection = null
        mocks.readTask.mockResolvedValue({
          success: true,
          task: {
            ...taskAddress,
            runtimeHandle: {
              activeModelProvider: { threadId: taskAddress.threadId, provider: 'openai' },
            },
          },
        })
      }
      if (providerFailure) {
        mocks.activeModelSelection = null
        mocks.readTask.mockRejectedValue(new Error('thread not found'))
      }
      let releaseProviderRead: (() => void) | undefined
      const providerReads: Array<() => void> = []
      if (providerPending) {
        mocks.activeModelSelection = null
        mocks.readTask.mockImplementation(
          () =>
            new Promise(resolve => {
              let released = false
              releaseProviderRead = () => {
                if (released) return
                released = true
                resolve({
                  success: true,
                  task: {
                    ...taskAddress,
                    runtimeHandle: {
                      activeModelProvider: {
                        threadId: taskAddress.threadId,
                        provider: changeTargetRoundtrip ? 'router' : 'openai',
                      },
                    },
                  },
                })
              }
              providerReads.push(releaseProviderRead)
            })
        )
      }
      if (retry && hideProcessing) {
        mocks.conversationTurns = [
          {
            id: 'failed-turn',
            status: 'failed',
            error: 'Provider failed',
            items: [
              { id: 'ack', type: 'assistant_text', content: 'Received', createdAt: '' },
              {
                id: 'progress',
                type: 'assistant_text',
                content: 'Completed progress',
                createdAt: '',
              },
            ],
          },
        ]
        mocks.conversationMessages = projectRuntimeConversationTurns(mocks.conversationTurns)
      } else if (retry)
        mocks.conversationMessages = [
          {
            id: 'failed-turn',
            role: 'assistant',
            content: 'Provider failed',
            status: 'failed',
            createdAt: '2026-09-10T00:00:00Z',
          },
        ]
      mocks.createTask.mockResolvedValue(taskAddress)
      const i18n = createInstance()
      function Conversation() {
        const controls = useStandInConversationModel(services, profile)
        return (
          <I18nextProvider i18n={i18n}>
            <WorkbenchContext.Provider
              value={
                {
                  state: { user: { preferences: { follow_up_behavior: 'guide' } } },
                } as WorkbenchContextValue
              }
            >
              <TemporaryChatPanel
                nativeConversation
                assistantSend={assistantTransport ? assistantSend : undefined}
                hideProcessing={hideProcessing}
                showModelSelector={!profileModelOnly}
                currentProject={null}
                source={null}
                instanceId={`switch-${role}-${existing}`}
                initialAddress={existing ? taskAddress : null}
                initialInput="Keep this stand-in draft"
                createTask={mocks.createTask}
                modelControls={controls}
              />
            </WorkbenchContext.Provider>
          </I18nextProvider>
        )
      }
      let completeBody!: () => void
      const bodyFinished = new Promise<void>(resolve => {
        completeBody = resolve
      })
      pendingModelBody = bodyFinished
      // A timeout does not cancel user-event. Join the body before the next case mounts.
      onTestFinished(() => bodyFinished)
      let view: ReturnType<typeof render> | undefined
      try {
        await i18n.init({
          lng: 'en',
          resources: { en: { common: enCommon } },
          defaultNS: 'common',
          interpolation: { escapeValue: false },
        })
        view = render(<Conversation />)
        await waitFor(() => expect(services.standInApi.catalog).toHaveBeenCalled())
        if (profileModelOnly) {
          const recover = await screen.findByTestId('stand-in-conversation-new-session')
          expect(screen.queryByTestId('model-selector-button')).not.toBeInTheDocument()
          expect(screen.getByTestId('send-message-button')).toBeDisabled()
          await user.click(recover)
          await user.click(screen.getByTestId('stand-in-conversation-cancel-new-session'))
          expect(screen.getByTestId('send-message-button')).toBeDisabled()
          expect(screen.getByTestId('chat-message-input')).toHaveTextContent(
            'Keep this stand-in draft'
          )
          await user.click(recover)
          await user.click(screen.getByTestId('stand-in-conversation-confirm-new-session'))
          expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
          await user.click(screen.getByTestId('send-message-button'))
          await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
          expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).toEqual(
            expect.objectContaining({
              startNewSession: true,
              expectedThreadId: taskAddress.threadId,
            })
          )
          return
        }
        if (oldModelRemoved || localCatalogFailed || providerFailure || providerPending) {
          await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeDisabled())
          expect(screen.getByTestId('model-selector-button')).toBeEnabled()
        } else {
          await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
        }
        const modelName =
          target === 'cloud' ? cloud.name : target === 'official' ? official.name : 'company-codex'
        await selectModelOption(modelName)
        if (existing) {
          expect(screen.getByTestId('model-switch-warning-dialog')).toHaveTextContent(
            threadRouting
              ? 'The new model will be used for the next message.'
              : 'Your next message will start a new session here.'
          )
          if (
            (target === 'cloud' || providerFailure || providerPending) &&
            !busy &&
            !oldModelRemoved &&
            !localCatalogFailed
          ) {
            await user.click(screen.getByTestId('model-switch-warning-cancel-button'))
            expect(screen.getByTestId('model-selector-button')).toHaveTextContent('ChatGPT Sol')
            expect(mocks.continueInNewConversation).not.toHaveBeenCalled()
            if (providerFailure || providerPending)
              expect(screen.getByTestId('send-message-button')).toBeDisabled()
            await selectModelOption(modelName)
          }
          if (providerPending && !changeTargetRoundtrip) {
            expect(releaseProviderRead).toBeTypeOf('function')
            expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
            await act(async () => releaseProviderRead?.())
            expect(screen.getByTestId('send-message-button')).toBeEnabled()
            expect(screen.getByTestId('model-switch-warning-dialog')).toHaveTextContent(
              'Your next message will start a new session here.'
            )
          }
          await user.click(screen.getByTestId('model-switch-warning-confirm-button'))
        }
        if (changeTargetRoundtrip) {
          expect(releaseProviderRead).toBeTypeOf('function')
          await act(async () => releaseProviderRead?.())
          for (const name of ['company-codex', cloud.name]) {
            await selectModelOption(name)
            expect(screen.queryByTestId('model-switch-warning-dialog')).not.toBeInTheDocument()
            await user.keyboard('{Escape}')
          }
        }
        expect(screen.queryByTestId('model-switch-warning-dialog')).not.toBeInTheDocument()
        await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
        expect(screen.getByTestId('chat-message-input')).toHaveTextContent(
          'Keep this stand-in draft'
        )
        if (revertBeforeSend) {
          await selectModelOption(official.name)
          expect(screen.queryByTestId('model-switch-warning-dialog')).not.toBeInTheDocument()
        }
        if (screen.queryByTestId('model-selector-menu')) await user.keyboard('{Escape}')
        expect(screen.queryByTestId('model-selector-menu')).not.toBeInTheDocument()
        await user.click(screen.getByTestId(retry ? 'mock-retry' : 'send-message-button'))
        const executionTarget = revertBeforeSend ? 'official' : target
        const execution = {
          modelId: revertBeforeSend ? official.name : modelName,
          modelType: executionTarget === 'cloud' ? 'public' : 'runtime',
          modelOptions: expect.objectContaining(
            executionTarget === 'cloud'
              ? { weworkCloudModelResourceUserId: '7', weworkCloudModelNamespace: 'default' }
              : { codexProviderId: executionTarget === 'official' ? 'openai' : 'company' }
          ),
        }
        if (assistantTransport) {
          await waitFor(() => expect(assistantSend).toHaveBeenCalledOnce())
          expect(assistantSend).toHaveBeenCalledWith(
            expect.objectContaining({
              message: 'Keep this stand-in draft',
              interruptWhenBusy: false,
              runtimeOptions: expect.objectContaining({
                ...execution,
                startNewSession: true,
                expectedThreadId: taskAddress.threadId,
              }),
            })
          )
          expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
          expect(mocks.interruptAndSendRuntimePaneMessage).not.toHaveBeenCalled()
        } else if (existing) {
          await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
          expect(mocks.sendRuntimePaneMessage).toHaveBeenLastCalledWith(
            expect.objectContaining({
              address: taskAddress,
              message: retry
                ? expect.stringContaining(RUNTIME_RETRY_CONTINUATION_PROMPT)
                : 'Keep this stand-in draft',
              ...execution,
              ...(!threadRouting && !revertBeforeSend && !changeTargetRoundtrip
                ? { startNewSession: true, expectedThreadId: taskAddress.threadId }
                : {}),
            }),
            expect.any(Object)
          )
          if (busy) {
            expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).toMatchObject({
              startNewSession: true,
              expectedThreadId: taskAddress.threadId,
              queueIfBusy: true,
            })
            expect(mocks.sendRuntimePaneGuidance).not.toHaveBeenCalled()
            expect(mocks.interruptAndSendRuntimePaneMessage).not.toHaveBeenCalled()
          }
          if (threadRouting || revertBeforeSend || changeTargetRoundtrip) {
            expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).not.toHaveProperty(
              'startNewSession'
            )
            expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).not.toHaveProperty(
              'expectedThreadId'
            )
          }
          if (retry) {
            const message = mocks.sendRuntimePaneMessage.mock.lastCall?.[0].message
            expect(message?.startsWith(`${RUNTIME_RETRY_CONTINUATION_PROMPT}\n\n`)).toBe(true)
            expect(message).toContain('wework_stand_in read_task')
            expect(message).toContain(
              `read_task(${JSON.stringify({ taskId: taskAddress.taskId })})`
            )
            expect(message).toContain('beforeCursor')
            expect(message).toContain('messageContentCursor')
            expect(message).toContain('do not guess the request or bypass the denial')
          }
        } else {
          await waitFor(() => expect(mocks.createTask).toHaveBeenCalledOnce())
          expect(mocks.createTask).toHaveBeenCalledWith(
            'Keep this stand-in draft',
            expect.objectContaining({ executionModel: expect.objectContaining(execution) })
          )
          expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
        }
        expect(mocks.continueInNewConversation).not.toHaveBeenCalled()
        expect(mocks.setGlobalModel).not.toHaveBeenCalled()
        expect(mocks.sendRuntimePaneGuidance).not.toHaveBeenCalled()
        expect(profile).toEqual(before)
        if (providerFailure || (providerPending && !changeTargetRoundtrip)) {
          mocks.lifecycleSnapshot = {
            task: {
              threadId: 'recovered-thread',
              modelSelection: {
                modelName,
                modelType: 'runtime',
                options: { codexProviderId: 'openai' },
              },
            },
            derived: { isRunning: false, isTurnActive: false },
          }
          view.rerender(<Conversation />)
          await fillFollowupDraft('Continue recovered session')
          await user.click(screen.getByTestId('send-message-button'))
          await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(2))
          expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).not.toHaveProperty(
            'startNewSession'
          )
        }
        if (busy && !assistantTransport) {
          expect(screen.getByTestId('chat-message-input')).toHaveTextContent('')
          expect(screen.getByTestId('conversation-queue-panel')).toHaveTextContent(
            'Keep this stand-in draft'
          )
          const originalRequest = mocks.sendRuntimePaneMessage.mock.calls[0][0]
          mocks.busy = false
          mocks.busySendError = false
          mocks.sendRuntimePaneMessage.mockResolvedValue(true)
          mocks.lifecycleSnapshot = {
            turn: { id: null },
            derived: { isRunning: false, isTurnActive: false },
          }
          view.rerender(<Conversation />)
          await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(2))
          expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).toEqual(originalRequest)
          await waitFor(() =>
            expect(screen.queryByTestId('conversation-queue-panel')).not.toBeInTheDocument()
          )
        } else if (assistantTransport) {
          expect(screen.getByTestId('chat-message-input')).toHaveTextContent('')
        } else if (
          existing &&
          target === 'cloud' &&
          !oldModelRemoved &&
          !localCatalogFailed &&
          !revertBeforeSend &&
          !changeTargetRoundtrip &&
          !retry
        ) {
          // Runtime owns the latest thread even while the parent's address is unchanged.
          mocks.lifecycleSnapshot = {
            task: {
              threadId: threadRouting ? 'original-thread' : 'new-cloud-thread',
              modelSelection: { modelName, modelType: 'public' },
            },
            derived: { isRunning: false, isTurnActive: false },
          }
          view.rerender(<Conversation />)
          await fillFollowupDraft('Continue here')
          await user.click(screen.getByTestId('send-message-button'))
          await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(2))
          expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).not.toHaveProperty(
            'startNewSession'
          )
          await selectModelOption(official.name)
          await user.click(screen.getByTestId('model-switch-warning-confirm-button'))
          await fillFollowupDraft('Use ChatGPT again')
          await user.click(screen.getByTestId('send-message-button'))
          await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(3))
          expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).toMatchObject({
            modelId: official.name,
            ...(threadRouting
              ? {}
              : { startNewSession: true, expectedThreadId: 'new-cloud-thread' }),
          })
          if (threadRouting) {
            expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).not.toHaveProperty(
              'startNewSession'
            )
            expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).not.toHaveProperty(
              'expectedThreadId'
            )
            expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0].address.threadId).toBe(
              'original-thread'
            )
          }
          expect(profile).toEqual(before)
          expect(mocks.continueInNewConversation).not.toHaveBeenCalled()
          expect(mocks.setGlobalModel).not.toHaveBeenCalled()
        }
      } finally {
        try {
          view?.unmount()
          await act(async () => providerReads.forEach(release => release()))
        } finally {
          completeBody()
          pendingModelBody = undefined
        }
      }
    }
  )

  it.each([
    ['loading', 'en'],
    ['loading', 'zh-CN'],
    ['unavailable', 'en'],
    ['unsupported', 'en'],
  ] as const)(
    'blocks retry while the stand-in model is %s in %s and recovers with a ready model',
    async (state, language) => {
      const i18n = createInstance()
      const common = language === 'en' ? enCommon : zhCommon
      await i18n.init({
        lng: language,
        resources: { [language]: { common } },
        defaultNS: 'common',
        interpolation: { escapeValue: false },
      })
      mocks.conversationMessages = [
        {
          id: 'failed',
          role: 'assistant',
          content: '',
          status: 'failed',
          createdAt: '2026-09-10T00:00:00Z',
        },
      ]
      const controls: ConversationModelControls = {
        models: [],
        selectedModel: { name: 'saved', type: 'runtime' },
        selectedModelOptions: {},
        loading: state === 'loading',
        unavailable: state !== 'loading',
        unavailableReason: state === 'unsupported' ? 'conversation_runtime_unsupported' : undefined,
        setSelectedModel: vi.fn(),
        setSelectedModelAndOptions: vi.fn(),
        setSelectedModelOption: vi.fn(),
      }
      const panel = (modelControls: ConversationModelControls) => (
        <I18nextProvider i18n={i18n}>
          <TemporaryChatPanel
            nativeConversation
            currentProject={null}
            source={null}
            instanceId="retry-model-readiness"
            initialAddress={address}
            modelControls={modelControls}
          />
        </I18nextProvider>
      )
      const view = render(panel(controls))
      await userEvent.click(screen.getByTestId('mock-retry'))
      expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
      expect(screen.getByTestId('mock-model-selector')).toBeEnabled()
      if (state === 'loading') {
        expect(screen.getByTestId('mock-error')).toHaveTextContent(
          common.standIn.errors.conversation_model_syncing
        )
      }
      view.rerender(
        panel({ ...controls, loading: false, unavailable: false, unavailableReason: undefined })
      )
      await userEvent.click(screen.getByTestId('mock-retry'))
      expect(mocks.sendRuntimePaneMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ message: RUNTIME_RETRY_CONTINUATION_PROMPT }),
        expect.any(Object)
      )
    }
  )

  it('uses inherited settings for the visible model and native follow-ups instead of the old task selection', async () => {
    mocks.activeModelSelection = {
      modelName: 'old-model',
      modelType: 'runtime',
      options: { reasoning: 'low' },
    }
    const controls: ConversationModelControls = {
      models: [],
      selectedModel: { name: 'saved-model', type: 'runtime' },
      selectedModelOptions: { reasoning: 'high' },
      loading: false,
      setSelectedModel: vi.fn(),
      setSelectedModelAndOptions: vi.fn(),
      setSelectedModelOption: vi.fn(),
    }
    const pane = (modelControls: ConversationModelControls) => (
      <TemporaryChatPanel
        nativeConversation
        currentProject={null}
        source={null}
        instanceId="inherited-conversation"
        initialAddress={address}
        modelControls={modelControls}
      />
    )
    let finishSend!: (accepted: boolean) => void
    const pending = new Promise<boolean>(resolve => {
      finishSend = resolve
    })
    mocks.sendRuntimePaneMessage.mockImplementationOnce(() => pending)
    const view = render(pane({ ...controls, loading: true }))
    expect(screen.getByTestId('mock-send')).toBeDisabled()
    view.rerender(pane(controls))
    try {
      expect(screen.getByTestId('mock-composer')).toHaveAttribute(
        'data-selected-model',
        'saved-model'
      )
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-selected-reasoning', 'high')
      await userEvent.click(screen.getByTestId('mock-send'))
      await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
      expect(mocks.sendRuntimePaneMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          address,
          modelId: 'saved-model',
          modelOptions: { reasoning: 'high' },
        }),
        expect.any(Object)
      )
      view.rerender(pane({ ...controls, selectedModelOptions: { reasoning: 'medium' } }))
      expect(screen.getByTestId('mock-composer')).toHaveAttribute(
        'data-selected-reasoning',
        'medium'
      )
      expect(screen.getByTestId('mock-send')).toBeDisabled()
      expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce()
      await act(async () => finishSend(true))
      mocks.lifecycleSnapshot = {
        turn: { id: null },
        derived: { isRunning: false, isTurnActive: false },
      }
      view.rerender(pane({ ...controls, selectedModelOptions: { reasoning: 'medium' } }))
      expect(screen.getByTestId('mock-composer')).toHaveAttribute(
        'data-selected-reasoning',
        'medium'
      )
      await userEvent.click(screen.getByTestId('mock-send'))
      await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(2))
      expect(mocks.sendRuntimePaneMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          address,
          modelId: 'saved-model',
          modelOptions: { reasoning: 'medium' },
        }),
        expect.any(Object)
      )
    } finally {
      await act(async () => finishSend(true))
    }
  })

  it.each([{ loading: true }, { loading: false, unavailable: true }])(
    'keeps model recovery enabled while inherited selection is blocked by %j',
    async pending => {
      mocks.globalModelReady = false
      const controls: ConversationModelControls = {
        models: [],
        selectedModel: { name: 'saved-model', type: 'runtime' },
        selectedModelOptions: { reasoning: 'high' },
        loading: true,
        setSelectedModel: vi.fn(),
        setSelectedModelAndOptions: vi.fn(),
        setSelectedModelOption: vi.fn(),
        onModelSelectorOpenChange: vi.fn(),
      }
      const pane = (readiness: { loading: boolean; unavailable?: boolean }) => (
        <TemporaryChatPanel
          nativeConversation
          currentProject={null}
          source={null}
          instanceId="new-inherited-conversation"
          createTask={mocks.createTask}
          modelControls={{ ...controls, ...readiness }}
        />
      )
      const view = render(pane(pending))
      expect(screen.getByTestId('mock-send')).toBeDisabled()
      expect(screen.getByTestId('mock-model-selector')).toBeEnabled()
      await userEvent.click(screen.getByTestId('mock-model-selector'))
      expect(controls.onModelSelectorOpenChange).toHaveBeenCalledWith(true)
      await userEvent.click(screen.getByTestId('mock-interrupt'))
      expect(mocks.createTask).not.toHaveBeenCalled()
      view.rerender(pane({ loading: false, unavailable: false }))
      await userEvent.click(screen.getByTestId('mock-send'))
      await waitFor(() => expect(mocks.createTask).toHaveBeenCalledOnce())
      expect(mocks.createTask).toHaveBeenCalledWith(
        '发送附件',
        expect.objectContaining({
          executionModel: {
            modelId: 'saved-model',
            modelType: 'runtime',
            modelOptions: { reasoning: 'high' },
          },
        })
      )
    }
  )

  it.each([
    { locale: 'zh-CN', existing: false },
    { locale: 'en', existing: true },
  ])(
    'shows Claude recovery before submitting a $locale conversation',
    async ({ locale, existing }) => {
      mocks.useActualModelExecutionFields = true
      const i18n = createInstance()
      await i18n.init({
        lng: locale,
        resources: { en: { common: enCommon }, 'zh-CN': { common: zhCommon } },
        defaultNS: 'common',
        interpolation: { escapeValue: false },
      })
      const replacement: UnifiedModel = {
        name: 'selected-codex',
        type: 'runtime',
        modelId: 'selected-codex',
        runtime: { family: 'codex', provider: 'selected-provider' },
        config: { codexProviderId: 'selected-provider' },
      }
      const controls: ConversationModelControls = {
        models: [replacement],
        selectedModel: {
          name: 'saved-claude',
          type: 'runtime',
          runtime: { family: 'claude_code', provider: 'claude' },
        },
        selectedModelOptions: {},
        loading: true,
        unavailable: true,
        unavailableReason: 'conversation_runtime_unsupported',
        setSelectedModel: vi.fn(),
        setSelectedModelAndOptions: vi.fn(),
        setSelectedModelOption: vi.fn(),
      }
      const pane = (current: ConversationModelControls) => (
        <I18nextProvider i18n={i18n}>
          <TemporaryChatPanel
            nativeConversation
            currentProject={null}
            source={null}
            instanceId="claude-recovery"
            initialAddress={existing ? address : null}
            initialInput="Keep this draft"
            createTask={mocks.createTask}
            modelControls={current}
          />
        </I18nextProvider>
      )
      const view = render(pane(controls))
      expect(screen.getByTestId('mock-composer')).not.toHaveAttribute('data-active-model')
      expect(screen.getByTestId('mock-error')).toHaveTextContent(
        i18n.t('standIn.errors.conversation_runtime_unsupported')
      )
      expect(screen.getByTestId('mock-model-selector')).toBeEnabled()
      expect(screen.getByTestId('mock-send')).toBeDisabled()
      await userEvent.click(screen.getByTestId('mock-interrupt'))
      expect(mocks.createTask).not.toHaveBeenCalled()
      expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
      expect(screen.getByTestId('mock-composer')).toHaveAttribute(
        'data-draft-value',
        'Keep this draft'
      )
      view.rerender(pane({ ...controls, loading: false }))
      expect(screen.getByTestId('mock-send')).toBeDisabled()
      expect(screen.getByTestId('mock-error')).toBeVisible()
      view.rerender(
        pane({
          ...controls,
          loading: false,
          unavailable: false,
          unavailableReason: undefined,
          selectedModel: replacement,
        })
      )
      expect(screen.queryByTestId('mock-error')).not.toBeInTheDocument()
      expect(screen.getByTestId('mock-send')).toBeEnabled()
      await userEvent.click(screen.getByTestId('mock-send'))
      const selected = {
        modelId: 'selected-codex',
        modelType: 'runtime',
        modelOptions: expect.objectContaining({ codexProviderId: 'selected-provider' }),
      }
      if (existing) {
        await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
        expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
          expect.objectContaining({ address, ...selected }),
          expect.any(Object)
        )
      } else {
        await waitFor(() => expect(mocks.createTask).toHaveBeenCalledOnce())
        expect(mocks.createTask).toHaveBeenCalledWith(
          '发送附件',
          expect.objectContaining({ executionModel: expect.objectContaining(selected) })
        )
      }
    }
  )

  it('continues an existing task with its immutable model instead of the global default', async () => {
    mocks.activeModelSelection = {
      modelName: 'moonshot-kimi-k2.7-code-highspeed',
      modelType: 'public',
      options: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '0',
      },
    }

    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="moonshot-task"
        initialAddress={address}
      />
    )

    expect(screen.getByTestId('mock-composer')).toHaveAttribute(
      'data-selected-model',
      'moonshot-kimi-k2.7-code-highspeed'
    )
    await userEvent.click(screen.getByTestId('mock-send'))

    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(1))
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        address,
        modelId: 'moonshot-kimi-k2.7-code-highspeed',
        modelType: 'public',
        modelOptions: {
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
        },
      }),
      expect.any(Object)
    )
  })

  it('uses the bound remote agent model for the composer and follow-up request before task-list hydration', async () => {
    const selection: ModelSelectionConfig = {
      modelName: 'deepseek-v4-pro-responses(公网)',
      modelType: 'public',
      options: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '0',
      },
    }
    const boundAddress = runtimeTaskBindingAddress({
      device_id: 'remote-device',
      task_id: 'codex-queue-85',
      modelSelection: selection,
    })

    render(
      <TemporaryChatPanel
        currentProject={null}
        source={boundAddress}
        instanceId="bound-remote-task"
        initialAddress={boundAddress}
      />
    )

    expect(screen.getByTestId('mock-composer')).toHaveAttribute(
      'data-selected-model',
      selection.modelName
    )
    await userEvent.click(screen.getByTestId('mock-send'))

    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(1))
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        address: boundAddress,
        modelId: selection.modelName,
        modelType: selection.modelType,
        modelOptions: selection.options,
      }),
      expect.any(Object)
    )
  })

  it('blocks an existing task until its immutable model identity is available', async () => {
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="pending-model-task"
        initialAddress={address}
      />
    )

    expect(screen.getByTestId('mock-send')).toBeDisabled()
    expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
  })

  it('lets a legacy task select a model after runtime work finishes without an identity', () => {
    mocks.runtimeWork = {
      projects: [],
      chats: [],
      totalTasks: 0,
    }

    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="legacy-task-without-model"
        initialAddress={address}
      />
    )

    expect(screen.getByTestId('mock-send')).toBeEnabled()
  })

  it('auto-submits the initial input once after the task model identity is available', async () => {
    mocks.activeModelSelection = {
      modelName: 'moonshot-kimi-k2.7-code-highspeed',
      modelType: 'public',
      options: {},
    }

    render(
      <StrictMode>
        <TemporaryChatPanel
          autoSubmitInitialInput
          currentProject={null}
          initialAddress={address}
          initialInput="自动发送"
          instanceId="auto-submit-task"
          source={address}
        />
      </StrictMode>
    )

    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(1))
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        address,
        message: '自动发送',
        modelId: 'moonshot-kimi-k2.7-code-highspeed',
      }),
      expect.any(Object)
    )
  })

  it('appends an example once without discarding a draft or sending it', async () => {
    const consumed = vi.fn()
    const props = {
      currentProject: null,
      source: address,
      instanceId: 'example-draft',
      initialAddress: address,
      initialInput: 'Existing notes',
      draftRequest: { id: 1, text: 'Prepare my next meeting' },
      onDraftRequestConsumed: consumed,
    }
    const { rerender } = render(<TemporaryChatPanel {...props} />)
    await waitFor(() =>
      expect(screen.getByTestId('mock-composer')).toHaveAttribute(
        'data-draft-value',
        'Existing notes\n\nPrepare my next meeting'
      )
    )
    rerender(<TemporaryChatPanel {...props} />)
    expect(consumed).toHaveBeenCalledTimes(1)
    expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
    expect(mocks.createTask).not.toHaveBeenCalled()
  })

  it('restores an identity draft after navigation, isolates other identities and clears it after send', async () => {
    mocks.activeModelSelection = {
      modelName: 'gpt-5.6-codex',
      modelType: 'public',
      options: {},
    }
    const props = {
      currentProject: null,
      source: address,
      instanceId: 'stand-in:primary',
      initialAddress: address,
    }
    const draft = '在指定群里有人 @我时，先拟好回复。'
    const first = render(<TemporaryChatPanel {...props} draftRequest={{ id: 1, text: draft }} />)
    await waitFor(() =>
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', draft)
    )
    first.unmount()
    const next = render(<TemporaryChatPanel {...props} />)
    expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', draft)
    next.rerender(<TemporaryChatPanel {...props} instanceId="stand-in:other-role" />)
    expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', '')
    next.rerender(<TemporaryChatPanel {...props} />)
    expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', draft)
    await userEvent.click(screen.getByTestId('mock-send'))
    await waitFor(() =>
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', '')
    )
    next.unmount()
    render(<TemporaryChatPanel {...props} />)
    expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', '')
  })

  it.each(['runtime', 'creation'] as const)(
    'leaves a rejected %s submission for the buffered input to restore',
    async failure => {
      mocks.activeModelSelection = {
        modelName: 'gpt-5.6-codex',
        modelType: 'public',
        options: {},
      }
      mocks.sendRuntimePaneMessage.mockResolvedValue(false)
      mocks.createTask.mockResolvedValue(false)
      render(
        <TemporaryChatPanel
          currentProject={null}
          source={address}
          instanceId="buffered-submit-recovery"
          initialAddress={failure === 'runtime' ? address : null}
          initialInput="initial draft"
          createTask={failure === 'creation' ? mocks.createTask : undefined}
        />
      )

      await userEvent.click(screen.getByTestId('mock-send'))

      expect(
        failure === 'runtime' ? mocks.sendRuntimePaneMessage : mocks.createTask
      ).toHaveBeenCalledOnce()
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', '')
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-replace-draft-key', '0')
    }
  )

  it.each(['false', 'rejection'] as const)(
    'restores the initial draft explicitly after automatic submission returns %s',
    async outcome => {
      mocks.activeModelSelection = {
        modelName: 'gpt-5.6-codex',
        modelType: 'public',
        options: {},
      }
      let finishSend!: () => void
      mocks.sendRuntimePaneMessage.mockImplementation(
        () =>
          new Promise<boolean>((resolve, reject) => {
            finishSend = () =>
              outcome === 'false' ? resolve(false) : reject(new Error('send failed'))
          })
      )
      render(
        <TemporaryChatPanel
          autoSubmitInitialInput
          currentProject={null}
          source={address}
          instanceId="automatic-submit-recovery"
          initialAddress={address}
          initialInput="initial draft"
        />
      )
      await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', '')

      await act(async () => finishSend())

      expect(screen.getByTestId('mock-composer')).toHaveAttribute(
        'data-draft-value',
        'initial draft'
      )
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-replace-draft-key', '1')
    }
  )

  it('keeps an unpublished edit when automatic submission fails', async () => {
    mocks.activeModelSelection = {
      modelName: 'gpt-5.6-codex',
      modelType: 'public',
      options: {},
    }
    let finishSend!: () => void
    mocks.sendRuntimePaneMessage.mockImplementation(
      () =>
        new Promise<boolean>(resolve => {
          finishSend = () => resolve(false)
        })
    )
    render(
      <TemporaryChatPanel
        autoSubmitInitialInput
        currentProject={null}
        source={address}
        instanceId="automatic-submit-newer-draft"
        initialAddress={address}
        initialInput="initial draft"
      />
    )
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
    await userEvent.click(screen.getByTestId('mock-edit-unpublished-draft'))

    await act(async () => finishSend())

    expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', '')
    expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-replace-draft-key', '0')
  })

  it.each(['instance', 'address'] as const)(
    'does not restore an automatic draft after its %s changes',
    async changedTarget => {
      mocks.activeModelSelection = {
        modelName: 'gpt-5.6-codex',
        modelType: 'public',
        options: {},
      }
      let finishSend!: () => void
      mocks.sendRuntimePaneMessage.mockImplementation(
        () =>
          new Promise<boolean>(resolve => {
            finishSend = () => resolve(false)
          })
      )
      const props = {
        autoSubmitInitialInput: true,
        currentProject: null,
        source: address,
        instanceId: 'automatic-submit-original-target',
        initialAddress: address,
        initialInput: 'initial draft',
      }
      const { rerender } = render(<TemporaryChatPanel {...props} />)
      await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
      rerender(
        <TemporaryChatPanel
          {...props}
          instanceId={changedTarget === 'instance' ? 'another-instance' : props.instanceId}
          initialAddress={
            changedTarget === 'address' ? { ...address, taskId: 'another-task' } : address
          }
        />
      )

      await act(async () => finishSend())

      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-draft-value', '')
      expect(screen.getByTestId('mock-composer')).toHaveAttribute('data-replace-draft-key', '0')
    }
  )

  it('replaces the composer with pending confirmation and submits its native response', async () => {
    mocks.conversationMessages = [
      {
        id: 'assistant-approval',
        role: 'assistant',
        content: '准备发送回复。',
        status: 'done',
        createdAt: '2026-10-24T00:00:00Z',
        blocks: [
          {
            id: 'approval',
            type: 'tool',
            toolName: 'request_user_input',
            status: 'pending',
            renderPayload: {
              kind: 'request_user_input',
              requestId: 'approval-9',
              questions: [
                {
                  id: 'mcp_tool_call_approval_reply',
                  question: '发送这条回复？',
                  options: [{ label: 'Allow' }, { label: 'Cancel' }],
                },
              ],
            },
          },
        ],
      },
    ]
    const view = render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="composer-approval"
      />
    )
    expect(screen.queryByTestId('mock-composer')).not.toBeInTheDocument()
    expect(screen.getByTestId('right-workspace-chat-composer-shell')).toContainElement(
      screen.getByTestId('request-user-input-card')
    )
    view.rerender(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="composer-approval"
        active={false}
      />
    )
    expect(screen.queryByTestId('request-user-input-card')).not.toBeInTheDocument()
    expect(screen.queryByTestId('mock-composer')).not.toBeInTheDocument()
    view.rerender(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="composer-approval"
        active
      />
    )
    await userEvent.click(
      screen.getByTestId('request-user-input-option-mcp_tool_call_approval_reply-0')
    )
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        address,
        requestUserInputResponse: {
          requestId: 'approval-9',
          itemId: undefined,
          answers: { mcp_tool_call_approval_reply: { answers: ['Allow'] } },
        },
      }),
      expect.objectContaining({ onError: expect.any(Function) })
    )
  })

  it('handles retry and runtime input actions inside the temporary conversation', async () => {
    mocks.activeModelSelection = {
      modelName: 'gpt-5.6-codex',
      modelType: 'public',
      options: {},
    }
    mocks.conversationMessages = [
      {
        id: 'failed-assistant',
        role: 'assistant',
        content: '',
        status: 'failed',
        createdAt: '2026-09-10T00:00:00Z',
      },
    ]

    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="local-actions"
        initialAddress={address}
      />
    )

    await userEvent.click(screen.getByTestId('mock-retry'))
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        address,
        message: RUNTIME_RETRY_CONTINUATION_PROMPT,
        modelId: 'gpt-5.6-codex',
      }),
      expect.any(Object)
    )

    await userEvent.click(screen.getByTestId('mock-submit-input'))
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        address,
        message: '继续',
        requestUserInputResponse: expect.objectContaining({ requestId: 'request-1' }),
      }),
      expect.objectContaining({ onError: expect.any(Function) })
    )

    await userEvent.click(screen.getByTestId('mock-ignore-input'))
    expect(mocks.cancelRuntimePaneTask).toHaveBeenCalledWith(address)
  })

  it('prioritizes the exact request message over its earlier user-turn alias', async () => {
    const question = {
      kind: 'request_user_input' as const,
      itemId: 'context-question',
      questions: [{ id: 'context', question: 'Choose the compatibility policy', is_other: true }],
    }
    mocks.conversationMessages = [
      { id: 'original-user', role: 'user', content: 'Review the order rules', status: 'done' },
      {
        id: 'request-context',
        role: 'assistant',
        content: 'The existing rules need a decision',
        status: 'done',
        blocks: [
          {
            id: 'question',
            type: 'tool',
            toolName: 'request_user_input_async',
            status: 'done',
            renderPayload: question,
          },
        ],
      },
    ] as typeof mocks.conversationMessages
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="exact-request"
        focusedRequest={question}
        sourceMessageIds={['request-context', 'original-user']}
        focusRequestKey="exact-request"
      />
    )
    expect(screen.getByTestId('mock-message-list')).toHaveAttribute(
      'data-target-message',
      'request-context'
    )
  })

  it('skips only the focused async request while another request stays answerable', async () => {
    const questions = ['first', 'second'].map(itemId => ({
      kind: 'request_user_input' as const,
      itemId,
      delivery: 'async' as const,
      questions: [{ id: itemId, question: `${itemId} decision?`, is_other: true }],
    }))
    mocks.conversationMessages = questions.map(question => ({
      id: question.itemId,
      role: 'assistant',
      content: '',
      status: 'done',
      blocks: [
        {
          id: question.itemId,
          type: 'tool',
          toolName: 'request_user_input_async',
          status: 'done',
          renderPayload: question,
        },
      ],
    })) as typeof mocks.conversationMessages
    const panel = (focusedRequest: (typeof questions)[number]) => (
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="skip-focused"
        focusedRequest={focusedRequest}
        focusRequestKey={focusedRequest.itemId}
      />
    )
    const view = render(panel(questions[0]))
    await userEvent.click(screen.getByTestId('request-user-input-skip-button'))
    await waitFor(() =>
      expect(screen.queryByTestId('request-user-input-card')).not.toBeInTheDocument()
    )
    view.rerender(panel(questions[1]))
    expect(screen.getByTestId('request-user-input-custom-second')).toBeVisible()
    expect(screen.getByTestId('request-user-input-submit-button')).toBeEnabled()
    expect(mocks.cancelRuntimePaneTask).not.toHaveBeenCalled()
    expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
  })

  it('skips only async questions in the displayed historical turn', async () => {
    mocks.conversationTurns = ['first', 'second'].map(id => ({
      id,
      clientUserMessageId: `${id}-user`,
      status: 'done',
      items: [
        {
          id: `${id}-user`,
          type: 'user_message',
          message: { id: `${id}-user`, role: 'user', content: `${id} context`, status: 'done' },
        },
        {
          id: `${id}-question`,
          type: 'block',
          block: {
            id: `${id}-question`,
            type: 'tool',
            toolName: 'request_user_input_async',
            status: 'done',
            createdAt: 1,
            renderPayload: {
              kind: 'request_user_input',
              itemId: `${id}-question`,
              delivery: 'async',
              interactionScope: id,
              questions: [{ id, question: `${id} decision?`, is_other: true }],
            },
          },
        },
      ],
    })) as typeof mocks.conversationTurns
    mocks.conversationMessages = projectRuntimeConversationTurns(mocks.conversationTurns)
    const panel = (id: string) => (
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="skip-history"
        historySource={{ turnId: id, userMessageIds: [`${id}-user`] }}
      />
    )
    const view = render(panel('first'))
    expect(screen.getByTestId('request-user-input-custom-first')).toBeVisible()
    await userEvent.click(screen.getByTestId('request-user-input-skip-button'))
    await waitFor(() =>
      expect(screen.queryByTestId('request-user-input-card')).not.toBeInTheDocument()
    )
    view.rerender(panel('second'))
    expect(screen.getByTestId('request-user-input-custom-second')).toBeVisible()
    expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
    expect(mocks.cancelRuntimePaneTask).not.toHaveBeenCalled()
  })

  it('shows the selected older question and targets its original turn instead of the latest request', async () => {
    const older = {
      kind: 'request_user_input' as const,
      itemId: 'older',
      questions: [{ id: 'old', question: 'Older decision?', is_other: true }],
    }
    mocks.conversationMessages = [
      { id: 'original-source', role: 'user', content: 'Earlier context', status: 'done' },
      {
        id: 'later',
        role: 'assistant',
        content: 'Unrelated later work',
        status: 'done',
        blocks: [
          {
            id: 'latest-block',
            type: 'tool',
            toolName: 'request_user_input_async',
            status: 'done',
            renderPayload: {
              kind: 'request_user_input',
              itemId: 'latest',
              questions: [{ id: 'new', question: 'Later decision?', is_other: true }],
            },
          },
        ],
      },
    ] as typeof mocks.conversationMessages
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="selected-question"
        focusedRequest={older}
        sourceMessageIds={['original-source']}
        focusRequestKey="older-notification"
      />
    )
    expect(screen.getByText('Older decision?')).toBeInTheDocument()
    expect(screen.queryByText('Later decision?')).not.toBeInTheDocument()
    expect(screen.getByTestId('mock-message-list')).toHaveAttribute(
      'data-target-message',
      'original-source'
    )
    await userEvent.click(screen.getByTestId('request-user-input-ignore-button'))
    expect(mocks.cancelRuntimePaneTask).not.toHaveBeenCalled()
    expect(screen.getByTestId('request-user-input-expand')).toHaveTextContent('Older decision?')
    expect(screen.getByTestId('request-user-input-custom-old')).not.toBeVisible()
    await userEvent.click(screen.getByTestId('request-user-input-expand'))
    expect(screen.getByTestId('request-user-input-custom-old')).toBeVisible()
  })

  it.each(['accepted', 'rejected', 'queued', 'pumped-queued'] as const)(
    'retains a folded question until the side composer message is delivered (%s)',
    async outcome => {
      mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
      mocks.busy = outcome === 'pumped-queued'
      const question = {
        kind: 'request_user_input' as const,
        itemId: 'held-question',
        delivery: 'async',
        questions: [{ id: 'audience', question: 'Who receives this?', is_other: true }],
      }
      mocks.conversationMessages = [
        {
          id: 'held-question-message',
          role: 'assistant',
          content: '',
          status: 'done',
          blocks: [
            {
              id: 'held-block',
              type: 'tool',
              toolName: 'request_user_input_async',
              status: 'done',
              renderPayload: question,
            },
          ],
        },
      ] as typeof mocks.conversationMessages
      const panel = () => (
        <TemporaryChatPanel
          currentProject={null}
          source={address}
          initialAddress={address}
          instanceId="held-question"
        />
      )
      const { rerender } = render(panel())
      setComposerValue(screen.getByTestId('request-user-input-custom-audience'), 'Saved recipients')
      expect(screen.getByTestId('request-user-input-custom-audience')).toHaveValue(
        'Saved recipients'
      )
      await userEvent.click(screen.getByTestId('request-user-input-ignore-button'))
      let finish!: () => void
      mocks.sendRuntimePaneMessage.mockImplementationOnce(
        (...args: unknown[]) =>
          new Promise<boolean>(resolve => {
            const options = args[1] as { onQueued?: (response: { queuePosition: number }) => void }
            finish = () => {
              if (outcome === 'queued' || outcome === 'pumped-queued')
                options.onQueued?.({ queuePosition: 1 })
              resolve(outcome !== 'rejected')
            }
          })
      )
      expect(screen.getByTestId('mock-send')).toBeEnabled()
      await userEvent.click(screen.getByTestId('mock-send'))
      if (outcome === 'pumped-queued') {
        expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
        mocks.busy = false
        mocks.lifecycleSnapshot = {
          derived: { isRunning: false, isTurnActive: false },
          turn: { id: null },
        }
        rerender(panel())
      }
      await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
      expect(screen.getByTestId('request-user-input-expand')).toBeVisible()
      await act(async () => {
        finish()
      })
      if (outcome === 'accepted') {
        expect(screen.queryByTestId('request-user-input-expand')).not.toBeInTheDocument()
      } else {
        expect(screen.getByTestId('request-user-input-expand')).toBeVisible()
        await userEvent.click(screen.getByTestId('request-user-input-expand'))
        expect(screen.getByTestId('request-user-input-custom-audience')).toHaveValue(
          'Saved recipients'
        )
      }
      expect(mocks.cancelRuntimePaneTask).not.toHaveBeenCalled()
    }
  )

  it('shows the native approval result on the card that submitted it', async () => {
    const approval = {
      kind: 'request_user_input' as const,
      interactionKind: 'approval' as const,
      approvalKind: 'command' as const,
      requestId: 7,
      itemId: 'approval',
      interactionScope: 'turn-1',
      questions: [
        { id: '__codex_approval', question: 'Approve?', options: [{ label: 'allow_once' }] },
      ],
    }
    const panel = (focusedRequest = approval) => (
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="notification-approval"
        focusedRequest={focusedRequest}
        coordinateUserInput
      />
    )
    let rejectSubmission!: () => void
    mocks.sendRuntimePaneMessage.mockImplementationOnce(
      (...args: unknown[]) =>
        new Promise<boolean>(resolve => {
          rejectSubmission = () => {
            const options = args[1] as { onError: (error: string) => void }
            options.onError('Executor refused the approval')
            resolve(false)
          }
        })
    )
    const { rerender } = render(panel())
    const submit = () => screen.getByTestId('request-user-input-option-__codex_approval-0')
    await userEvent.click(submit())
    expect(screen.getByTestId('runtime-input-submitting')).toBeVisible()
    expect(submit()).toBeDisabled()
    await userEvent.click(submit())
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce()

    await act(async () => rejectSubmission())
    expect(screen.getByRole('alert')).toHaveTextContent('Executor refused the approval')
    expect(submit()).toBeEnabled()
    rerender(panel({ ...approval, interactionScope: 'turn-2' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    rerender(panel())
    mocks.sendRuntimePaneMessage.mockResolvedValueOnce(false)
    await userEvent.click(submit())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(submit()).toBeEnabled()
    await userEvent.click(submit())
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(3)
    expect(mocks.sendRuntimePaneMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        address,
        requestUserInputResponse: {
          requestId: 7,
          itemId: 'approval',
          interactionScope: 'turn-1',
          answers: { __codex_approval: { answers: ['allow_once'] } },
        },
      }),
      expect.objectContaining({ onError: expect.any(Function) })
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(submit()).toBeDisabled()
  })

  it('restores only the selected controlled question after notification revalidation', () => {
    mocks.renderToolBlocks = true
    const question = {
      kind: 'request_user_input' as const,
      itemId: 'restored-request',
      questions: [{ id: 'question_1', question: 'Which rule applies?', is_other: true }],
    }
    mocks.conversationMessages = [
      {
        id: 'question-message',
        role: 'assistant',
        content: 'Original context',
        status: 'done',
        createdAt: '2026-09-10T00:00:00Z',
        blocks: [
          {
            id: 'question-tool',
            type: 'tool',
            toolName: 'request_user_input_async',
            status: 'done',
            renderPayload: question,
          },
        ],
      },
    ] as typeof mocks.conversationMessages
    mocks.inputHost = {
      getError: () => undefined,
      isDisabled: () => false,
      isSubmitting: () => false,
      getDraft: () => ({ question_1: 'Keep the old rule for existing customers.' }),
      setDraft: vi.fn(),
      submit: vi.fn(),
    }
    const panel = (focusedRequest: typeof question | null | undefined) => (
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="restored-notification"
        focusedRequest={focusedRequest}
        coordinateUserInput
      />
    )
    const { rerender } = render(panel(null))
    expect(screen.queryByTestId('request-user-input-custom-question_1')).not.toBeInTheDocument()
    rerender(panel(question))
    expect(screen.getAllByTestId('request-user-input-custom-question_1')).toHaveLength(1)
    expect(screen.getByTestId('request-user-input-custom-question_1')).toHaveValue(
      'Keep the old rule for existing customers.'
    )
    expect(screen.queryByTestId('runtime-input-submitting')).not.toBeInTheDocument()
    mocks.inputHost.isSubmitting = () => true
    mocks.inputHost.isDisabled = () => true
    rerender(panel(question))
    expect(screen.getByTestId('runtime-input-submitting')).toHaveTextContent(/正在发送|Sending/)
    expect(screen.getByTestId('request-user-input-submit-button')).toBeDisabled()
    rerender(panel(null))
    expect(screen.queryByTestId('request-user-input-custom-question_1')).not.toBeInTheDocument()
    rerender(panel(undefined))
    expect(screen.getAllByTestId('request-user-input-custom-question_1')).toHaveLength(1)
    expect(screen.getByTestId('request-user-input-custom-question_1')).toHaveValue(
      'Keep the old rule for existing customers.'
    )
  })
  it('uses the shared pending queue while busy and drains it after becoming idle', async () => {
    mocks.busy = true
    mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
    const { rerender } = render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="queue"
        initialAddress={address}
      />
    )
    await userEvent.click(screen.getByTestId('mock-send'))
    expect(screen.getByTestId('mock-queue-row')).toHaveTextContent('发送附件')
    expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
    mocks.busy = false
    mocks.lifecycleSnapshot = {
      derived: { isRunning: false, isTurnActive: false },
      turn: { id: null },
    }
    rerender(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="queue"
        initialAddress={address}
      />
    )
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByTestId('mock-queue-row')).toBeNull())
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        address,
        message: '发送附件',
        attachments: [expect.objectContaining({ local_path: attachment.local_path })],
      }),
      expect.any(Object)
    )
  })
  it('drains after lifecycle settlement without a per-panel stream callback', async () => {
    mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
    const panel = (
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="settlement"
        initialAddress={address}
      />
    )
    const { rerender } = render(panel)
    await userEvent.click(screen.getByTestId('mock-send'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(1))
    mocks.busy = true
    mocks.lifecycleSnapshot = {
      derived: { isRunning: true, isTurnActive: true },
      turn: { id: 'active-turn' },
    }
    rerender(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="settlement"
        initialAddress={address}
      />
    )
    await userEvent.click(screen.getByTestId('mock-send'))
    expect(screen.getByTestId('mock-queue-row')).toBeInTheDocument()
    mocks.busy = false
    mocks.lifecycleSnapshot = {
      derived: { isRunning: false, isTurnActive: false },
      turn: { id: null },
    }
    rerender(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="settlement"
        initialAddress={address}
      />
    )
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByTestId('mock-queue-row')).toBeNull())
  })

  it('drains a busy rejection when the external turn settled while the send was pending', async () => {
    mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
    mocks.busySendError = true
    mocks.lifecycleSnapshot = {
      derived: { isRunning: false, isTurnActive: false },
      turn: { id: null },
    }
    let rejectBusy!: () => void
    mocks.sendRuntimePaneMessage.mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          rejectBusy = () => resolve(false)
        })
    )
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="busy-rejection-settled"
        initialAddress={address}
      />
    )
    await userEvent.click(screen.getByTestId('mock-send'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(1))
    await act(async () => {
      // A background result turn may complete before the rejected send returns.
      mocks.lifecycleSnapshot = {
        derived: { isRunning: false, isTurnActive: false },
        turn: { id: null },
      }
      rejectBusy()
    })
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByTestId('mock-queue-row')).toBeNull())
  })

  it.each([false, true])(
    'sends a failed guidance row without an active turn (executor running: %s)',
    async executorRunning => {
      mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
      mocks.busy = true
      mocks.lifecycleSnapshot = {
        derived: { isRunning: true, isTurnActive: true },
        turn: { id: 'active-turn' },
      }
      mocks.sendRuntimePaneGuidance.mockResolvedValue({
        sent: false,
        error: 'no active turn to guide',
      })
      const { rerender } = render(
        <TemporaryChatPanel
          currentProject={null}
          source={address}
          instanceId="idle-guidance"
          initialAddress={address}
        />
      )
      await userEvent.click(screen.getByTestId('mock-send'))
      await userEvent.click(screen.getByTestId('mock-guide'))
      await waitFor(() => expect(mocks.sendRuntimePaneGuidance).toHaveBeenCalledTimes(1))
      mocks.busy = executorRunning
      mocks.lifecycleSnapshot = {
        derived: { isRunning: executorRunning, isTurnActive: false },
        turn: { id: null },
      }
      rerender(
        <TemporaryChatPanel
          currentProject={null}
          source={address}
          instanceId="idle-guidance"
          initialAddress={address}
        />
      )
      await userEvent.click(screen.getByTestId('mock-guide'))
      await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(1))
      expect(mocks.sendRuntimePaneGuidance).toHaveBeenCalledTimes(1)
      await waitFor(() => expect(screen.queryByTestId('mock-queue-row')).toBeNull())
    }
  )
  it('tracks only the latest live assistant activity and expires it after six seconds', () => {
    vi.useFakeTimers()
    onTestFinished(() => vi.useRealTimers())
    const subtaskId = 'turn'
    const lifecycle = new RuntimeTaskMachine(address)
    lifecycle.dispatch({ type: 'turn_started', turnId: subtaskId })
    mocks.lifecycleSnapshot = { ...lifecycle.getSnapshot(), task: undefined }
    const emit = (action: RuntimePaneMessageAction, coalesced = false) =>
      act(() => {
        mocks.conversationTurns = reduceRuntimeConversationTurns(mocks.conversationTurns, action)
        mocks.conversationMessages = projectRuntimeConversationTurns(mocks.conversationTurns)
        for (const listener of mocks.conversationListeners)
          listener(coalesced ? undefined : action, coalesced)
      })
    emit({
      type: 'user_added',
      message: { id: 'request', role: 'user', content: 'Check', status: 'done' },
    })
    render(
      <DesktopConversationTranslation>
        <TemporaryChatPanel
          currentProject={null}
          source={address}
          initialAddress={address}
          instanceId="default-assistant"
          nativeConversation
          isAssistantView
          isDefaultAssistant
        />
      </DesktopConversationTranslation>
    )
    const waiting = () => screen.queryByTestId('message-assistant-waiting')
    const progress = () => screen.queryByTestId('assistant-progress')
    expect(waiting()).toBeNull()
    emit({ type: 'assistant_bound', subtaskId, clientUserMessageId: 'request' })
    expect(waiting()).toBeInTheDocument()
    expect(waiting()).toHaveTextContent(/正在思考|Thinking/)
    act(() => {
      vi.advanceTimersByTime(1000)
      // The first native transcript replaces the optimistic user item.
      const [turn] = mocks.conversationTurns
      mocks.conversationTurns = [{ ...turn, items: [{ ...turn.items[0], id: 'native-user' }] }]
      for (const listener of mocks.conversationListeners) listener()
    })
    expect(waiting()).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(5000))
    expect(waiting()).toBeNull()
    const reasoning = { type: 'assistant_chunk', subtaskId, reasoningChunk: 'Reviewing.' } as const
    emit(reasoning, true)
    expect(waiting()).toHaveTextContent(/正在思考|Thinking/)
    const tool = {
      id: 'lookup',
      subtaskId,
      type: 'tool',
      toolName: 'wework_stand_in.list_delegate_roles',
      createdAt: 1,
      status: 'streaming',
    } as const
    emit({ type: 'block_created', subtaskId, block: tool })
    expect(waiting()).toBeInTheDocument()
    expect(waiting()).toHaveTextContent(/正在查找资料|Searching/)
    emit(
      {
        type: 'block_created',
        subtaskId,
        block: {
          id: 'ack',
          subtaskId,
          type: 'text',
          content: 'Checking.',
          createdAt: 2,
          status: 'done',
        },
      },
      true
    )
    expect(waiting()).toBeNull()
    expect(progress()).toBeNull()
    emit({ type: 'block_updated', subtaskId, blockId: 'lookup', updates: { status: 'done' } })
    expect(progress()).toBeNull()
    // Reasoning resumes in its original item, behind the acknowledgement.
    emit({ ...reasoning, reasoningChunk: ' Continuing.' }, true)
    expect(progress()).toHaveTextContent(/正在思考|Thinking/)
    expect(screen.getByText('Checking.')).toBeInTheDocument()
    emit({
      type: 'block_created',
      subtaskId,
      block: { ...tool, id: 'dispatch', toolName: 'wework_stand_in.delegate_role_task' },
    })
    expect(progress()).toHaveTextContent(/正在委派任务|Delegating a task/)
    const dots = progress()?.lastElementChild
    emit(
      { type: 'block_updated', subtaskId, blockId: 'dispatch', updates: { status: 'done' } },
      true
    )
    expect(progress()).toHaveTextContent(/正在等待结果|Waiting for results/)
    expect(progress()?.lastElementChild).toBe(dots)
    emit({
      type: 'block_created',
      subtaskId,
      block: { ...tool, id: 'read', toolName: 'wework_stand_in.read_task' },
    })
    expect(progress()).toBeInTheDocument()
    expect(progress()).toHaveTextContent(/正在读取内容|Reading/)
    emit({
      type: 'block_updated',
      subtaskId,
      blockId: 'dispatch',
      updates: { toolOutputDelta: 'late' },
    })
    expect(progress()).toHaveTextContent(/正在读取内容|Reading/)
    emit({ ...reasoning, reasoningChunk: ' Considering the file.' }, true)
    expect(progress()).toHaveTextContent(/正在思考|Thinking/)
    act(() => vi.advanceTimersByTime(5000))
    const update = {
      type: 'block_updated',
      subtaskId,
      blockId: 'read',
      updates: { toolOutputDelta: 'new' },
    } as const
    emit(update, true)
    expect(progress()).toHaveTextContent(/正在读取内容|Reading/)
    act(() => vi.advanceTimersByTime(5999))
    expect(progress()).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(1))
    expect(progress()).toBeNull()
    act(() => {
      for (const listener of mocks.conversationListeners) listener()
    })
    expect(progress()).toBeNull()
    emit(update, true)
    expect(progress()).toBeInTheDocument()
    act(() => {
      lifecycle.dispatch({ type: 'user_input_requested' })
      mocks.lifecycleSnapshot = { ...lifecycle.getSnapshot(), task: undefined }
    })
    expect(progress()).toBeNull()
    act(() => {
      lifecycle.dispatch({ type: 'user_input_responded' })
      mocks.lifecycleSnapshot = { ...lifecycle.getSnapshot(), task: undefined }
    })
    expect(progress()).toBeNull()
    emit(update, true)
    expect(progress()).toBeInTheDocument()
    const question = {
      kind: 'request_user_input',
      requestId: 'confirm',
      questions: [{ id: 'go', question: 'Continue?', options: [{ label: 'Yes' }] }],
    }
    emit({
      type: 'block_created',
      subtaskId,
      block: { ...tool, id: 'ask', toolName: 'request_user_input', renderPayload: question },
    })
    emit(reasoning, true)
    expect(progress()).toBeNull()
    emit({
      type: 'block_updated',
      subtaskId,
      blockId: 'ask',
      updates: {
        status: 'done',
        renderPayload: { ...question, response: { answers: { go: { answers: ['Yes'] } } } },
      },
    })
    expect(progress()).toBeNull()
    emit(reasoning, true)
    expect(progress()).toHaveTextContent(/正在思考|Thinking/)
    const answer = { type: 'assistant_chunk', subtaskId, itemId: 'result' } as const
    emit({ ...answer, content: '\n' }, true)
    emit({ ...answer, content: '\u3000' }, true)
    expect(progress()).toHaveTextContent(/正在思考|Thinking/)
    emit({ ...answer, content: 'Here' }, true)
    expect(progress()).toBeNull()
    const bubble = screen.getByText('Here')
    emit({ ...answer, content: ' is the result.' }, true)
    expect(screen.getByText('Here is the result.')).toBe(bubble)
    expect(screen.getByText('Checking.')).toBeInTheDocument()
  })

  it('stops waiting after the first visible reply even when processing is hidden without dots', async () => {
    mocks.busy = true
    mocks.lifecycleSnapshot = {
      derived: { isRunning: true, isTurnActive: true },
      turn: { id: 'active-turn' },
    }
    const request: WorkbenchMessage = {
      id: 'request',
      role: 'user',
      content: 'Check the task',
      status: 'done',
    }
    mocks.conversationMessages = [request]
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="hidden-processing-waiting"
        nativeConversation
        hideProcessing
      />
    )
    await waitFor(() =>
      expect(screen.getByTestId('mock-message-list')).toHaveAttribute(
        'data-waiting-for-assistant',
        'true'
      )
    )
    act(() => {
      mocks.conversationMessages = [
        request,
        { id: 'reply', role: 'assistant', content: 'I checked the task', status: 'streaming' },
      ]
      for (const listener of mocks.conversationListeners) listener()
    })
    expect(screen.getByText('I checked the task')).toBeInTheDocument()
    expect(screen.getByTestId('mock-message-list')).toHaveAttribute(
      'data-waiting-for-assistant',
      'false'
    )
  })

  it('keeps a native send error visible across transcript synchronization', async () => {
    mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
    mocks.conversationMessages = [
      { id: 'earlier-user', role: 'user', content: 'Earlier private message', status: 'done' },
    ]
    mocks.sendRuntimePaneMessage.mockResolvedValueOnce(false)
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        initialAddress={address}
        instanceId="persistent-send-error"
        nativeConversation
      />
    )
    await userEvent.click(screen.getByTestId('mock-send'))
    await waitFor(() =>
      expect(screen.getByTestId('mock-error')).toHaveTextContent(
        zhCommon.workbench.project_chat_send_failed
      )
    )
    act(() => {
      for (const listener of mocks.conversationListeners) listener()
    })
    expect(screen.getByTestId('mock-error')).toHaveTextContent(
      zhCommon.workbench.project_chat_send_failed
    )
  })

  it('preserves the task queue when its drawer closes and reopens', async () => {
    mocks.busy = true
    mocks.runtimeWork = { projects: [], chats: [], totalTasks: 0 }
    const first = render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="queue-first"
        initialAddress={address}
      />
    )
    await userEvent.click(screen.getByTestId('mock-send'))
    first.unmount()
    render(
      <TemporaryChatPanel
        currentProject={null}
        source={address}
        instanceId="queue-reopened"
        initialAddress={address}
      />
    )
    expect(screen.getByTestId('mock-queue-row')).toHaveTextContent('发送附件')
    expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
  })

  it('allows confirming approvals in readOnly activity preview with error recovery while keeping chat composer hidden', async () => {
    mocks.conversationMessages = [
      {
        id: 'assistant-approval',
        role: 'assistant',
        content: '',
        status: 'done',
        turnId: 'turn-1',
        blocks: [
          {
            id: 'approval-block',
            type: 'tool',
            toolName: 'mcp_server_elicitation',
            status: 'pending',
            renderPayload: {
              kind: 'request_user_input',
              interactionKind: 'mcp_form',
              requestId: 0,
              itemId: 'mcp_server_elicitation',
              questions: [
                {
                  id: '__mcp_approval',
                  question: 'Confirm external reply',
                  options: [{ label: 'Allow' }, { label: 'Decline' }],
                },
              ],
            },
          },
        ],
      },
      {
        id: 'steered-source',
        role: 'user',
        content: 'AI协作试点项目 · 崔嘉琪\n@姚四芳 【另一个无关的消息】',
        status: 'done',
        turnId: 'turn-1',
        runtimeGuidance: true,
        source: { source: 'connection_work' },
      },
    ] as typeof mocks.conversationMessages
    mocks.sendRuntimePaneMessage
      .mockImplementationOnce(async (_request, options) => {
        options?.onError?.('Device offline')
        return false
      })
      .mockResolvedValueOnce(true)

    render(
      <TemporaryChatPanel
        currentProject={null}
        source={null}
        initialAddress={address}
        instanceId="stand-in-activity-approval"
        readOnly
        allowRequestUserInput
        active
      />
    )

    expect(screen.queryByTestId('mock-composer')).not.toBeInTheDocument()
    const allowButton = screen.getByTestId('request-user-input-option-__mcp_approval-0')
    expect(allowButton).toBeEnabled()

    await userEvent.click(allowButton)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Device offline'))
    expect(allowButton).toBeEnabled()

    await userEvent.click(allowButton)
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(2))
    expect(mocks.sendRuntimePaneMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        address,
        requestUserInputResponse: expect.objectContaining({
          requestId: 0,
          itemId: 'mcp_server_elicitation',
          answers: { __mcp_approval: { answers: ['Allow'] } },
        }),
      }),
      expect.objectContaining({ onError: expect.any(Function) })
    )
  })

  it('restores the approval card with an error when cancel fails in readOnly activity preview', async () => {
    mocks.conversationMessages = [
      {
        id: 'assistant-approval',
        role: 'assistant',
        content: '',
        status: 'done',
        turnId: 'turn-1',
        blocks: [
          {
            id: 'approval-block',
            type: 'tool',
            toolName: 'request_user_input',
            status: 'pending',
            renderPayload: {
              kind: 'request_user_input',
              interactionKind: 'approval',
              requestId: 'approval-cancel',
              itemId: 'approval-cancel',
              questions: [
                {
                  id: '__codex_approval',
                  question: 'Run command',
                  options: [{ label: 'allow_once' }, { label: 'decline' }],
                },
              ],
            },
          },
        ],
      },
    ] as typeof mocks.conversationMessages
    mocks.cancelRuntimePaneTask.mockRejectedValueOnce(new Error('Cancel failed'))

    render(
      <TemporaryChatPanel
        currentProject={null}
        source={null}
        initialAddress={address}
        instanceId="stand-in-activity-cancel-failure"
        readOnly
        allowRequestUserInput
        active
      />
    )

    expect(screen.queryByTestId('mock-composer')).not.toBeInTheDocument()
    await userEvent.click(screen.getByTestId('request-user-input-ignore-button'))
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(zhCommon.operation_errors.stop_reply)
    )
    expect(screen.getByTestId('request-user-input-option-__codex_approval-0')).toBeEnabled()
  })

  it('does not block an unbound non-selector stand-in panel when workbench model selection is unready, while keeping bound tasks guarded until synced', () => {
    mocks.globalModelReady = false
    const unbound = render(
      <TemporaryChatPanel
        currentProject={null}
        source={null}
        initialAddress={null}
        instanceId="stand-in-no-selector-unready-workbench"
        showModelSelector={false}
        createTask={mocks.createTask}
      />
    )
    expect(screen.getByTestId('mock-send')).toBeEnabled()
    unbound.unmount()

    render(
      <TemporaryChatPanel
        currentProject={null}
        source={null}
        initialAddress={address}
        instanceId="stand-in-no-selector-bound-unsynced"
        showModelSelector={false}
        createTask={mocks.createTask}
      />
    )
    expect(screen.getByTestId('mock-send')).toBeDisabled()
    expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
  })

  it('enables sending under unready workbench state and restores legacy partial saved selections without silently switching models', async () => {
    const user = userEvent.setup()
    mocks.realComposer = true
    mocks.useActualModelExecutionFields = true
    mocks.globalModelReady = false

    const huoshan: UnifiedModel = {
      name: 'Huoshan',
      displayName: 'Huoshan',
      modelId: 'huoshan-upstream',
      type: 'public',
      provider: 'openai',
      namespace: 'default',
      resourceUserId: 0,
      config: { protocol: 'openai-responses' },
    }
    const createdAddress: RuntimeTaskAddress = {
      deviceId: address.deviceId,
      taskId: 'stand-in-chat-42-shared-17-team-weekly',
      runtime: 'codex',
      threadId: 'shared-thread-1',
      workspacePath: '/tmp/shared-workspace',
      runtimeHandle: {
        threadId: 'shared-thread-1',
        // Legacy record missing cloud namespace/owner identity fields while carrying behavioral options.
        modelSelection: {
          modelName: huoshan.name,
          modelType: 'public',
          options: {
            reasoning: 'high',
            collaborationMode: 'plan',
          },
        },
      },
    }
    let persistedTask: {
      taskId: string
      runtime: string
      threadId: string
      workspacePath: string
      runtimeHandle: Record<string, unknown>
      modelSelection: ModelSelectionConfig
    } | null = null
    const readTask = vi.fn(async () => ({
      success: true,
      deviceId: address.deviceId,
      task: persistedTask,
    }))
    const conversation = vi.fn(async () => {
      persistedTask = {
        taskId: createdAddress.taskId,
        runtime: 'codex',
        threadId: createdAddress.threadId!,
        workspacePath: createdAddress.workspacePath!,
        runtimeHandle: createdAddress.runtimeHandle!,
        modelSelection: createdAddress.runtimeHandle!.modelSelection as ModelSelectionConfig,
      }
      return createdAddress
    })
    const standInApi = {
      readTask,
      conversation,
      catalog: vi.fn(async () => ({ models: [] })),
      remoteRoleBranches: vi.fn(async () => ({ items: [] })),
      cancelRoleWork: vi.fn(),
      retryRoleWork: vi.fn(),
    } as unknown as StandInExecutorApi
    const services = {
      standInApi,
      modelApi: { listModels: vi.fn(async () => ({ data: [huoshan] })) },
    } as unknown as WorkbenchServices
    const i18n = createInstance()
    await i18n.init({
      lng: 'en',
      resources: { en: { common: enCommon } },
      defaultNS: 'common',
      interpolation: { escapeValue: false },
    })

    const renderShared = (settings?: Pick<WorkspaceStandInSettings, 'model' | 'modelOptions'>) =>
      render(
        <I18nextProvider i18n={i18n}>
          <WorkbenchContext.Provider
            value={
              {
                services,
                state: {
                  devices: [],
                  user: { id: 42, preferences: { follow_up_behavior: 'guide' } },
                },
              } as unknown as WorkbenchContextValue
            }
          >
            <StandInConversation
              api={standInApi}
              services={services}
              userId={42}
              deviceId={address.deviceId}
              scope="shared:17:team:weekly"
              settings={settings}
            />
          </WorkbenchContext.Provider>
        </I18nextProvider>
      )

    const firstMount = renderShared(undefined)
    await waitFor(() => expect(screen.getByTestId('model-selector-button')).toBeEnabled())
    expect(screen.getByTestId('model-selector-button')).toHaveTextContent('Huoshan')

    const editor = screen.getByTestId('chat-message-input')
    setComposerValue(editor, '请汇总本周进展')
    await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())

    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(conversation).toHaveBeenCalledOnce())
    expect(conversation).toHaveBeenCalledWith(
      42,
      address.deviceId,
      '请汇总本周进展',
      undefined,
      expect.objectContaining({
        conversationScope: 'shared:17:team:weekly',
        modelId: 'Huoshan',
        modelType: 'public',
        modelOptions: expect.objectContaining({
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
        }),
      })
    )

    firstMount.unmount()

    // Reopening matches the legacy partial record against the catalog and preserves its behavioral options.
    const secondMount = renderShared({
      model: { runtime: 'codex', provider: 'openai', model_id: 'removed-primary-model' },
    })
    await waitFor(() =>
      expect(screen.getByTestId('model-selector-button')).toHaveTextContent('Huoshan')
    )
    setComposerValue(screen.getByTestId('chat-message-input'), '继续补充结论')
    await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
    expect(screen.queryByText(enCommon.standIn.errors.model_unavailable)).not.toBeInTheDocument()

    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        address: expect.objectContaining({ taskId: createdAddress.taskId }),
        message: '继续补充结论',
        modelId: 'Huoshan',
        modelType: 'public',
        modelOptions: expect.objectContaining({
          reasoning: 'high',
          collaborationMode: 'plan',
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
        }),
      }),
      expect.any(Object)
    )

    secondMount.unmount()

    // Reopening a legacy record whose saved model is missing keeps it unavailable instead of switching models.
    persistedTask = {
      ...persistedTask!,
      runtimeHandle: {
        threadId: 'shared-thread-1',
        modelSelection: {
          modelName: 'retired-legacy-model',
          modelType: 'public',
          options: { collaborationMode: 'plan' },
        },
      },
      modelSelection: {
        modelName: 'retired-legacy-model',
        modelType: 'public',
        options: { collaborationMode: 'plan' },
      },
    }
    renderShared(undefined)
    await waitFor(() =>
      expect(screen.getByText(enCommon.standIn.errors.model_unavailable)).toBeInTheDocument()
    )
    expect(screen.getByTestId('model-selector-button')).toHaveTextContent('retired-legacy-model')
    expect(screen.getByTestId('model-selector-button')).toBeEnabled()
    setComposerValue(screen.getByTestId('chat-message-input'), '不会静默切换模型')
    expect(screen.getByTestId('send-message-button')).toBeDisabled()
  })

  it('prompts and recovers in place when a directly used shared team has no available model yet', async () => {
    const user = userEvent.setup()
    mocks.realComposer = true
    mocks.useActualModelExecutionFields = true
    mocks.globalModelReady = false

    const huoshan: UnifiedModel = {
      name: 'Huoshan',
      displayName: 'Huoshan',
      modelId: 'huoshan-upstream',
      type: 'public',
      provider: 'openai',
      namespace: 'default',
      resourceUserId: 0,
      config: { protocol: 'openai-responses' },
    }
    let availableCloudModels: UnifiedModel[] = []
    const standInApi = {
      readTask: vi.fn(async () => ({
        success: true,
        deviceId: address.deviceId,
        task: null,
      })),
      conversation: vi.fn(),
      catalog: vi.fn(async () => ({ models: [] })),
      remoteRoleBranches: vi.fn(async () => ({ items: [] })),
      cancelRoleWork: vi.fn(),
      retryRoleWork: vi.fn(),
    } as unknown as StandInExecutorApi
    const services = {
      standInApi,
      modelApi: {
        listModels: vi.fn(async () => ({ data: availableCloudModels })),
      },
    } as unknown as WorkbenchServices
    const i18n = createInstance()
    await i18n.init({
      lng: 'en',
      resources: { en: { common: enCommon } },
      defaultNS: 'common',
      interpolation: { escapeValue: false },
    })

    render(
      <I18nextProvider i18n={i18n}>
        <WorkbenchContext.Provider
          value={
            {
              services,
              state: {
                devices: [],
                user: { id: 42, preferences: { follow_up_behavior: 'guide' } },
              },
            } as unknown as WorkbenchContextValue
          }
        >
          <StandInConversation
            api={standInApi}
            services={services}
            userId={42}
            deviceId={address.deviceId}
            scope="shared:17:team:weekly"
            settings={undefined}
          />
        </WorkbenchContext.Provider>
      </I18nextProvider>
    )

    const editor = await screen.findByTestId('chat-message-input')
    setComposerValue(editor, '保留这段草稿')
    await waitFor(() =>
      expect(screen.getByText(enCommon.standIn.errors.model_unavailable)).toBeInTheDocument()
    )
    expect(screen.getByTestId('send-message-button')).toBeDisabled()
    expect(screen.getByTestId('model-selector-button')).toBeEnabled()

    availableCloudModels = [huoshan]
    await user.click(screen.getByTestId('model-selector-button'))
    await user.click(await screen.findByTestId('model-option-Huoshan'))

    await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
    expect(screen.getByTestId('chat-message-input')).toHaveTextContent('保留这段草稿')
    expect(screen.queryByText(enCommon.standIn.errors.model_unavailable)).not.toBeInTheDocument()
  })

  it('preserves a newer local model and option edit when an earlier send writeback arrives late in a shared conversation', async () => {
    const user = userEvent.setup()
    mocks.realComposer = true
    mocks.useActualModelExecutionFields = true
    mocks.globalModelReady = false

    const makeCloudModel = (name: string): UnifiedModel => ({
      name,
      displayName: name,
      modelId: `${name.toLowerCase()}-upstream`,
      type: 'public',
      provider: 'openai',
      namespace: 'default',
      resourceUserId: 0,
      config: {
        protocol: 'openai-responses',
        ui: { reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
      },
    })
    const modelA = makeCloudModel('ModelA')
    const modelB = makeCloudModel('ModelB')
    const modelC = makeCloudModel('ModelC')
    const taskId = 'stand-in-chat-42-shared-17-team-weekly'
    const makePersistedTask = (modelName: string, reasoning: string) => ({
      taskId,
      runtime: 'codex',
      threadId: 'shared-thread-1',
      workspacePath: '/tmp/shared-workspace',
      runtimeHandle: {
        threadId: 'shared-thread-1',
        modelProviderRouting: 'thread',
        modelSelection: {
          modelName,
          modelType: 'public' as const,
          options: {
            reasoning,
            weworkCloudModelNamespace: 'default',
            weworkCloudModelResourceUserId: '0',
          },
        },
      },
      modelSelection: {
        modelName,
        modelType: 'public' as const,
        options: {
          reasoning,
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
        },
      },
    })
    let persistedTask = makePersistedTask(modelA.name, 'medium')
    const workChangedHandlers: Array<(event: { taskId: string; deviceId?: string }) => void> = []
    const readTask = vi.fn(async () => ({
      success: true,
      deviceId: address.deviceId,
      task: persistedTask,
    }))
    const standInApi = {
      readTask,
      conversation: vi.fn(),
      catalog: vi.fn(async () => ({ models: [] })),
      remoteRoleBranches: vi.fn(async () => ({ items: [] })),
      cancelRoleWork: vi.fn(),
      retryRoleWork: vi.fn(),
    } as unknown as StandInExecutorApi
    const services = {
      standInApi,
      modelApi: { listModels: vi.fn(async () => ({ data: [modelA, modelB, modelC] })) },
      chatStream: {
        subscribe: (handlers: {
          onRuntimeWorkChanged?: (event: { taskId: string; deviceId?: string }) => void
        }) => {
          if (handlers.onRuntimeWorkChanged) workChangedHandlers.push(handlers.onRuntimeWorkChanged)
          return () => {
            const index = workChangedHandlers.indexOf(handlers.onRuntimeWorkChanged!)
            if (index >= 0) workChangedHandlers.splice(index, 1)
          }
        },
      },
    } as unknown as WorkbenchServices
    const i18n = createInstance()
    await i18n.init({
      lng: 'en',
      resources: { en: { common: enCommon } },
      defaultNS: 'common',
      interpolation: { escapeValue: false },
    })

    const selectCloudModel = async (name: string, reasoning?: 'low' | 'high') => {
      await selectModelOption(name)
      if (screen.queryByTestId('model-switch-warning-confirm-button')) {
        await user.click(screen.getByTestId('model-switch-warning-confirm-button'))
      }
      if (reasoning) {
        if (!screen.queryByTestId('model-selector-menu')) {
          await user.click(screen.getByTestId('model-selector-button'))
        }
        await user.click(await screen.findByTestId(`model-control-reasoning-${reasoning}`))
      }
      if (screen.queryByTestId('model-selector-menu')) await user.keyboard('{Escape}')
    }

    render(
      <I18nextProvider i18n={i18n}>
        <WorkbenchContext.Provider
          value={
            {
              services,
              state: {
                devices: [],
                user: { id: 42, preferences: { follow_up_behavior: 'guide' } },
              },
            } as unknown as WorkbenchContextValue
          }
        >
          <StandInConversation
            api={standInApi}
            services={services}
            userId={42}
            deviceId={address.deviceId}
            scope="shared:17:team:weekly"
            settings={undefined}
          />
        </WorkbenchContext.Provider>
      </I18nextProvider>
    )

    await waitFor(() =>
      expect(screen.getByTestId('model-selector-button')).toHaveTextContent('ModelA')
    )
    // Choose B with low reasoning and send; B's persisted writeback has not arrived yet.
    await selectCloudModel('ModelB', 'low')
    setComposerValue(screen.getByTestId('chat-message-input'), '第一条发往 B')
    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(1))
    expect(mocks.sendRuntimePaneMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        modelId: 'ModelB',
        modelOptions: expect.objectContaining({ reasoning: 'low' }),
      }),
      expect.any(Object)
    )

    // Before B's writeback lands, switch to C with high reasoning.
    await selectCloudModel('ModelC', 'high')
    expect(screen.getByTestId('model-selector-button')).toHaveTextContent('ModelC')

    // Now B's delayed save result arrives via runtime_work_changed; it must not clobber C or its newer reasoning option.
    persistedTask = makePersistedTask(modelB.name, 'low')
    const readsBeforeWriteback = readTask.mock.calls.length
    await act(async () => {
      mocks.lifecycleSnapshot = {
        derived: { isRunning: false, isTurnActive: false },
        turn: { id: null },
      }
      workChangedHandlers.forEach(handler => handler({ taskId, deviceId: address.deviceId }))
    })
    await waitFor(() => expect(readTask.mock.calls.length).toBeGreaterThan(readsBeforeWriteback))
    expect(screen.getByTestId('model-selector-button')).toHaveTextContent('ModelC')

    setComposerValue(screen.getByTestId('chat-message-input'), '第二条应发往 C')
    await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(2))
    expect(mocks.sendRuntimePaneMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        address: expect.objectContaining({ taskId }),
        message: '第二条应发往 C',
        modelId: 'ModelC',
        modelType: 'public',
        modelOptions: expect.objectContaining({
          reasoning: 'high',
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
        }),
      }),
      expect.any(Object)
    )

    // Option-only edit before C's delayed writeback arrives must also win over C's older reasoning value.
    await user.click(screen.getByTestId('model-selector-button'))
    await user.click(await screen.findByTestId('model-control-reasoning-low'))
    if (screen.queryByTestId('model-selector-menu')) await user.keyboard('{Escape}')
    persistedTask = makePersistedTask(modelC.name, 'high')
    const readsBeforeOptionWriteback = readTask.mock.calls.length
    await act(async () => {
      mocks.lifecycleSnapshot = {
        derived: { isRunning: false, isTurnActive: false },
        turn: { id: null },
      }
      workChangedHandlers.forEach(handler => handler({ taskId, deviceId: address.deviceId }))
    })
    await waitFor(() =>
      expect(readTask.mock.calls.length).toBeGreaterThan(readsBeforeOptionWriteback)
    )
    setComposerValue(screen.getByTestId('chat-message-input'), '第三条应保留 low 思考强度')
    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(3))
    expect(mocks.sendRuntimePaneMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: '第三条应保留 low 思考强度',
        modelId: 'ModelC',
        modelOptions: expect.objectContaining({ reasoning: 'low' }),
      }),
      expect.any(Object)
    )
  })

  it('prefers fresh readTask detail over a stale workbench list entry when reopening and sending in a shared conversation', async () => {
    const user = userEvent.setup()
    mocks.realComposer = true
    mocks.useActualModelExecutionFields = true
    mocks.globalModelReady = false

    const staleNativeModel = {
      runtime: 'codex' as const,
      provider: 'openai',
      model_id: 'gpt-6.1-sol',
      label: 'ChatGPT Sol',
      is_default: true,
    }
    const freshCloudModel: UnifiedModel = {
      name: 'Huoshan',
      displayName: 'Huoshan',
      modelId: 'huoshan-upstream',
      type: 'public',
      provider: 'openai',
      namespace: 'default',
      resourceUserId: 0,
      config: {
        protocol: 'openai-responses',
        ui: { reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
      },
    }
    const taskId = 'stand-in-chat-42-shared-17-team-weekly'
    const staleSelection: ModelSelectionConfig = {
      modelName: staleNativeModel.model_id,
      modelType: 'runtime',
      options: {
        codexProviderId: 'openai',
        reasoning: 'low',
      },
    }
    const freshSelection: ModelSelectionConfig = {
      modelName: freshCloudModel.name,
      modelType: 'public',
      options: {
        reasoning: 'high',
        collaborationMode: 'plan',
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '0',
      },
    }
    mocks.activeModelSelection = staleSelection
    mocks.lifecycleSnapshot = {
      task: {
        threadId: 'shared-thread-1',
        modelSelection: staleSelection,
        runtimeHandle: {
          threadId: 'shared-thread-1',
          activeModelProvider: { threadId: 'shared-thread-1', provider: 'openai' },
          modelSelection: staleSelection,
        },
      },
      derived: { isRunning: false, isTurnActive: false },
      turn: { id: null },
    }
    const staleReminderItem = {
      key: `${address.deviceId}\0${taskId}`,
      address: { deviceId: address.deviceId, taskId },
      task: {
        taskId,
        runtime: 'codex',
        threadId: 'shared-thread-1',
        workspacePath: '/tmp/shared-workspace',
        modelSelection: staleSelection,
        runtimeHandle: {
          threadId: 'shared-thread-1',
          activeModelProvider: { threadId: 'shared-thread-1', provider: 'openai' },
          modelSelection: staleSelection,
        },
      },
      workspace: {
        deviceId: address.deviceId,
        workspacePath: '/tmp/shared-workspace',
        tasks: [],
      },
      projectName: 'Shared',
    } as unknown as (typeof EMPTY_RUNTIME_TASK_REMINDERS.items)[number]

    const standInApi = {
      readTask: vi.fn(async () => ({
        success: true,
        deviceId: address.deviceId,
        task: {
          taskId,
          runtime: 'codex',
          threadId: 'shared-thread-1',
          workspacePath: '/tmp/shared-workspace',
          modelSelection: freshSelection,
          runtimeHandle: {
            threadId: 'shared-thread-1',
            activeModelProvider: { threadId: 'shared-thread-1', provider: 'router' },
            modelSelection: freshSelection,
          },
        },
      })),
      conversation: vi.fn(),
      catalog: vi.fn(async () => ({ models: [staleNativeModel] })),
      remoteRoleBranches: vi.fn(async () => ({ items: [] })),
      cancelRoleWork: vi.fn(),
      retryRoleWork: vi.fn(),
    } as unknown as StandInExecutorApi
    const services = {
      standInApi,
      modelApi: { listModels: vi.fn(async () => ({ data: [freshCloudModel] })) },
    } as unknown as WorkbenchServices
    const i18n = createInstance()
    await i18n.init({
      lng: 'en',
      resources: { en: { common: enCommon } },
      defaultNS: 'common',
      interpolation: { escapeValue: false },
    })

    render(
      <I18nextProvider i18n={i18n}>
        <RuntimeTaskRemindersContext.Provider
          value={{ ...EMPTY_RUNTIME_TASK_REMINDERS, items: [staleReminderItem] }}
        >
          <WorkbenchContext.Provider
            value={
              {
                services,
                state: {
                  devices: [],
                  user: { id: 42, preferences: { follow_up_behavior: 'guide' } },
                },
              } as unknown as WorkbenchContextValue
            }
          >
            <StandInConversation
              api={standInApi}
              services={services}
              userId={42}
              deviceId={address.deviceId}
              scope="shared:17:team:weekly"
              settings={undefined}
            />
          </WorkbenchContext.Provider>
        </RuntimeTaskRemindersContext.Provider>
      </I18nextProvider>
    )

    await waitFor(() =>
      expect(screen.getByTestId('model-selector-button')).toHaveTextContent('Huoshan')
    )
    setComposerValue(screen.getByTestId('chat-message-input'), '使用最新会话详情的模型发送')
    await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        address: expect.objectContaining({ taskId }),
        message: '使用最新会话详情的模型发送',
        modelId: 'Huoshan',
        modelType: 'public',
        modelOptions: expect.objectContaining({
          reasoning: 'high',
          collaborationMode: 'plan',
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
        }),
      }),
      expect.any(Object)
    )
    expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).not.toHaveProperty('startNewSession')
  })

  it('keeps confirmed empty modelSelection during failed reload instead of falling back to stale workbench list', async () => {
    const user = userEvent.setup()
    mocks.realComposer = true
    mocks.useActualModelExecutionFields = true
    mocks.globalModelReady = false

    const staleNativeModel = {
      runtime: 'codex' as const,
      provider: 'openai',
      model_id: 'gpt-6.1-sol',
      label: 'ChatGPT Sol',
      is_default: true,
    }
    const cloudModel: UnifiedModel = {
      name: 'Huoshan',
      displayName: 'Huoshan',
      modelId: 'huoshan-upstream',
      type: 'public',
      provider: 'openai',
      namespace: 'default',
      resourceUserId: 0,
      config: { protocol: 'openai-responses' },
    }
    const taskId = 'stand-in-chat-42-shared-17-team-weekly'
    const staleSelection: ModelSelectionConfig = {
      modelName: staleNativeModel.model_id,
      modelType: 'runtime',
      options: { codexProviderId: 'openai' },
    }
    mocks.activeModelSelection = staleSelection
    mocks.lifecycleSnapshot = {
      task: {
        threadId: 'shared-thread-1',
        modelSelection: staleSelection,
        runtimeHandle: {
          threadId: 'shared-thread-1',
          activeModelProvider: { threadId: 'shared-thread-1', provider: 'openai' },
          modelSelection: staleSelection,
        },
      },
      derived: { isRunning: false, isTurnActive: false },
      turn: { id: null },
    }
    const staleReminderItem = {
      key: `${address.deviceId}\0${taskId}`,
      address: { deviceId: address.deviceId, taskId },
      task: {
        taskId,
        runtime: 'codex',
        threadId: 'shared-thread-1',
        workspacePath: '/tmp/shared-workspace',
        modelSelection: staleSelection,
        runtimeHandle: {
          threadId: 'shared-thread-1',
          activeModelProvider: { threadId: 'shared-thread-1', provider: 'openai' },
          modelSelection: staleSelection,
        },
      },
      workspace: {
        deviceId: address.deviceId,
        workspacePath: '/tmp/shared-workspace',
        tasks: [],
      },
      projectName: 'Shared',
    } as unknown as (typeof EMPTY_RUNTIME_TASK_REMINDERS.items)[number]

    let deferNextRead = false
    let rejectPendingReload: ((error: Error) => void) | null = null
    const workChangedHandlers: Array<(event: { taskId: string; deviceId?: string }) => void> = []
    const readTask = vi.fn(async () => {
      if (deferNextRead) {
        return await new Promise<never>((_, reject) => {
          rejectPendingReload = reject
        })
      }
      return {
        success: true,
        deviceId: address.deviceId,
        task: {
          taskId,
          runtime: 'codex',
          threadId: 'shared-thread-1',
          workspacePath: '/tmp/shared-workspace',
          modelSelection: null,
          runtimeHandle: {
            threadId: 'shared-thread-1',
            activeModelProvider: { threadId: 'shared-thread-1', provider: 'router' },
          },
        },
      }
    })
    const standInApi = {
      readTask,
      conversation: vi.fn(),
      catalog: vi.fn(async () => ({ models: [staleNativeModel] })),
      remoteRoleBranches: vi.fn(async () => ({ items: [] })),
      cancelRoleWork: vi.fn(),
      retryRoleWork: vi.fn(),
    } as unknown as StandInExecutorApi
    const services = {
      standInApi,
      modelApi: { listModels: vi.fn(async () => ({ data: [cloudModel] })) },
      chatStream: {
        subscribe: (handlers: {
          onRuntimeWorkChanged?: (event: { taskId: string; deviceId?: string }) => void
        }) => {
          if (handlers.onRuntimeWorkChanged) workChangedHandlers.push(handlers.onRuntimeWorkChanged)
          return () => {
            const index = workChangedHandlers.indexOf(handlers.onRuntimeWorkChanged!)
            if (index >= 0) workChangedHandlers.splice(index, 1)
          }
        },
      },
    } as unknown as WorkbenchServices
    const i18n = createInstance()
    await i18n.init({
      lng: 'en',
      resources: { en: { common: enCommon } },
      defaultNS: 'common',
      interpolation: { escapeValue: false },
    })

    render(
      <I18nextProvider i18n={i18n}>
        <RuntimeTaskRemindersContext.Provider
          value={{ ...EMPTY_RUNTIME_TASK_REMINDERS, items: [staleReminderItem] }}
        >
          <WorkbenchContext.Provider
            value={
              {
                services,
                state: {
                  devices: [],
                  user: { id: 42, preferences: { follow_up_behavior: 'guide' } },
                },
              } as unknown as WorkbenchContextValue
            }
          >
            <StandInConversation
              api={standInApi}
              services={services}
              userId={42}
              deviceId={address.deviceId}
              scope="shared:17:team:weekly"
              settings={undefined}
            />
          </WorkbenchContext.Provider>
        </RuntimeTaskRemindersContext.Provider>
      </I18nextProvider>
    )

    await waitFor(() =>
      expect(screen.getByTestId('model-selector-button')).toHaveTextContent('Huoshan')
    )
    deferNextRead = true
    const readsBeforeReload = readTask.mock.calls.length
    await act(async () => {
      workChangedHandlers.forEach(handler => handler({ taskId, deviceId: address.deviceId }))
    })
    await waitFor(() => expect(readTask.mock.calls.length).toBeGreaterThan(readsBeforeReload))
    await waitFor(() => expect(rejectPendingReload).not.toBeNull())
    expect(screen.getByTestId('model-selector-button')).toHaveTextContent('Huoshan')

    await act(async () => {
      rejectPendingReload?.(new Error('temporary read failure'))
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.getByTestId('stand-in-conversation-retry')).toBeVisible())
    expect(screen.getByTestId('model-selector-button')).toHaveTextContent('Huoshan')

    setComposerValue(screen.getByTestId('chat-message-input'), '刷新失败后仍用确认状态发送')
    await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledOnce())
    expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        address: expect.objectContaining({ taskId }),
        modelId: 'Huoshan',
        modelType: 'public',
      }),
      expect.any(Object)
    )
    expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).not.toHaveProperty('startNewSession')
  })

  it('keeps mismatched persisted model provider unavailable instead of binding to another provider', async () => {
    mocks.realComposer = true
    mocks.useActualModelExecutionFields = true
    mocks.globalModelReady = false

    const openaiModel = {
      runtime: 'codex' as const,
      provider: 'openai',
      model_id: 'gpt-6.1-sol',
      label: 'ChatGPT Sol',
      is_default: true,
    }
    const taskId = 'stand-in-chat-42-shared-17-team-weekly'
    const mismatchedSelection: ModelSelectionConfig = {
      modelName: 'gpt-6.1-sol',
      modelType: 'runtime',
      options: {
        codexProviderId: 'openai',
        runnerModelProvider: 'company',
      },
    }
    const standInApi = {
      readTask: vi.fn(async () => ({
        success: true,
        deviceId: address.deviceId,
        task: {
          taskId,
          runtime: 'codex',
          threadId: 'shared-thread-1',
          workspacePath: '/tmp/shared-workspace',
          modelSelection: mismatchedSelection,
          runtimeHandle: {
            threadId: 'shared-thread-1',
            modelSelection: mismatchedSelection,
          },
        },
      })),
      conversation: vi.fn(),
      catalog: vi.fn(async () => ({ models: [openaiModel] })),
      remoteRoleBranches: vi.fn(async () => ({ items: [] })),
      cancelRoleWork: vi.fn(),
      retryRoleWork: vi.fn(),
    } as unknown as StandInExecutorApi
    const services = {
      standInApi,
      modelApi: { listModels: vi.fn(async () => ({ data: [] })) },
    } as unknown as WorkbenchServices
    const i18n = createInstance()
    await i18n.init({
      lng: 'en',
      resources: { en: { common: enCommon } },
      defaultNS: 'common',
      interpolation: { escapeValue: false },
    })

    render(
      <I18nextProvider i18n={i18n}>
        <WorkbenchContext.Provider
          value={
            {
              services,
              state: {
                devices: [],
                user: { id: 42, preferences: { follow_up_behavior: 'guide' } },
              },
            } as unknown as WorkbenchContextValue
          }
        >
          <StandInConversation
            api={standInApi}
            services={services}
            userId={42}
            deviceId={address.deviceId}
            scope="shared:17:team:weekly"
            settings={undefined}
          />
        </WorkbenchContext.Provider>
      </I18nextProvider>
    )

    await waitFor(() =>
      expect(screen.getByText(enCommon.standIn.errors.model_unavailable)).toBeVisible()
    )
    setComposerValue(screen.getByTestId('chat-message-input'), '不应跨提供方发送')
    expect(screen.getByTestId('send-message-button')).toBeDisabled()
    expect(mocks.sendRuntimePaneMessage).not.toHaveBeenCalled()
  })

  it('keeps catalog models and selection index stable while a model catalog refresh is pending or fails without new entries', async () => {
    const nativeModel = {
      runtime: 'codex' as const,
      provider: 'openai',
      model_id: 'gpt-6.1-sol',
      label: 'ChatGPT Sol',
      is_default: true,
    }
    const cloudModel: UnifiedModel = {
      name: 'Huoshan',
      displayName: 'Huoshan',
      modelId: 'huoshan-upstream',
      type: 'public',
      provider: 'openai',
      namespace: 'default',
      resourceUserId: 0,
      config: { protocol: 'openai-responses' },
    }
    let rejectNativeRefresh: ((error: Error) => void) | null = null
    let rejectCloudRefresh: ((error: Error) => void) | null = null
    let nativeCalls = 0
    let cloudCalls = 0
    const standInApi = {
      catalog: vi.fn(() => {
        nativeCalls += 1
        if (nativeCalls === 1) return Promise.resolve({ models: [nativeModel] })
        return new Promise((_, reject) => {
          rejectNativeRefresh = reject
        })
      }),
    } as unknown as StandInExecutorApi
    const services = {
      standInApi,
      modelApi: {
        listModels: vi.fn(() => {
          cloudCalls += 1
          if (cloudCalls === 1) return Promise.resolve({ data: [cloudModel] })
          return new Promise((_, reject) => {
            rejectCloudRefresh = reject
          })
        }),
      },
    } as unknown as WorkbenchServices
    const settings: WorkspaceStandInSettings = {
      executionDeviceId: address.deviceId,
      enabled: true,
      prompt: '',
      version: 0,
    }

    const { result } = renderHook(() =>
      useStandInConversationModel(services, settings, true, {
        conversationKey: 'shared-1',
        selection: { modelName: 'Huoshan', modelType: 'public' },
      })
    )

    await waitFor(() => expect(result.current.models).toHaveLength(2))
    const initialModels = result.current.models
    const initialFindModel = result.current.findModel

    act(() => {
      result.current.refreshModelCatalog()
    })
    await waitFor(() => expect(nativeCalls).toBe(2))
    await waitFor(() => expect(cloudCalls).toBe(2))
    expect(result.current.models).toBe(initialModels)
    expect(result.current.findModel).toBe(initialFindModel)

    await act(async () => {
      rejectNativeRefresh?.(new Error('native refresh failed'))
      rejectCloudRefresh?.(new Error('cloud refresh failed'))
      await Promise.resolve()
    })
    await waitFor(() => expect(result.current.error).toBeTruthy())
    expect(result.current.models).toBe(initialModels)
    expect(result.current.findModel).toBe(initialFindModel)
  })

  it('adopts a newer lifecycle thread after a legacy cross-provider switch while detail reload is delayed or fails', async () => {
    const user = userEvent.setup()
    mocks.realComposer = true
    mocks.useActualModelExecutionFields = true
    mocks.globalModelReady = false

    const nativeModel = {
      runtime: 'codex' as const,
      provider: 'openai',
      model_id: 'gpt-6.1-sol',
      label: 'ChatGPT Sol',
      is_default: true,
    }
    const cloudModel: UnifiedModel = {
      name: 'Huoshan',
      displayName: 'Huoshan',
      modelId: 'huoshan-upstream',
      type: 'public',
      provider: 'openai',
      namespace: 'default',
      resourceUserId: 0,
      config: { protocol: 'openai-responses' },
    }
    const taskId = 'stand-in-chat-42-shared-17-team-weekly'
    const nativeSelection: ModelSelectionConfig = {
      modelName: nativeModel.model_id,
      modelType: 'runtime',
      options: { codexProviderId: 'openai' },
    }
    const cloudSelection: ModelSelectionConfig = {
      modelName: cloudModel.name,
      modelType: 'public',
      options: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '0',
      },
    }
    const initialTask = {
      taskId,
      runtime: 'codex' as const,
      threadId: 'thread-1',
      workspacePath: '/tmp/shared-workspace',
      modelSelection: nativeSelection,
      runtimeHandle: {
        threadId: 'thread-1',
        activeModelProvider: { threadId: 'thread-1', provider: 'openai' },
        modelSelection: nativeSelection,
      },
    }
    mocks.lifecycleSnapshot = {
      task: initialTask,
      derived: { isRunning: false, isTurnActive: false },
      turn: { id: null },
    }
    const reminderItem = {
      key: `${address.deviceId}\0${taskId}`,
      address: { deviceId: address.deviceId, taskId },
      task: initialTask,
      workspace: {
        deviceId: address.deviceId,
        workspacePath: '/tmp/shared-workspace',
        tasks: [],
      },
      projectName: 'Shared',
    } as unknown as (typeof EMPTY_RUNTIME_TASK_REMINDERS.items)[number]

    let deferNextRead = false
    let rejectPendingReload: ((error: Error) => void) | null = null
    const workChangedHandlers: Array<(event: { taskId: string; deviceId?: string }) => void> = []
    const readTask = vi.fn(async () => {
      if (deferNextRead) {
        return await new Promise<never>((_, reject) => {
          rejectPendingReload = reject
        })
      }
      return {
        success: true,
        deviceId: address.deviceId,
        task: initialTask,
      }
    })
    const standInApi = {
      readTask,
      conversation: vi.fn(),
      catalog: vi.fn(async () => ({ models: [nativeModel] })),
      remoteRoleBranches: vi.fn(async () => ({ items: [] })),
      cancelRoleWork: vi.fn(),
      retryRoleWork: vi.fn(),
    } as unknown as StandInExecutorApi
    const services = {
      standInApi,
      modelApi: { listModels: vi.fn(async () => ({ data: [cloudModel] })) },
      chatStream: {
        subscribe: (handlers: {
          onRuntimeWorkChanged?: (event: { taskId: string; deviceId?: string }) => void
        }) => {
          if (handlers.onRuntimeWorkChanged) workChangedHandlers.push(handlers.onRuntimeWorkChanged)
          return () => {
            const index = workChangedHandlers.indexOf(handlers.onRuntimeWorkChanged!)
            if (index >= 0) workChangedHandlers.splice(index, 1)
          }
        },
      },
    } as unknown as WorkbenchServices
    const i18n = createInstance()
    await i18n.init({
      lng: 'en',
      resources: { en: { common: enCommon } },
      defaultNS: 'common',
      interpolation: { escapeValue: false },
    })

    const selectModel = async (name: string) => {
      await selectModelOption(name)
      if (screen.queryByTestId('model-switch-warning-confirm-button')) {
        await user.click(screen.getByTestId('model-switch-warning-confirm-button'))
      }
      if (screen.queryByTestId('model-selector-menu')) await user.keyboard('{Escape}')
    }

    render(
      <I18nextProvider i18n={i18n}>
        <RuntimeTaskRemindersContext.Provider
          value={{ ...EMPTY_RUNTIME_TASK_REMINDERS, items: [reminderItem] }}
        >
          <WorkbenchContext.Provider
            value={
              {
                services,
                state: {
                  devices: [],
                  user: { id: 42, preferences: { follow_up_behavior: 'guide' } },
                },
              } as unknown as WorkbenchContextValue
            }
          >
            <StandInConversation
              api={standInApi}
              services={services}
              userId={42}
              deviceId={address.deviceId}
              scope="shared:17:team:weekly"
              settings={undefined}
            />
          </WorkbenchContext.Provider>
        </RuntimeTaskRemindersContext.Provider>
      </I18nextProvider>
    )

    await waitFor(() =>
      expect(screen.getByTestId('model-selector-button')).toHaveTextContent('ChatGPT Sol')
    )

    // Switch across providers (openai -> router) and send Turn 1; starts a new session from thread-1.
    await selectModel('Huoshan')
    setComposerValue(screen.getByTestId('chat-message-input'), '切换到云端模型发送')
    await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(1))
    expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).toMatchObject({
      modelId: 'Huoshan',
      modelType: 'public',
      startNewSession: true,
      expectedThreadId: 'thread-1',
    })

    // Lifecycle receives the rotated thread-2 snapshot (with closed thread-1 causal history)
    // while readTask reload stays delayed (pending).
    deferNextRead = true
    const readsBeforeReload = readTask.mock.calls.length
    await act(async () => {
      mocks.lifecycleSnapshot = {
        task: {
          taskId,
          threadId: 'thread-2',
          modelSelection: cloudSelection,
          runtimeHandle: {
            threadId: 'thread-2',
            conversationSessions: [{ threadId: 'thread-1', startedAt: 1, closedAt: 2 }],
            activeModelProvider: { threadId: 'thread-2', provider: 'router' },
            modelSelection: cloudSelection,
          },
        },
        derived: { isRunning: false, isTurnActive: false },
        turn: { id: null },
      }
      workChangedHandlers.forEach(handler => handler({ taskId, deviceId: address.deviceId }))
    })
    await waitFor(() => expect(readTask.mock.calls.length).toBeGreaterThan(readsBeforeReload))
    await waitFor(() => expect(rejectPendingReload).not.toBeNull())

    // Immediate follow-up on Huoshan while readTask reload is pending must stay on thread-2 without startNewSession.
    setComposerValue(screen.getByTestId('chat-message-input'), '详情刷新延迟时立即续发')
    await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(2))
    expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).toMatchObject({
      modelId: 'Huoshan',
      modelType: 'public',
    })
    expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).not.toHaveProperty('startNewSession')
    expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).not.toHaveProperty('expectedThreadId')

    // Now the delayed readTask reload fails; switching back to openai must target thread-2, never stale thread-1.
    await act(async () => {
      rejectPendingReload?.(new Error('detail reload failed'))
      mocks.lifecycleSnapshot = {
        task: {
          taskId,
          threadId: 'thread-2',
          modelSelection: cloudSelection,
          runtimeHandle: {
            threadId: 'thread-2',
            conversationSessions: [{ threadId: 'thread-1', startedAt: 1, closedAt: 2 }],
            activeModelProvider: { threadId: 'thread-2', provider: 'router' },
            modelSelection: cloudSelection,
          },
        },
        derived: { isRunning: false, isTurnActive: false },
        turn: { id: null },
      }
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.getByTestId('stand-in-conversation-retry')).toBeVisible())

    await selectModel('gpt-6.1-sol')
    setComposerValue(screen.getByTestId('chat-message-input'), '详情刷新失败后再切回 openai')
    await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(3))
    expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).toMatchObject({
      modelId: 'gpt-6.1-sol',
      modelType: 'runtime',
      startNewSession: true,
      expectedThreadId: 'thread-2',
    })
  })

  it('re-reads on unverifiable legacy thread conflict and avoids parent rerenders on unrelated lifecycle changes', async () => {
    const user = userEvent.setup()
    mocks.realComposer = true
    mocks.useActualModelExecutionFields = true
    mocks.globalModelReady = false

    const nativeModel = {
      runtime: 'codex' as const,
      provider: 'openai',
      model_id: 'gpt-6.1-sol',
      label: 'ChatGPT Sol',
      is_default: true,
    }
    const cloudModel: UnifiedModel = {
      name: 'Huoshan',
      displayName: 'Huoshan',
      modelId: 'huoshan-upstream',
      type: 'public',
      provider: 'openai',
      namespace: 'default',
      resourceUserId: 0,
      config: { protocol: 'openai-responses' },
    }
    const taskId = 'stand-in-chat-42-shared-17-team-weekly'
    const nativeSelection: ModelSelectionConfig = {
      modelName: nativeModel.model_id,
      modelType: 'runtime',
      options: { codexProviderId: 'openai' },
    }
    const cloudSelection: ModelSelectionConfig = {
      modelName: cloudModel.name,
      modelType: 'public',
      options: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '0',
      },
    }
    const currentTask = {
      taskId,
      runtime: 'codex' as const,
      threadId: 'thread-2',
      workspacePath: '/tmp/shared-workspace',
      modelSelection: cloudSelection,
      runtimeHandle: {
        threadId: 'thread-2',
        activeModelProvider: { threadId: 'thread-2', provider: 'router' },
        modelSelection: cloudSelection,
      },
    }
    mocks.lifecycleSnapshot = {
      task: currentTask,
      derived: { isRunning: false, isTurnActive: false },
      turn: { id: null },
    }

    let resolveRevalidationRead: (() => void) | null = null
    let holdNextRead = false
    const readTask = vi.fn(async () => {
      if (holdNextRead) {
        await new Promise<void>(resolve => {
          resolveRevalidationRead = resolve
        })
      }
      return {
        success: true,
        deviceId: address.deviceId,
        task: currentTask,
      }
    })
    const standInApi = {
      readTask,
      conversation: vi.fn(),
      catalog: vi.fn(async () => ({ models: [nativeModel] })),
      remoteRoleBranches: vi.fn(async () => ({ items: [] })),
      cancelRoleWork: vi.fn(),
      retryRoleWork: vi.fn(),
    } as unknown as StandInExecutorApi
    const services = {
      standInApi,
      modelApi: { listModels: vi.fn(async () => ({ data: [cloudModel] })) },
    } as unknown as WorkbenchServices
    const i18n = createInstance()
    await i18n.init({
      lng: 'en',
      resources: { en: { common: enCommon } },
      defaultNS: 'common',
      interpolation: { escapeValue: false },
    })

    const onStandInRender = vi.fn(() => null)
    render(
      <I18nextProvider i18n={i18n}>
        <RuntimeTaskRemindersContext.Provider value={EMPTY_RUNTIME_TASK_REMINDERS}>
          <WorkbenchContext.Provider
            value={
              {
                services,
                state: {
                  devices: [],
                  user: { id: 42, preferences: { follow_up_behavior: 'guide' } },
                },
              } as unknown as WorkbenchContextValue
            }
          >
            <StandInConversation
              api={standInApi}
              services={services}
              userId={42}
              deviceId={address.deviceId}
              scope="shared:17:team:weekly"
              settings={undefined}
              renderDetails={onStandInRender}
            />
          </WorkbenchContext.Provider>
        </RuntimeTaskRemindersContext.Provider>
      </I18nextProvider>
    )

    await waitFor(() =>
      expect(screen.getByTestId('model-selector-button')).toHaveTextContent('Huoshan')
    )

    // Turn start, user-input status, and turn completion with unchanged model state must not rerender StandInConversation.
    const rendersBeforeTurnNoise = onStandInRender.mock.calls.length
    await act(async () => {
      mocks.lifecycleSnapshot = {
        task: { ...currentTask },
        derived: { isRunning: true, isTurnActive: true },
        turn: { id: 'turn-1' },
      }
    })
    await act(async () => {
      mocks.lifecycleSnapshot = {
        task: { ...currentTask },
        derived: { isRunning: false, isTurnActive: false },
        turn: { id: null },
      }
    })
    expect(onStandInRender.mock.calls.length).toBe(rendersBeforeTurnNoise)

    // A late stale list arrives with thread-1 and no verifiable revision/time: do not overwrite thread-2; re-read instead.
    holdNextRead = true
    const readsBeforeConflict = readTask.mock.calls.length
    setComposerValue(screen.getByTestId('chat-message-input'), '等待重新确认当前会话')
    await act(async () => {
      mocks.lifecycleSnapshot = {
        task: {
          taskId,
          threadId: 'thread-1',
          modelSelection: nativeSelection,
          runtimeHandle: {
            threadId: 'thread-1',
            activeModelProvider: { threadId: 'thread-1', provider: 'openai' },
            modelSelection: nativeSelection,
          },
        },
        derived: { isRunning: false, isTurnActive: false },
        turn: { id: null },
      }
    })
    await waitFor(() => expect(readTask.mock.calls.length).toBeGreaterThan(readsBeforeConflict))
    await waitFor(() => expect(resolveRevalidationRead).not.toBeNull())
    expect(screen.getByTestId('model-selector-button')).toHaveTextContent('Huoshan')
    expect(screen.getByTestId('send-message-button')).toBeDisabled()
    expect(standInApi.conversation).not.toHaveBeenCalled()

    await act(async () => {
      resolveRevalidationRead?.()
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())

    // Switching provider after revalidation must target confirmed thread-2, never the stale late thread-1.
    await selectModelOption('gpt-6.1-sol')
    if (screen.queryByTestId('model-switch-warning-confirm-button')) {
      await user.click(screen.getByTestId('model-switch-warning-confirm-button'))
    }
    if (screen.queryByTestId('model-selector-menu')) await user.keyboard('{Escape}')
    await user.click(screen.getByTestId('send-message-button'))
    await waitFor(() => expect(mocks.sendRuntimePaneMessage).toHaveBeenCalledTimes(1))
    expect(mocks.sendRuntimePaneMessage.mock.lastCall?.[0]).toMatchObject({
      modelId: 'gpt-6.1-sol',
      modelType: 'runtime',
      startNewSession: true,
      expectedThreadId: 'thread-2',
    })
  })

  it('surfaces a retry affordance when consecutive unverifiable conflicts exhaust automatic re-reads and recovers on retry', async () => {
    const user = userEvent.setup()
    mocks.realComposer = true
    mocks.useActualModelExecutionFields = true
    mocks.globalModelReady = false

    const cloudModel: UnifiedModel = {
      name: 'Huoshan',
      displayName: 'Huoshan',
      modelId: 'huoshan-upstream',
      type: 'public',
      provider: 'openai',
      namespace: 'default',
      resourceUserId: 0,
      config: { protocol: 'openai-responses' },
    }
    const taskId = 'stand-in-chat-42-shared-17-team-weekly'
    const cloudSelection: ModelSelectionConfig = {
      modelName: cloudModel.name,
      modelType: 'public',
      options: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '0',
      },
    }
    const confirmedTask = {
      taskId,
      runtime: 'codex' as const,
      threadId: 'thread-current',
      workspacePath: '/tmp/shared-workspace',
      modelSelection: cloudSelection,
      runtimeHandle: {
        threadId: 'thread-current',
        activeModelProvider: { threadId: 'thread-current', provider: 'router' },
        modelSelection: cloudSelection,
      },
    }
    const makeConflictingLifecycle = (threadId: string) => ({
      task: {
        taskId,
        threadId,
        modelSelection: cloudSelection,
        runtimeHandle: {
          threadId,
          activeModelProvider: { threadId, provider: 'router' },
          modelSelection: cloudSelection,
        },
      },
      derived: { isRunning: false, isTurnActive: false },
      turn: { id: null },
    })

    const pendingReads: Array<() => void> = []
    const readTask = vi.fn(
      () =>
        new Promise<{
          success: true
          deviceId: string
          task: typeof confirmedTask
        }>(resolve => {
          pendingReads.push(() =>
            resolve({
              success: true,
              deviceId: address.deviceId,
              task: confirmedTask,
            })
          )
        })
    )
    const standInApi = {
      readTask,
      conversation: vi.fn(),
      catalog: vi.fn(async () => ({ models: [] })),
      remoteRoleBranches: vi.fn(async () => ({ items: [] })),
      cancelRoleWork: vi.fn(),
      retryRoleWork: vi.fn(),
    } as unknown as StandInExecutorApi
    const services = {
      standInApi,
      modelApi: { listModels: vi.fn(async () => ({ data: [cloudModel] })) },
    } as unknown as WorkbenchServices
    const i18n = createInstance()
    await i18n.init({
      lng: 'en',
      resources: { en: { common: enCommon } },
      defaultNS: 'common',
      interpolation: { escapeValue: false },
    })

    render(
      <I18nextProvider i18n={i18n}>
        <WorkbenchContext.Provider
          value={
            {
              services,
              state: {
                devices: [],
                user: { id: 42, preferences: { follow_up_behavior: 'guide' } },
              },
            } as unknown as WorkbenchContextValue
          }
        >
          <StandInConversation
            api={standInApi}
            services={services}
            userId={42}
            deviceId={address.deviceId}
            scope="shared:17:team:weekly"
            settings={undefined}
          />
        </WorkbenchContext.Provider>
      </I18nextProvider>
    )

    // First read starts; conflicting thread-a arrives while it is in flight -> triggers auto re-read #1.
    await waitFor(() => expect(pendingReads).toHaveLength(1))
    expect(readTask).toHaveBeenCalledTimes(1)
    await act(async () => {
      mocks.lifecycleSnapshot = makeConflictingLifecycle('thread-a')
      pendingReads.shift()?.()
      await Promise.resolve()
    })
    await waitFor(() => expect(readTask).toHaveBeenCalledTimes(2))
    expect(pendingReads).toHaveLength(1)

    // Conflicting thread-b arrives while auto re-read #1 is in flight -> triggers auto re-read #2.
    await act(async () => {
      mocks.lifecycleSnapshot = makeConflictingLifecycle('thread-b')
      pendingReads.shift()?.()
      await Promise.resolve()
    })
    await waitFor(() => expect(readTask).toHaveBeenCalledTimes(3))
    expect(pendingReads).toHaveLength(1)

    // Conflicting thread-c arrives while auto re-read #2 is in flight -> exhausts cap and shows retry.
    await act(async () => {
      mocks.lifecycleSnapshot = makeConflictingLifecycle('thread-c')
      pendingReads.shift()?.()
      await Promise.resolve()
    })
    await waitFor(() => expect(pendingReads).toHaveLength(0))
    expect(readTask).toHaveBeenCalledTimes(3)

    await waitFor(() => expect(screen.getByTestId('stand-in-conversation-retry')).toBeVisible())
    setComposerValue(screen.getByTestId('chat-message-input'), '达到上限后重试恢复发送')
    expect(screen.getByTestId('send-message-button')).toBeDisabled()

    // Clicking retry triggers a fresh readTask that validates against thread-c and unlocks Send.
    await user.click(screen.getByTestId('stand-in-conversation-retry'))
    await waitFor(() => expect(pendingReads.length).toBeGreaterThanOrEqual(1))
    await act(async () => {
      pendingReads.shift()?.()
      await Promise.resolve()
    })

    await waitFor(() =>
      expect(screen.queryByTestId('stand-in-conversation-retry')).not.toBeInTheDocument()
    )
    await waitFor(() => expect(screen.getByTestId('send-message-button')).toBeEnabled())
  })
})
