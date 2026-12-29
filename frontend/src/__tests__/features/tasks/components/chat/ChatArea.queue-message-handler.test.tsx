import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { TaskDetail, Team } from '@/types/api'

import { ChatArea } from '@/features/tasks/components/chat'
import { userApis } from '@/apis/user'

const mockChatInputCard = jest.fn((_props: Record<string, unknown>) => (
  <div data-testid="chat-input-card" />
))
const mockAddExistingAttachment = jest.fn()
const mockHandleFileSelect = jest.fn()
const mockHandleAttachmentRemove = jest.fn()
const mockHandleTeamChange = jest.fn()
const mockSetSelectedDeviceId = jest.fn()
const mockSelectTask = jest.fn()
const mockRouterReplace = jest.fn()
const mockResetAttachment = jest.fn()
const mockResetContexts = jest.fn()
const mockResetSkills = jest.fn()
const mockRestoreDefaultTeam = jest.fn()

const defaultStreamHandlers = {
  pendingTaskId: null,
  isStreaming: false,
  canQueueMessage: false,
  queuedMessageCount: 0,
  queuedMessages: [] as Array<{
    id: string
    displayMessage: string
    status: 'queued' | 'sending' | 'failed'
    error?: string
  }>,
  cancelQueuedMessage: jest.fn(),
  isStopping: false,
  hasPendingUserMessage: false,
  handleSendMessage: jest.fn(),
  handleSendMessageWithModel: jest.fn(),
  handleRetry: jest.fn(),
  handleCancelTask: jest.fn(),
  stopStream: jest.fn(),
  resetStreamingState: jest.fn(),
}

let streamHandlersMock = { ...defaultStreamHandlers }
const readyTeam = { id: 5, name: 'Ready agent', agent_type: 'chat' } as Team
let selectedTaskDetailMock: TaskDetail | null = null
let mockTaskInputMessage = ''
let mockSearchParams: URLSearchParams | undefined = new URLSearchParams()
let mockAttachments: Array<{ id: number }> = []
let mockSelectedContexts: Array<{ id: number; name: string; type: string }> = []
let mockSelectedSkills: Array<{ name: string; namespace: string; is_public: boolean }> = []
const mockSetTaskInputMessage = jest.fn()
let chatStatusIndicatorMock = {
  enabled: false,
  display: null,
  currentTaskId: null as number | null,
  isCompacting: false,
}
const mockMessagesArea = jest.fn((_: Record<string, unknown>) => (
  <div data-testid="messages-area" />
))

jest.mock('next/navigation', () => ({
  useSearchParams: () => mockSearchParams,
  useRouter: () => ({ push: jest.fn(), replace: mockRouterReplace }),
  usePathname: () => '/chat',
}))

jest.mock('@/contexts/DeviceContext', () => ({
  useDevices: () => ({
    selectedDeviceId: 'device-1',
    setSelectedDeviceId: mockSetSelectedDeviceId,
  }),
}))

jest.mock('@/features/inbox', () => ({
  QueueMessageHandler: () => <div data-testid="queue-message-handler" />,
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key, getCurrentLanguage: () => 'en' }),
}))

jest.mock('@/features/tasks/hooks/useChatStatusIndicator', () => ({
  useChatStatusIndicator: () => chatStatusIndicatorMock,
}))

