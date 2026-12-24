import { act, renderHook, waitFor } from '@testing-library/react'
import type { ChatEventHandlers } from '@/contexts/SocketContext'
import { useChatStreamHandlers } from '@/features/tasks/components/chat/useChatStreamHandlers'
import type { UseChatStreamHandlersOptions } from '@/features/tasks/components/chat/useChatStreamHandlers'
import {
  createMessageSendQueue,
  type PreparedChatSend,
} from '@/features/tasks/session/messageSendQueue'
import type { TaskDetail, TaskDetailSubtask } from '@/types/api'
import type React from 'react'

const mockContextSendMessage = jest.fn()
const mockContextStopStream = jest.fn().mockResolvedValue(undefined)
const mockSetTaskInputMessage = jest.fn()
const mockResetAttachment = jest.fn()
const mockResetContexts = jest.fn()
const mockScrollToBottom = jest.fn()
const mockToast = jest.fn()
const mockSendChatGuidance = jest.fn().mockResolvedValue({ success: true })
const mockRegisterChatHandlers = jest.fn((_handlers: ChatEventHandlers) => jest.fn())
const mockRefreshSelectedTaskDetail = jest.fn()
const mockCheckHealth = jest.fn().mockResolvedValue(undefined)
const mockRefreshProjects = jest.fn()
const mockRouterPush = jest.fn()
let mockMessageSendQueue: ReturnType<typeof createMessageSendQueue<PreparedChatSend>>

let isMachineStreamingMock = true
let hasRuntimeStatusMock = true
let derivedIsStreamingMock: boolean | undefined
let activeStreamSubtaskIdMock: number | undefined = 77
let taskInputMessageMock = 'next question'
let currentTaskIdMock: number | null = 42
let searchParamsMock = new URLSearchParams()
let selectedTaskDetailMock: TaskDetail | null = {
  id: 42,
  status: 'RUNNING',
  is_group_chat: false,
  subtasks: [],
} as unknown as TaskDetail

const getTaskStatusMock = () => selectedTaskDetailMock?.status ?? 'COMPLETED'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockRouterPush }),
  useSearchParams: () => searchParamsMock,
  usePathname: () => '/chat',
}))

jest.mock('@/features/tasks/session/TaskSession', () => ({
  useTaskSession: () => ({
    currentTaskId: currentTaskIdMock,
    messageSendQueue: mockMessageSendQueue,
    selectedTaskDetail: selectedTaskDetailMock,
    refreshTasks: jest.fn(),
    refreshSelectedTaskDetail: mockRefreshSelectedTaskDetail,
    markTaskAsViewed: jest.fn(),
    sendMessage: mockContextSendMessage,
    stopStream: mockContextStopStream,
    recoverCurrentTask: mockCheckHealth,
    taskState: {
      taskId: currentTaskIdMock ?? 0,
      phase: isMachineStreamingMock ? 'streaming' : 'ready',
      messages: new Map(),
      isStopping: false,
      runtime: {
        taskStatus: hasRuntimeStatusMock ? getTaskStatusMock() : undefined,
        activeStreamSubtaskId: activeStreamSubtaskIdMock,
      },
      derived: {
        isExecutionActive: getTaskStatusMock() === 'RUNNING' || getTaskStatusMock() === 'PENDING',
        isTerminal:
          getTaskStatusMock() === 'COMPLETED' ||
          getTaskStatusMock() === 'FAILED' ||
          getTaskStatusMock() === 'CANCELLED',
        isStreaming: derivedIsStreamingMock ?? isMachineStreamingMock,
        shouldJoinRoom: false,
        canSendMessage: getTaskStatusMock() === 'COMPLETED',
        canQueueMessage: isMachineStreamingMock,
        canCancelTask: getTaskStatusMock() === 'RUNNING' || getTaskStatusMock() === 'PENDING',
        blocksQueuedDispatch:
          getTaskStatusMock() === 'RUNNING' || getTaskStatusMock() === 'PENDING',
      },
    },
  }),
}))

jest.mock('@/features/projects/contexts/projectContext', () => ({
  useProjectContext: () => ({
    projects: [],
    projectTaskIds: new Set(),
    refreshProjects: mockRefreshProjects,
    isWorkspaceEnabled: false,
  }),
}))

jest.mock('@wegent/chat-core', () => ({
  generateMessageId: () => 'local-user-1',
}))