jest.mock('@/features/tasks/components/chat/useChatAreaState', () => ({
  useChatAreaState: () => ({
    selectedTeam: selectedTaskDetailMock?.team ?? null,
    handleTeamChange: mockHandleTeamChange,
    findDefaultTeamForMode: jest.fn(),
    defaultTeam: null,
    restoreDefaultTeam: mockRestoreDefaultTeam,
    isUsingDefaultTeam: false,
    selectedModel: null,
    setSelectedModel: jest.fn(),
    forceOverride: false,
    setForceOverride: jest.fn(),
    selectedRepo: null,
    setSelectedRepo: jest.fn(),
    selectedBranch: null,
    setSelectedBranch: jest.fn(),
    effectiveRequiresWorkspace: false,
    setRequiresWorkspaceOverride: jest.fn(),
    taskInputMessage: mockTaskInputMessage,
    setTaskInputMessage: mockSetTaskInputMessage,
    setIsLoading: jest.fn(),
    isLoading: false,
    enableDeepThinking: false,
    setEnableDeepThinking: jest.fn(),
    enableClarification: false,
    setEnableClarification: jest.fn(),
    enableCorrectionMode: false,
    enableCorrectionWebSearch: false,
    correctionModelId: null,
    correctionModelName: null,
    handleCorrectionModeToggle: jest.fn(),
    externalApiParams: {},
    handleExternalApiParamsChange: jest.fn(),
    handleAppModeChange: jest.fn(),
    attachmentState: {
      attachments: mockAttachments,
      uploadingFiles: new Map(),
      errors: new Map(),
    },
    resetAttachment: mockResetAttachment,
    isAttachmentReadyToSend: true,
    shouldHideToolbarStatus: false,
    shouldHideChatInput: false,
    selectedContexts: mockSelectedContexts,
    resetContexts: mockResetContexts,
    setSelectedContexts: jest.fn(),
    addExistingAttachment: mockAddExistingAttachment,
    handleFileSelect: mockHandleFileSelect,
    handleAttachmentRemove: mockHandleAttachmentRemove,
    setIsDragging: jest.fn(),
    isDragging: false,
    randomTip: 'tip',
    randomSlogan: 'slogan',
  }),
}))

jest.mock('@/features/tasks/components/chat/useChatStreamHandlers', () => ({
  useChatStreamHandlers: () => streamHandlersMock,
}))

jest.mock('@/features/tasks/session/TaskSession', () => ({
  useTaskSession: () => ({
    selectedTaskDetail: selectedTaskDetailMock,
    selectedTask: selectedTaskDetailMock,
    selectTask: mockSelectTask,
    accessDenied: false,
    taskState: {
      taskId: selectedTaskDetailMock?.id,
      messages: new Map(),
      runtime: { taskStatus: selectedTaskDetailMock?.status },
    },
  }),
  useOptionalTaskSession: () => ({
    sendMessage: jest.fn(),
  }),
}))

jest.mock('@/features/projects/contexts/projectContext', () => ({
  useProjectContext: () => ({
    projects: [],
    projectTaskIds: new Set(),
    isWorkspaceEnabled: false,
  }),
}))

jest.mock(
  '@/features/tasks/components/message/MessagesArea',
  () =>
    function MockMessagesArea(props: Record<string, unknown>) {
      return mockMessagesArea(props)
    }
)
jest.mock('@/features/tasks/components/chat/QuickAccessCards', () => ({
  QuickAccessCards: (props: {
    onTeamSelect: (team: Team) => void
    onPhraseSelect: (phrase: string) => void
    onPresetSelect?: (selection: unknown) => void
  }) => (
    <div data-testid="quick-access-cards">
      <button
        type="button"
        data-testid="quick-phrase-trigger"
        onClick={() => props.onPhraseSelect('quick phrase')}
      >
        Quick phrase
      </button>
      <button
        type="button"
        data-testid="quick-preset-trigger"
        onClick={() =>
          props.onPresetSelect?.({
            launcher: {
              key: 'system:create_ppt',
              type: 'system_function',
              title: 'Create PPT',
              team: { id: 12 },
              targetPage: 'chat',
              inputPresets: [],
            },
            preset: {
              id: 'roadmap',
              title: 'Roadmap',
              prompt: 'make roadmap',
              source_attachment_ids: [300],
            },
          })
        }
      >
        Quick preset
      </button>
      <button
        type="button"
        data-testid="quick-preset-title-trigger"
        onClick={() =>
          props.onPresetSelect?.({
            launcher: {
              key: 'system:quick_site',
              type: 'system_function',
              title: 'Quick Site',
              team: { id: 12 },
              targetPage: 'chat',
              inputPresets: [],
            },
            preset: {
              id: 'internal_vote',
              title: 'Build an internal voting site',
              prompt: null,
              source_attachment_ids: [],
            },
          })
        }
      >
        Quick preset without prompt
      </button>
      <button
        type="button"
        data-testid="quick-team-trigger"
        onClick={() =>
          props.onTeamSelect({
            id: 12,
            name: 'openai-advanced-claudecode-team',
            displayName: 'OpenAI Advanced ClaudeCode Team',
            description: '',
            bots: [
              {
                bot_id: 1,
                bot_prompt: '',
                bot: {
                  shell_type: 'ClaudeCode',
                  agent_config: {
                    protocol: 'openai',
                  },
                },
              },
            ],
            workflow: {},
            is_active: true,
            user_id: 1,
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z',
            agent_type: 'claude',
          })
        }
      >
        Quick team
      </button>
    </div>
  ),
}))
jest.mock('@/features/tasks/components/chat/SloganDisplay', () => ({
  SloganDisplay: () => <div data-testid="slogan-display" />,
}))
jest.mock('@/features/tasks/components/input/ChatInputCard', () => ({
  ChatInputCard: (props: Record<string, unknown>) => mockChatInputCard(props),
}))
jest.mock(
  '@/features/tasks/components/chat/PipelineStageIndicator',
  () =>
    function MockPipelineStageIndicator() {
      return <div data-testid="pipeline-stage-indicator" />
    }
)
jest.mock('@/features/tasks/components/chat/ScrollToBottomIndicator', () => ({
  ScrollToBottomIndicator: () => <div data-testid="scroll-to-bottom-indicator" />,
}))
jest.mock('@/features/tasks/components/chat/ScrollbarMarkers', () => ({
  ScrollbarMarkers: () => <div data-testid="scrollbar-markers" />,
}))
jest.mock('@/features/knowledge/document/components/GuidedQuestions', () => ({
  GuidedQuestions: () => <div data-testid="guided-questions" />,
}))
jest.mock('@/features/tasks/components/text-selection', () => ({
  QuoteProvider: function MockQuoteProvider({ children }: { children: React.ReactNode }) {
    return <>{children}</>
  },
  SelectionTooltip: function MockSelectionTooltip() {
    return null
  },
  useQuote: () => ({
    quote: null,
    clearQuote: jest.fn(),
    formatQuoteForMessage: (message: string) => message,
  }),
}))
jest.mock('@/features/tasks/components/hooks/useScrollManagement', () => ({
  useScrollManagement: () => ({
    scrollContainerRef: { current: null },
    isUserNearBottomRef: { current: true },
    showScrollIndicator: false,
    scrollToBottom: jest.fn(),
    handleMessagesContentChange: jest.fn(),
  }),
}))
jest.mock('@/features/tasks/components/hooks/useFloatingInput', () => ({
  useFloatingInput: () => ({
    chatAreaRef: { current: null },
    floatingInputRef: { current: null },
    inputControlsRef: { current: null },
    floatingMetrics: { left: 0, width: 0 },
    inputHeight: 0,
    controlsContainerWidth: 0,
  }),
}))
jest.mock('@/apis/attachments', () => ({
  getAttachment: jest.fn(),
  getFileExtension: (filename: string) => filename.slice(filename.lastIndexOf('.')),
  isAudioExtension: (extension: string) => ['.mp3', '.m4a'].includes(extension),
  isImageExtension: (extension: string) => ['.jpg', '.jpeg', '.png', '.webp'].includes(extension),
  isVideoExtension: (extension: string) => ['.mp4', '.mov'].includes(extension),
  formatsToAcceptString: jest.fn(() => 'image/*'),
}))
let mockCurrentUser: { id: number } | null = null
jest.mock('@/features/common/UserContext', () => ({ useUser: () => ({ user: mockCurrentUser }) }))

jest.mock('@/apis/user', () => ({
  userApis: {
    prepareQuickLaunchPreset: jest.fn(),
  },
}))
jest.mock('@/features/tasks/components/hooks/useAttachmentUpload', () => ({
  useAttachmentUpload: () => ({
    handleDragEnter: jest.fn(),
    handleDragLeave: jest.fn(),
    handleDragOver: jest.fn(),
    handleDrop: jest.fn(),
    handlePasteFile: jest.fn(),
  }),
}))
jest.mock('@/lib/scheme', () => ({
  useSchemeMessageActions: jest.fn(),
}))
jest.mock('@/features/tasks/components/params', () => ({
  QueryParamAutoSend: () => <div data-testid="query-param-auto-send" />,
}))
jest.mock('@/features/tasks/hooks/useSkillSelector', () => ({
  useSkillSelector: () => ({
    availableSkills: [],
    teamSkillNames: [],
    preloadedSkillNames: [],
    selectedSkillNames: mockSelectedSkills.map(skill => skill.name),
    selectedSkills: mockSelectedSkills,
    toggleSkill: jest.fn(),
    resetSkills: mockResetSkills,
    setSelectedSkillNames: jest.fn(),
  }),
}))
jest.mock('@/features/tasks/hooks/useModelSelection', () => ({
  useModelSelection: () => ({
    selectedModel: null,
    isLoading: false,
    selectModelByKey: jest.fn(),
  }),
}))
jest.mock('@/features/tasks/components/selector/ModelSelector', () => ({
  allBotsHavePredefinedModel: () => true,
}))