jest.mock('@/contexts/SocketContext', () => ({
  useSocket: () => ({
    retryMessage: jest.fn(),
    sendChatGuidance: mockSendChatGuidance,
    registerChatHandlers: mockRegisterChatHandlers,
  }),
}))

jest.mock('@/contexts/DeviceContext', () => ({
  useDevices: () => ({ selectedDeviceId: null }),
}))

jest.mock('@/hooks/use-toast', () => ({
  useToast: () => ({ toast: mockToast }),
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

jest.mock('@/features/common/UserContext', () => ({
  useUser: () => ({ user: { id: 7 } }),
}))

jest.mock('@/hooks/useTraceAction', () => ({
  useTraceAction: () => ({
    traceAction: (_name: string, _attrs: Record<string, string>, fn: () => unknown) => fn(),
  }),
}))

function renderQueueableHook(overrides: Partial<UseChatStreamHandlersOptions> = {}) {
  return renderHook(() =>
    useChatStreamHandlers({
      selectedTeam: { id: 5, name: 'Team', agent_type: 'chat' } as never,
      selectedModel: null,
      forceOverride: false,
      setSelectedModel: jest.fn(),
      setForceOverride: jest.fn(),
      selectedRepo: null,
      selectedBranch: null,
      showRepositorySelector: false,
      effectiveRequiresWorkspace: false,
      taskInputMessage: taskInputMessageMock,
      setTaskInputMessage: mockSetTaskInputMessage,
      enableDeepThinking: false,
      enableClarification: false,
      externalApiParams: {},
      attachments: [
        {
          id: 11,
          filename: 'ready.txt',
          status: 'ready',
        },
      ] as never,
      resetAttachment: mockResetAttachment,
      isAttachmentReadyToSend: true,
      taskType: 'chat',
      shouldHideChatInput: false,
      scrollToBottom: mockScrollToBottom,
      selectedContexts: [],
      resetContexts: mockResetContexts,
      additionalSkills: [],
      ...overrides,
    })
  )
}

describe('useChatStreamHandlers queue integration', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockMessageSendQueue = createMessageSendQueue<PreparedChatSend>()
    isMachineStreamingMock = true
    hasRuntimeStatusMock = true
    derivedIsStreamingMock = undefined
    activeStreamSubtaskIdMock = 77
    taskInputMessageMock = 'next question'
    currentTaskIdMock = 42
    searchParamsMock = new URLSearchParams()
    selectedTaskDetailMock = {
      id: 42,
      status: 'RUNNING',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail
    mockSendChatGuidance.mockResolvedValue({ success: true })
  })

  it('passes only the running subtask owned by the task being stopped', async () => {
    activeStreamSubtaskIdMock = undefined
    const runningSubtask = {
      id: 46,
      task_id: 42,
      role: 'assistant',
      status: 'RUNNING',
      bots: [{ shell_type: 'Chat' }],
    } as unknown as TaskDetailSubtask
    const foreignSubtask = {
      id: 47,
      task_id: 99,
      role: 'assistant',
      status: 'RUNNING',
      bots: [{ shell_type: 'Chat' }],
    } as unknown as TaskDetailSubtask
    selectedTaskDetailMock = {
      id: 42,
      status: 'RUNNING',
      is_group_chat: false,
      team: { id: 5, name: 'Team' },
      subtasks: [runningSubtask, foreignSubtask],
    } as unknown as TaskDetail

    const { result } = renderQueueableHook()

    await act(async () => {
      await result.current.stopStream()
    })

    expect(mockContextStopStream).toHaveBeenCalledTimes(1)
    expect(mockContextStopStream).toHaveBeenCalledWith(
      42,
      [runningSubtask],
      expect.objectContaining({ id: 5, name: 'Team' })
    )
  })

  it('restores a queued follow-up after remounting and sends it once the original task is ready', async () => {
    const firstView = renderQueueableHook()
    await act(() => firstView.result.current.handleSendMessage())
    expect(firstView.result.current.queuedMessages[0]).toMatchObject({
      displayMessage: 'next question',
      status: 'queued',
    })
    firstView.unmount()

    isMachineStreamingMock = false
    currentTaskIdMock = 43
    selectedTaskDetailMock = null
    const otherView = renderQueueableHook()
    expect(otherView.result.current.queuedMessages).toEqual([])
    expect(mockContextSendMessage).not.toHaveBeenCalled()
    otherView.unmount()

    currentTaskIdMock = 42
    hasRuntimeStatusMock = false
    const returnedView = renderQueueableHook()
    expect(returnedView.result.current.queuedMessages[0]).toMatchObject({ status: 'queued' })
    expect(mockCheckHealth).toHaveBeenCalledTimes(1)
    expect(mockContextSendMessage).not.toHaveBeenCalled()

    let acknowledgeSend!: (taskId: number) => void
    mockContextSendMessage.mockReturnValueOnce(
      new Promise<number>(resolve => {
        acknowledgeSend = resolve
      })
    )
    hasRuntimeStatusMock = true
    returnedView.rerender()
    expect(mockContextSendMessage).toHaveBeenCalledTimes(1)
    expect(mockContextSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: 42, message: 'next question', attachment_ids: [11] }),
      expect.anything()
    )
    returnedView.unmount()

    const pendingView = renderQueueableHook()
    expect(pendingView.result.current.queuedMessages[0]).toMatchObject({ status: 'sending' })
    expect(mockContextSendMessage).toHaveBeenCalledTimes(1)
    await act(async () => acknowledgeSend(42))
    expect(pendingView.result.current.queuedMessages).toEqual([])
  })

  it('continues a prior request with its own attachments while preserving a pending draft', async () => {
    isMachineStreamingMock = false
    const view = renderQueueableHook({ isAttachmentReadyToSend: false })

    await act(() =>
      view.result.current.handleSendMessageWithModel(
        'original connector request',
        { name: 'ready-model', provider: 'openai', modelId: 'ready-model', type: 'user' },
        [{ id: 47, context_type: 'attachment', name: 'original.txt' } as never],
        { preserveDraft: true }
      )
    )

    expect(mockContextSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'original connector request', attachment_ids: [47] }),
      expect.anything()
    )
    expect(mockSetTaskInputMessage).not.toHaveBeenCalled()
    expect(mockResetAttachment).not.toHaveBeenCalled()
    expect(mockResetContexts).not.toHaveBeenCalled()
  })

  it.each(['normal', 'model-override'] as const)(
    'preserves the draft and attachments for %s submission until an agent is selected',
    async mode => {
      isMachineStreamingMock = false
      currentTaskIdMock = null
      selectedTaskDetailMock = null
      const overrides: Partial<UseChatStreamHandlersOptions> = { selectedTeam: null }
      const view = renderQueueableHook(overrides)
      const send = () =>
        mode === 'normal'
          ? view.result.current.handleSendMessage()
          : view.result.current.handleSendMessageWithModel('next question', {
              name: 'ready-model',
              provider: 'openai',
              modelId: 'ready-model',
              type: 'user',
            })

      await act(send)
      expect(mockContextSendMessage).not.toHaveBeenCalled()
      expect(mockSetTaskInputMessage).not.toHaveBeenCalled()
      expect(mockResetAttachment).not.toHaveBeenCalled()
      expect(mockResetContexts).not.toHaveBeenCalled()

      overrides.selectedTeam = { id: 5, name: 'Ready agent', agent_type: 'chat' } as never
      view.rerender()
      await act(send)
      expect(mockContextSendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ team_id: 5 }),
        expect.anything()
      )
    }
  )

  it('notifies the failed URL action and treats a manual retry as a normal send', async () => {
    isMachineStreamingMock = false
    currentTaskIdMock = null
    selectedTaskDetailMock = null
    mockContextSendMessage.mockRejectedValueOnce(new Error('Send failed'))
    const onFailure = jest.fn()
    const view = renderQueueableHook()

    await act(() =>
      view.result.current.handleSendMessage('Linked prompt', { urlAutoSend: { onFailure } })
    )

    expect(mockContextSendMessage).toHaveBeenCalledTimes(1)
    expect(onFailure).toHaveBeenCalledTimes(1)

    searchParamsMock = new URLSearchParams('conversationGroupId=31')
    view.rerender()
    mockContextSendMessage.mockImplementationOnce(async (_request, options) => {
      options.onMessageSent('local-user-1', 501)
      return 501
    })
    const retry = mockToast.mock.calls[0][0].action as React.ReactElement<{ onClick: () => void }>
    await act(async () => retry.props.onClick())

    expect(mockRouterPush).toHaveBeenCalledWith('?taskId=501')
    expect(onFailure).toHaveBeenCalledTimes(1)
  })

  it('repairs a stale task id in the URL after a message is accepted', async () => {
    isMachineStreamingMock = false
    currentTaskIdMock = 42
    searchParamsMock = new URLSearchParams('taskId=41')
    selectedTaskDetailMock = {
      id: 42,
      status: 'COMPLETED',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail
    mockContextSendMessage.mockImplementation(async (_request, options) => {
      options?.onMessageSent?.('local-user-1', 42, 77)
      return 42
    })

    const { result } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendMessage()
    })

    expect(mockRouterPush).toHaveBeenCalledWith('?taskId=42')
  })

  it.each([false, true])(
    'associates a new chat with its conversation group (URL auto-send: %s)',
    async autoSend => {
      isMachineStreamingMock = false
      activeStreamSubtaskIdMock = undefined
      currentTaskIdMock = null
      selectedTaskDetailMock = null
      searchParamsMock = new URLSearchParams({ conversationGroupId: '31' })
      if (autoSend) {
        searchParamsMock.set('q', 'Linked prompt')
        searchParamsMock.set('autoSend', 'true')
      }
      mockContextSendMessage.mockResolvedValueOnce(-1)

      const { result } = renderQueueableHook()

      await act(async () => {
        await result.current.handleSendMessage(
          autoSend ? 'Linked prompt' : undefined,
          autoSend ? { urlAutoSend: { onFailure: jest.fn() } } : undefined
        )
      })

      expect(mockContextSendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          project_id: 31,
          device_id: undefined,
        }),
        expect.any(Object)
      )

      const sendOptions = mockContextSendMessage.mock.calls[0][1]
      act(() => {
        sendOptions.onMessageSent('local-user-1', 501)
      })

      expect(mockRouterPush).toHaveBeenCalledWith(
        autoSend
          ? '?conversationGroupId=31&q=Linked+prompt&autoSend=true&taskId=501'
          : '?taskId=501'
      )
      expect(mockRefreshProjects).toHaveBeenCalledTimes(1)
    }
  )

  it('queues a follow-up outside the chat message stream while the active task is streaming', async () => {
    const { result } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendMessage()
    })

    expect(mockContextSendMessage).not.toHaveBeenCalled()
    expect(result.current.queuedMessages).toEqual([
      expect.objectContaining({
        id: '42:local-user-1',
        displayMessage: 'next question',
        status: 'queued',
      }),
    ])
    expect(mockSetTaskInputMessage).toHaveBeenCalledWith('')
    expect(mockResetAttachment).toHaveBeenCalled()
    expect(mockResetContexts).toHaveBeenCalled()
  })

  it('sends an interactive form answer immediately instead of queueing it', async () => {
    const { result } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendMessage('formatted answer', {
        interactiveFormAnswer: {
          type: 'interactive_form_question',
          tool_use_id: 'form-tool',
          task_id: 42,
          subtask_id: 77,
          success: true,
          status: 'answered',
          answers: { style: '电影感' },
        },
      })
    })

    expect(result.current.queuedMessages).toEqual([])
    expect(mockContextSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'formatted answer',
        interactive_form_answer: expect.objectContaining({
          tool_use_id: 'form-tool',
          message: 'formatted answer',
        }),
      }),
      expect.objectContaining({
        pendingUserMessage: 'formatted answer',
      })
    )
  })

  it('returns a cancelled queued follow-up to the input before it is dispatched', async () => {
    const { result, rerender } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendMessage()
    })

    mockSetTaskInputMessage.mockClear()
    taskInputMessageMock = ''
    rerender()

    act(() => {
      result.current.cancelQueuedMessage('42:local-user-1')
    })

    expect(result.current.queuedMessages).toEqual([])
    expect(mockSetTaskInputMessage).toHaveBeenCalledWith('next question')

    isMachineStreamingMock = false
    selectedTaskDetailMock = {
      id: 42,
      status: 'COMPLETED',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail
    rerender()

    await Promise.resolve()
    expect(mockContextSendMessage).not.toHaveBeenCalled()
  })

  it('merges a new queued input into the existing queued message and sends once', async () => {
    taskInputMessageMock = 'first question'
    const { result, rerender } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendMessage()
    })

    taskInputMessageMock = 'second question'
    rerender()

    await act(async () => {
      await result.current.handleSendMessage()
    })

    expect(result.current.queuedMessages).toEqual([
      expect.objectContaining({
        displayMessage: 'first question\n\nsecond question',
        status: 'queued',
      }),
    ])
    expect(mockContextSendMessage).not.toHaveBeenCalled()

    isMachineStreamingMock = false
    selectedTaskDetailMock = {
      id: 42,
      status: 'COMPLETED',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail
    rerender()

    await waitFor(() => {
      expect(mockContextSendMessage).toHaveBeenCalledTimes(1)
    })
    expect(mockContextSendMessage.mock.calls[0][0]).toMatchObject({
      message: 'first question\n\nsecond question',
    })
    expect(mockContextSendMessage.mock.calls[0][1]).toMatchObject({
      pendingUserMessage: 'first question\n\nsecond question',
    })
  })

  it('moves a queued follow-up back into the chat input for editing', async () => {
    const { result } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendMessage()
    })

    mockSetTaskInputMessage.mockClear()

    act(() => {
      result.current.editQueuedMessage('42:local-user-1')
    })

    expect(result.current.queuedMessages).toEqual([])
    expect(mockSetTaskInputMessage).toHaveBeenCalledWith('next question')
    expect(mockContextSendMessage).not.toHaveBeenCalled()
  })

  it('checks runtime health when stream ended but task status still blocks a queued message', async () => {
    const { result, rerender } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendMessage()
    })

    expect(result.current.queuedMessages).toHaveLength(1)

    mockRefreshSelectedTaskDetail.mockClear()
    mockCheckHealth.mockClear()
    isMachineStreamingMock = false
    selectedTaskDetailMock = {
      id: 42,
      status: 'RUNNING',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail
    rerender()

    await waitFor(() => {
      expect(mockCheckHealth).toHaveBeenCalledWith('queued-message-blocked')
    })
    expect(mockRefreshSelectedTaskDetail).not.toHaveBeenCalled()
    expect(mockContextSendMessage).not.toHaveBeenCalled()
  })

  it('does not expose queue availability for a pending task unless runtime has an active stream', () => {
    isMachineStreamingMock = false
    selectedTaskDetailMock = {
      id: 42,
      status: 'PENDING',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail

    const { result } = renderQueueableHook()

    expect(result.current.canQueueMessage).toBe(false)
  })

  it('does not show a destructive send error while the task is still pending', async () => {
    isMachineStreamingMock = false
    selectedTaskDetailMock = {
      id: 42,
      status: 'PENDING',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail
    mockContextSendMessage.mockRejectedValueOnce(new Error('Unknown error'))

    const { result } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendMessage()
    })

    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }))
    expect(mockCheckHealth).toHaveBeenCalledWith('manual-refresh')
    expect(mockRefreshSelectedTaskDetail).not.toHaveBeenCalled()
  })

  it('sends a ready attachment even when the text input is empty', async () => {
    isMachineStreamingMock = false
    taskInputMessageMock = ''
    selectedTaskDetailMock = {
      id: 42,
      status: 'COMPLETED',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail

    const { result } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendMessage()
    })

    expect(mockContextSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        message: '',
        attachment_ids: [11],
      }),
      expect.objectContaining({
        pendingUserMessage: '',
        pendingAttachments: [
          expect.objectContaining({
            id: 11,
            filename: 'ready.txt',
          }),
        ],
      })
    )
    expect(mockSetTaskInputMessage).toHaveBeenCalledWith('')
    expect(mockResetAttachment).toHaveBeenCalled()
    expect(mockResetContexts).toHaveBeenCalled()
  })

  it('uses the current task id for a follow-up while task detail is temporarily unavailable', async () => {
    isMachineStreamingMock = false
    activeStreamSubtaskIdMock = undefined
    selectedTaskDetailMock = null
    currentTaskIdMock = 42

    const { result } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendMessage()
    })

    expect(mockContextSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'next question',
        task_id: 42,
      }),
      expect.objectContaining({
        immediateTaskId: 42,
      })
    )
  })

  it('shows a retry action that resends a failed queued message', async () => {
    mockContextSendMessage.mockImplementationOnce(async (_request, options) => {
      options?.onError?.(new Error('network down'))
      throw new Error('network down')
    })
    const { result, rerender } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendMessage()
    })

    isMachineStreamingMock = false
    selectedTaskDetailMock = {
      id: 42,
      status: 'COMPLETED',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail
    rerender()

    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: 'destructive',
          title: 'network down',
          action: expect.anything(),
        })
      )
    })
    expect(mockToast).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(result.current.queuedMessages[0]).toMatchObject({
        status: 'failed',
        error: 'network down',
      })
    })

    const toastAction = mockToast.mock.calls[0][0].action as React.ReactElement<{
      onClick: () => void
    }>
    await act(async () => {
      toastAction.props.onClick()
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(mockContextSendMessage).toHaveBeenCalledTimes(2)
    })
  })

  it('sends Chat Shell guidance during an active stream', async () => {
    taskInputMessageMock = 'steer the current answer'
    const { result } = renderQueueableHook()

    expect(result.current.canSendGuidance).toBe(true)

    await act(async () => {
      await result.current.handleSendGuidance()
    })

    expect(mockSendChatGuidance).toHaveBeenCalledWith(
      expect.objectContaining({
        task_id: 42,
        subtask_id: 77,
        team_id: 5,
        message: 'steer the current answer',
        guidance: 'steer the current answer',
        client_guidance_id: expect.stringMatching(/^guidance-42-/),
      })
    )
    expect(mockSetTaskInputMessage).toHaveBeenCalledWith('')
    expect(result.current.guidanceMessages).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^guidance-42-/),
        displayMessage: 'steer the current answer',
        status: 'queued',
      }),
    ])
  })

  it('moves queued guidance back into the chat input for editing', async () => {
    taskInputMessageMock = 'steer the current answer'
    const { result } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendGuidance()
    })

    const guidanceId = result.current.guidanceMessages[0].id
    mockSetTaskInputMessage.mockClear()

    act(() => {
      result.current.editGuidanceMessage(guidanceId)
    })

    expect(result.current.guidanceMessages).toEqual([])
    expect(mockSetTaskInputMessage).toHaveBeenCalledWith('steer the current answer')
  })

  it('queues a normal follow-up when the server has already closed guidance admission', async () => {
    taskInputMessageMock = 'send in the next turn'
    mockSendChatGuidance.mockResolvedValueOnce({
      code: 'no_active_turn',
      error: 'No active turn to guide',
    })
    const { result } = renderQueueableHook()

    await act(() => result.current.handleSendGuidance())

    expect(result.current.guidanceMessages).toEqual([])
    expect(result.current.queuedMessages).toEqual([
      expect.objectContaining({ displayMessage: 'send in the next turn', status: 'queued' }),
    ])
    expect(mockContextSendMessage).not.toHaveBeenCalled()
  })

  it.each(['edit', 'dismiss'])(
    'can %s expired guidance before its original acknowledgement arrives',
    async action => {
      let acknowledge!: (value: { success: boolean }) => void
      mockSendChatGuidance.mockReturnValueOnce(
        new Promise(resolve => {
          acknowledge = resolve
        })
      )
      taskInputMessageMock = 'review the result'
      const { result, rerender } = renderQueueableHook()
      const submission = act(() => {
        void result.current.handleSendGuidance()
      })
      await submission
      const guidanceId = result.current.guidanceMessages[0].id

      act(() => result.current.cancelGuidance(guidanceId))
      expect(result.current.guidanceMessages).toHaveLength(1)

      isMachineStreamingMock = false
      activeStreamSubtaskIdMock = undefined
      selectedTaskDetailMock = { ...selectedTaskDetailMock!, status: 'COMPLETED' }
      rerender()
      expect(result.current.expiredGuidanceMessages).toHaveLength(1)
      taskInputMessageMock = ''
      rerender()
      mockSetTaskInputMessage.mockClear()
      act(() => {
        if (action === 'edit') result.current.editGuidanceMessage(guidanceId)
        else result.current.cancelGuidance(guidanceId)
      })
      expect(result.current.expiredGuidanceMessages).toEqual([])
      if (action === 'edit') {
        expect(mockSetTaskInputMessage).toHaveBeenCalledWith('review the result')
      } else {
        expect(mockSetTaskInputMessage).not.toHaveBeenCalled()
      }
      await act(async () => acknowledge({ success: true }))
      expect(result.current.expiredGuidanceMessages).toEqual([])
    }
  )

  it('keeps rejected guidance available for manual send after a stop', async () => {
    taskInputMessageMock = 'keep this after stopping'
    mockSendChatGuidance.mockResolvedValueOnce({ code: 'turn_cancelled' })
    const { result } = renderQueueableHook()

    await act(() => result.current.handleSendGuidance())

    expect(result.current.expiredGuidanceMessages).toEqual([
      expect.objectContaining({ displayMessage: 'keep this after stopping' }),
    ])
    expect(result.current.queuedMessages).toEqual([])
    expect(mockContextSendMessage).not.toHaveBeenCalled()
  })

  it('forwards expired guidance once without sending or clearing the next draft', async () => {
    taskInputMessageMock = 'continue as a follow-up'
    const team = { id: 5, name: 'Team', agent_type: 'chat' } as never
    const overrides: Partial<UseChatStreamHandlersOptions> = { selectedTeam: team }
    const { result, rerender } = renderQueueableHook(overrides)

    await act(async () => {
      await result.current.handleSendGuidance()
    })
    expect(result.current.guidanceMessages).toHaveLength(1)
    const guidanceId = result.current.guidanceMessages[0].id
    mockContextSendMessage.mockClear()
    mockSetTaskInputMessage.mockClear()
    mockResetAttachment.mockClear()
    mockResetContexts.mockClear()
    taskInputMessageMock = 'unsubmitted draft'

    isMachineStreamingMock = false
    activeStreamSubtaskIdMock = undefined
    selectedTaskDetailMock = {
      id: 42,
      status: 'COMPLETED',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail
    overrides.selectedTeam = null
    rerender()

    expect(mockContextSendMessage).not.toHaveBeenCalled()
    const onGuidanceExpired = mockRegisterChatHandlers.mock.calls
      .map(([handlers]) => handlers.onGuidanceExpired)
      .find(Boolean)!
    const expired = { task_id: 42, subtask_id: 77, guidance_ids: [guidanceId] }
    act(() => {
      onGuidanceExpired(expired)
    })
    expect(mockContextSendMessage).not.toHaveBeenCalled()
    expect(result.current.expiredGuidanceMessages).toHaveLength(1)
    overrides.selectedTeam = team
    rerender()

    await waitFor(() => {
      expect(mockContextSendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'continue as a follow-up',
          attachment_ids: [],
        }),
        expect.objectContaining({
          pendingUserMessage: 'continue as a follow-up',
          pendingAttachments: [],
        })
      )
    })
    act(() => {
      onGuidanceExpired(expired)
    })
    expect(mockContextSendMessage).toHaveBeenCalledTimes(1)
    expect(mockSetTaskInputMessage).not.toHaveBeenCalled()
    expect(mockResetAttachment).not.toHaveBeenCalled()
    expect(mockResetContexts).not.toHaveBeenCalled()
    expect(result.current.expiredGuidanceMessages).toEqual([])
  })

  it('leaves expired guidance available for manual send after a stop', async () => {
    taskInputMessageMock = 'keep this after stopping'
    const { result } = renderQueueableHook()
    await act(() => result.current.handleSendGuidance())
    const guidanceId = result.current.guidanceMessages[0].id
    const onGuidanceExpired = mockRegisterChatHandlers.mock.calls
      .map(([handlers]) => handlers.onGuidanceExpired)
      .find(Boolean)!

    act(() => {
      onGuidanceExpired({
        task_id: 42,
        subtask_id: 77,
        guidance_ids: [guidanceId],
        cancelled: true,
      })
    })

    expect(result.current.expiredGuidanceMessages).toEqual([
      expect.objectContaining({ id: guidanceId, displayMessage: 'keep this after stopping' }),
    ])
    expect(result.current.queuedMessages).toEqual([])
    expect(mockContextSendMessage).not.toHaveBeenCalled()
  })

  it('sends Chat Shell guidance using the runtime active stream subtask', async () => {
    taskInputMessageMock = 'continue'
    activeStreamSubtaskIdMock = 88
    const { result } = renderQueueableHook()

    await act(async () => {
      await result.current.handleSendGuidance()
    })

    expect(mockSendChatGuidance).toHaveBeenCalledWith(
      expect.objectContaining({
        task_id: 42,
        subtask_id: 88,
        message: 'continue',
        guidance: 'continue',
      })
    )
    expect(mockToast).not.toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'chat:guidance.no_active_stream',
      })
    )
  })

  it('uses the state machine derived streaming state instead of recomputing RUNNING lifecycle', () => {
    isMachineStreamingMock = false
    derivedIsStreamingMock = false
    selectedTaskDetailMock = {
      id: 42,
      status: 'RUNNING',
      is_group_chat: false,
      subtasks: [],
    } as unknown as TaskDetail
    taskInputMessageMock = 'hello'

    const { result } = renderQueueableHook()

    expect(result.current.isStreaming).toBe(false)
    expect(result.current.canQueueMessage).toBe(false)
  })
})