describe('ChatArea queue message handler mounting', () => {
  beforeEach(() => {
    mockCurrentUser = null
    window.history.replaceState({}, '', '/chat')
    streamHandlersMock = { ...defaultStreamHandlers }
    selectedTaskDetailMock = null
    mockTaskInputMessage = ''
    mockSearchParams = new URLSearchParams()
    mockAttachments = []
    mockSelectedContexts = []
    mockSelectedSkills = []
    chatStatusIndicatorMock = {
      enabled: false,
      display: null,
      currentTaskId: null,
      isCompacting: false,
    }
    mockMessagesArea.mockClear()
    mockSetTaskInputMessage.mockClear()
    mockChatInputCard.mockClear()
    mockAddExistingAttachment.mockClear()
    mockHandleFileSelect.mockClear()
    mockHandleAttachmentRemove.mockClear()
    mockHandleTeamChange.mockClear()
    mockSetSelectedDeviceId.mockClear()
    mockSelectTask.mockClear()
    mockRouterReplace.mockClear()
    mockResetAttachment.mockClear()
    mockResetContexts.mockClear()
    mockResetSkills.mockClear()
    mockRestoreDefaultTeam.mockClear()
    ;(
      userApis as unknown as { prepareQuickLaunchPreset: jest.Mock }
    ).prepareQuickLaunchPreset.mockReset()
  })

  it('mounts QueueMessageHandler for chat mode', () => {
    render(<ChatArea teams={[]} isTeamsLoading={false} taskType="chat" showRepositorySelector />)
    expect(screen.getByTestId('queue-message-handler')).toBeInTheDocument()
  })

  it('keeps the selected team and code mode after consuming a quick launch preset', async () => {
    mockSearchParams = new URLSearchParams({
      teamId: '12',
      quickLauncher: 'system:quick_site',
      quickPreset: 'internal_vote',
      agent: 'code',
    })
    mockRouterReplace.mockImplementationOnce((href: string) => {
      mockSearchParams = new URL(href, 'http://localhost').searchParams
    })

    render(<ChatArea teams={[]} isTeamsLoading={false} taskType="code" showRepositorySelector />)

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith('/chat?teamId=12&agent=code')
    })
  })

  it('renders chat mode when search params are unavailable', () => {
    mockSearchParams = undefined

    render(<ChatArea teams={[]} isTeamsLoading={false} taskType="chat" showRepositorySelector />)

    expect(screen.getByTestId('queue-message-handler')).toBeInTheDocument()
  })

  it('mounts QueueMessageHandler for code mode', () => {
    render(<ChatArea teams={[]} isTeamsLoading={false} taskType="code" showRepositorySelector />)
    expect(screen.getByTestId('queue-message-handler')).toBeInTheDocument()
  })

  it('mounts QueueMessageHandler for task mode', () => {
    render(
      <ChatArea teams={[]} isTeamsLoading={false} taskType="task" showRepositorySelector={false} />
    )
    expect(screen.getByTestId('queue-message-handler')).toBeInTheDocument()
  })

  it('passes compacting wait message into MessagesArea while compacting', () => {
    chatStatusIndicatorMock = {
      enabled: true,
      display: null,
      currentTaskId: 42,
      isCompacting: true,
    }

    render(<ChatArea teams={[]} isTeamsLoading={false} taskType="chat" showRepositorySelector />)

    expect(mockMessagesArea).toHaveBeenCalledWith(
      expect.objectContaining({ waitingMessage: 'common:chat_status.compacting' })
    )
  })

  it('passes queued send availability to ChatInputCard for a running task', () => {
    streamHandlersMock = {
      ...defaultStreamHandlers,
      isStreaming: true,
      canQueueMessage: true,
    }
    selectedTaskDetailMock = {
      id: 42,
      team: readyTeam,
      status: 'RUNNING',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail

    render(
      <ChatArea teams={[readyTeam]} isTeamsLoading={false} taskType="chat" showRepositorySelector />
    )

    expect(mockChatInputCard).toHaveBeenCalledWith(
      expect.objectContaining({ canQueueMessage: true, canSubmit: true, queuedMessages: [] })
    )
  })

  it('passes queued message cancellation to ChatInputCard', () => {
    const cancelQueuedMessage = jest.fn()
    const queuedMessages = [
      {
        id: '42:local-user-1',
        displayMessage: 'next question',
        status: 'queued' as const,
      },
    ]
    streamHandlersMock = {
      ...defaultStreamHandlers,
      isStreaming: true,
      canQueueMessage: true,
      queuedMessages,
      cancelQueuedMessage,
    }
    selectedTaskDetailMock = {
      id: 42,
      status: 'RUNNING',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail

    render(<ChatArea teams={[]} isTeamsLoading={false} taskType="chat" showRepositorySelector />)

    expect(mockChatInputCard).toHaveBeenCalledWith(
      expect.objectContaining({
        queuedMessages,
        onCancelQueuedMessage: cancelQueuedMessage,
      })
    )
  })

  it('keeps submit disabled while streaming when queueing is unavailable', () => {
    streamHandlersMock = {
      ...defaultStreamHandlers,
      isStreaming: true,
      canQueueMessage: false,
    }
    selectedTaskDetailMock = {
      id: 42,
      team: readyTeam,
      status: 'RUNNING',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail

    render(
      <ChatArea teams={[readyTeam]} isTeamsLoading={false} taskType="chat" showRepositorySelector />
    )

    expect(mockChatInputCard).toHaveBeenCalledWith(
      expect.objectContaining({ canQueueMessage: false, canSubmit: false })
    )
  })

  it('fills a quick phrase directly and requests focus at the end when input is empty', async () => {
    render(<ChatArea teams={[]} isTeamsLoading={false} taskType="chat" showRepositorySelector />)

    fireEvent.click(screen.getByTestId('quick-phrase-trigger'))

    expect(mockSetTaskInputMessage).toHaveBeenCalledWith('quick phrase')
    expect(screen.queryByText('quick_launch.overwrite_confirm_title')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(mockChatInputCard).toHaveBeenLastCalledWith(
        expect.objectContaining({ focusInputAtEndSignal: 1 })
      )
    })
  })

  it('opens a new task draft without sending an external capability request', async () => {
    const onExternalDraftConsumed = jest.fn()
    const replaceStateSpy = jest.spyOn(window.history, 'replaceState')

    render(
      <ChatArea
        teams={[]}
        isTeamsLoading={false}
        taskType="knowledge"
        showRepositorySelector={false}
        externalDraftRequest={{
          requestId: 'presentation-1',
          message: '请根据当前选中的知识库文档生成PPT',
        }}
        onExternalDraftConsumed={onExternalDraftConsumed}
      />
    )

    await waitFor(() => {
      expect(mockSelectTask).toHaveBeenCalledWith(null)
      expect(mockSetTaskInputMessage).toHaveBeenCalledWith('请根据当前选中的知识库文档生成PPT')
    })
    expect(mockResetAttachment).toHaveBeenCalledTimes(1)
    expect(mockResetContexts).toHaveBeenCalledTimes(1)
    expect(mockResetSkills).toHaveBeenCalledTimes(1)
    expect(mockRestoreDefaultTeam).toHaveBeenCalledTimes(1)
    expect(replaceStateSpy).not.toHaveBeenCalled()
    expect(mockRouterReplace).not.toHaveBeenCalled()
    expect(defaultStreamHandlers.handleSendMessage).not.toHaveBeenCalled()
    expect(onExternalDraftConsumed).toHaveBeenCalledWith('presentation-1')
    await waitFor(() => {
      expect(mockChatInputCard).toHaveBeenLastCalledWith(
        expect.objectContaining({ focusInputAtEndSignal: 1 })
      )
    })
    replaceStateSpy.mockRestore()
  })

  it('clears every task id alias while preserving unrelated query parameters', async () => {
    window.history.replaceState(
      { marker: 'knowledge-task' },
      '',
      '/chat?taskId=41&task_id=42&taskid=43&view=notebook&source=knowledge#section'
    )
    mockSearchParams = new URLSearchParams(
      'taskId=41&task_id=42&taskid=43&view=notebook&source=knowledge'
    )
    const replaceStateSpy = jest.spyOn(window.history, 'replaceState')
    selectedTaskDetailMock = {
      id: 41,
      status: 'COMPLETED',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail

    render(
      <ChatArea
        teams={[]}
        isTeamsLoading={false}
        taskType="knowledge"
        showRepositorySelector={false}
        externalDraftRequest={{
          requestId: 'presentation-with-task',
          message: '请根据当前选中的知识库文档生成PPT',
        }}
      />
    )

    await waitFor(() => {
      expect(mockSelectTask).toHaveBeenCalledWith(null)
      expect(mockSetTaskInputMessage).toHaveBeenCalledWith('请根据当前选中的知识库文档生成PPT')
    })
    expect(replaceStateSpy).toHaveBeenCalledWith(
      { marker: 'knowledge-task' },
      '',
      '/chat?view=notebook&source=knowledge#section'
    )
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(
      '/chat?view=notebook&source=knowledge#section'
    )
    expect(mockRouterReplace).not.toHaveBeenCalled()
    replaceStateSpy.mockRestore()
  })

  it('keeps the current task and draft when starting a PPT draft is cancelled', () => {
    mockTaskInputMessage = '尚未发送的内容'
    mockSearchParams = new URLSearchParams('taskId=42')

    render(
      <ChatArea
        teams={[]}
        isTeamsLoading={false}
        taskType="knowledge"
        showRepositorySelector={false}
        externalDraftRequest={{
          requestId: 'presentation-cancel',
          message: '请根据当前选中的知识库文档生成PPT',
        }}
      />
    )

    expect(screen.getByText('knowledge_draft.confirm_title')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('knowledge-draft-cancel'))

    expect(mockRouterReplace).not.toHaveBeenCalled()
    expect(mockSelectTask).not.toHaveBeenCalled()
    expect(mockResetAttachment).not.toHaveBeenCalled()
    expect(mockResetContexts).not.toHaveBeenCalled()
    expect(mockResetSkills).not.toHaveBeenCalled()
    expect(mockSetTaskInputMessage).not.toHaveBeenCalled()
  })

  it('clears the existing composer state after confirming a new PPT draft', async () => {
    mockAttachments = [{ id: 101 }]
    mockSelectedContexts = [{ id: 12, name: '其他知识库', type: 'knowledge_base' }]
    mockSelectedSkills = [{ name: 'other-skill', namespace: 'default', is_public: false }]
    mockSearchParams = new URLSearchParams('taskId=42')
    window.history.replaceState({}, '', '/chat?taskId=42')

    render(
      <ChatArea
        teams={[]}
        isTeamsLoading={false}
        taskType="knowledge"
        showRepositorySelector={false}
        externalDraftRequest={{
          requestId: 'presentation-confirm',
          message: '请根据当前选中的知识库文档生成PPT',
        }}
      />
    )

    expect(screen.getByText('knowledge_draft.confirm_title')).toBeInTheDocument()
    expect(mockSelectTask).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('knowledge-draft-confirm'))

    await waitFor(() => {
      expect(mockSelectTask).toHaveBeenCalledWith(null)
      expect(mockResetAttachment).toHaveBeenCalledTimes(1)
      expect(mockResetContexts).toHaveBeenCalledTimes(1)
      expect(mockResetSkills).toHaveBeenCalledTimes(1)
      expect(mockSetTaskInputMessage).toHaveBeenCalledWith('请根据当前选中的知识库文档生成PPT')
    })
    expect(window.location.pathname + window.location.search).toBe('/chat')
    expect(mockRouterReplace).not.toHaveBeenCalled()
    expect(defaultStreamHandlers.handleSendMessage).not.toHaveBeenCalled()
  })

  it('consumes the same external draft request only once', async () => {
    const onExternalDraftConsumed = jest.fn()
    const request = {
      requestId: 'presentation-1',
      message: '请根据当前选中的知识库文档生成PPT',
    }
    const { rerender } = render(
      <ChatArea
        teams={[]}
        isTeamsLoading={false}
        taskType="knowledge"
        showRepositorySelector={false}
        externalDraftRequest={request}
        onExternalDraftConsumed={onExternalDraftConsumed}
      />
    )

    rerender(
      <ChatArea
        teams={[]}
        isTeamsLoading={false}
        taskType="knowledge"
        showRepositorySelector={false}
        externalDraftRequest={{ ...request }}
        onExternalDraftConsumed={onExternalDraftConsumed}
      />
    )

    expect(mockSelectTask).toHaveBeenCalledTimes(1)
    expect(onExternalDraftConsumed).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(mockSetTaskInputMessage).toHaveBeenCalledWith('请根据当前选中的知识库文档生成PPT')
    })
  })

  it('asks before overwriting existing input with a quick phrase', async () => {
    mockTaskInputMessage = 'existing input'

    render(<ChatArea teams={[]} isTeamsLoading={false} taskType="chat" showRepositorySelector />)

    fireEvent.click(screen.getByTestId('quick-phrase-trigger'))

    expect(mockSetTaskInputMessage).not.toHaveBeenCalledWith('quick phrase')
    expect(screen.getByText('quick_launch.overwrite_confirm_title')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('quick-phrase-overwrite-confirm'))

    expect(mockSetTaskInputMessage).toHaveBeenCalledWith('quick phrase')
    await waitFor(() => {
      expect(mockChatInputCard).toHaveBeenLastCalledWith(
        expect.objectContaining({ focusInputAtEndSignal: 1 })
      )
    })
  })

  it('uses the preset title when the preset prompt is empty', () => {
    render(<ChatArea teams={[]} isTeamsLoading={false} taskType="chat" showRepositorySelector />)

    fireEvent.click(screen.getByTestId('quick-preset-title-trigger'))

    expect(mockSetTaskInputMessage).toHaveBeenCalledWith('Build an internal voting site')
  })

  it('prepares and displays quick launch preset attachments', async () => {
    ;(
      userApis as unknown as { prepareQuickLaunchPreset: jest.Mock }
    ).prepareQuickLaunchPreset.mockResolvedValue({
      function_id: 'create_ppt',
      preset_id: 'roadmap',
      attachments: [
        {
          id: 901,
          filename: 'roadmap-template.pdf',
          file_size: 2048,
          mime_type: 'application/pdf',
          status: 'ready',
          text_length: 120,
          error_message: null,
          error_code: null,
          subtask_id: null,
          file_extension: '.pdf',
          created_at: '2026-06-04T00:00:00Z',
        },
      ],
    })

    render(<ChatArea teams={[]} isTeamsLoading={false} taskType="chat" showRepositorySelector />)

    fireEvent.click(screen.getByTestId('quick-preset-trigger'))

    await waitFor(() => {
      expect(
        (userApis as unknown as { prepareQuickLaunchPreset: jest.Mock }).prepareQuickLaunchPreset
      ).toHaveBeenCalledWith({
        function_id: 'create_ppt',
        preset_id: 'roadmap',
      })
    })
    expect(mockAddExistingAttachment).toHaveBeenCalledWith({
      id: 901,
      filename: 'roadmap-template.pdf',
      file_size: 2048,
      mime_type: 'application/pdf',
      status: 'ready',
      text_length: 120,
      error_message: null,
      error_code: null,
      subtask_id: null,
      file_extension: '.pdf',
      created_at: '2026-06-04T00:00:00Z',
    })
    expect(mockSetTaskInputMessage).toHaveBeenCalledWith('make roadmap')
  })

  it('keeps quick launch preset attachments when the user uploads another file', async () => {
    ;(
      userApis as unknown as { prepareQuickLaunchPreset: jest.Mock }
    ).prepareQuickLaunchPreset.mockResolvedValue({
      function_id: 'create_ppt',
      preset_id: 'roadmap',
      attachments: [
        {
          id: 901,
          filename: 'roadmap-template.pdf',
          file_size: 2048,
          mime_type: 'application/pdf',
          status: 'ready',
          text_length: 120,
          error_message: null,
          error_code: null,
          subtask_id: null,
          file_extension: '.pdf',
          created_at: '2026-06-04T00:00:00Z',
        },
      ],
    })

    render(<ChatArea teams={[]} isTeamsLoading={false} taskType="chat" showRepositorySelector />)

    fireEvent.click(screen.getByTestId('quick-preset-trigger'))
    await waitFor(() => {
      expect(mockAddExistingAttachment).toHaveBeenCalled()
    })

    const inputProps = mockChatInputCard.mock.calls.at(-1)?.[0] as {
      onFileSelect: (files: File | File[]) => Promise<void>
    }
    const file = new File(['manual'], 'manual.txt', { type: 'text/plain' })
    await act(async () => {
      await inputProps.onFileSelect(file)
    })

    expect(mockHandleFileSelect).toHaveBeenCalledWith(file)
    expect(mockHandleAttachmentRemove).not.toHaveBeenCalledWith(901)
  })

  it('adds quick launch preset attachments when user attachments already exist', async () => {
    mockAttachments = [{ id: 700 }]
    ;(
      userApis as unknown as { prepareQuickLaunchPreset: jest.Mock }
    ).prepareQuickLaunchPreset.mockResolvedValue({
      function_id: 'create_ppt',
      preset_id: 'roadmap',
      attachments: [
        {
          id: 901,
          filename: 'roadmap-template.pdf',
          file_size: 2048,
          mime_type: 'application/pdf',
          status: 'ready',
          text_length: 120,
          error_message: null,
          error_code: null,
          subtask_id: null,
          file_extension: '.pdf',
          created_at: '2026-06-04T00:00:00Z',
        },
      ],
    })

    render(<ChatArea teams={[]} isTeamsLoading={false} taskType="chat" showRepositorySelector />)

    fireEvent.click(screen.getByTestId('quick-preset-trigger'))

    await waitFor(() => {
      expect(
        (userApis as unknown as { prepareQuickLaunchPreset: jest.Mock }).prepareQuickLaunchPreset
      ).toHaveBeenCalledWith({
        function_id: 'create_ppt',
        preset_id: 'roadmap',
      })
    })
    expect(mockAddExistingAttachment).toHaveBeenCalledWith(expect.objectContaining({ id: 901 }))
    expect(mockHandleAttachmentRemove).not.toHaveBeenCalledWith(700)
  })

  it('leaves device mode when quick action selects a ClaudeCode team with non-Claude protocol', () => {
    render(
      <ChatArea teams={[]} isTeamsLoading={false} taskType="task" showRepositorySelector={false} />
    )

    fireEvent.click(screen.getByTestId('quick-team-trigger'))

    expect(mockSetSelectedDeviceId).toHaveBeenCalledWith(null)
    expect(mockHandleTeamChange).toHaveBeenCalledWith(
      expect.objectContaining({ id: 12, agent_type: 'claude' })
    )
  })

  it('submits to the stream handler for queueing when a pending task is already streaming', async () => {
    const handleSendMessage = jest.fn().mockResolvedValue(undefined)
    streamHandlersMock = {
      ...defaultStreamHandlers,
      isStreaming: true,
      canQueueMessage: true,
      handleSendMessage,
    }
    selectedTaskDetailMock = {
      id: 42,
      team: readyTeam,
      status: 'PENDING',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail

    render(
      <ChatArea teams={[readyTeam]} isTeamsLoading={false} taskType="chat" showRepositorySelector />
    )

    const latestProps = mockChatInputCard.mock.calls.at(-1)?.[0] as {
      handleSendMessage: (message?: string) => Promise<void>
    }

    await act(async () => {
      await latestProps.handleSendMessage('follow up while streaming')
    })

    expect(handleSendMessage).toHaveBeenCalledWith('follow up while streaming', undefined)
  })

  it.each([true, false, undefined])('gates a device task link on server ownership %s', owner => {
    mockCurrentUser = { id: 7 }
    selectedTaskDetailMock = {
      id: 42,
      team: readyTeam,
      status: 'COMPLETED',
      device_id: 'device',
      user: { id: 7 },
      is_group_owner: owner,
    } as TaskDetail
    render(
      <ChatArea teams={[readyTeam]} isTeamsLoading={false} taskType="chat" showRepositorySelector />
    )
    expect(screen.queryByTestId('continue-platform-task-in-wework')).not.toBeInTheDocument()
    expect(Boolean(screen.queryByTestId('task-copy-web-link'))).toBe(owner === true)
  })

  it('keeps submit available for queueing while a pending user message is in state', () => {
    streamHandlersMock = {
      ...defaultStreamHandlers,
      isStreaming: true,
      canQueueMessage: true,
      hasPendingUserMessage: true,
    }
    selectedTaskDetailMock = {
      id: 42,
      team: readyTeam,
      status: 'RUNNING',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail

    render(
      <ChatArea teams={[readyTeam]} isTeamsLoading={false} taskType="chat" showRepositorySelector />
    )

    expect(mockChatInputCard).toHaveBeenCalledWith(
      expect.objectContaining({ canQueueMessage: true, canSubmit: true })
    )
  })
})
