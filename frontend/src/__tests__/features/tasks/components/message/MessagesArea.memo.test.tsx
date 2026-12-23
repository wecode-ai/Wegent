// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import React from 'react'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import MessagesArea, {
  deriveSaveToKnowledgeTitle,
} from '@/features/tasks/components/message/MessagesArea'
import { openTaskRightPanel } from '@/features/tasks/components/right-panel'
import type { DisplayMessage } from '@/features/tasks/presentation/useMessagePresenter'
import type { TaskStateSnapshot } from '@wegent/chat-core'
import type {
  DocumentProtection,
  KnowledgeBaseWithGroupInfo,
  KnowledgeDocument,
} from '@/types/knowledge'
import type { InteractiveFormAnswerPayload } from '@/types/api'
import { correctionApis } from '@/apis/correction'
import { adminApis, type UserConnectorApp } from '@/apis/admin'

const messageBubbleRenderSpy = jest.fn()
const saveToKnowledgeDialogRenderSpy = jest.fn()
const documentDetailDialogRenderSpy = jest.fn()
const mockToast = jest.fn()
const mockGetDocumentProtection = jest.fn(
  (_knowledgeBaseId: number) => new Promise<DocumentProtection>(() => {})
)

let mockMessages: DisplayMessage[] = [
  {
    id: 'user-1',
    type: 'user',
    content: 'hello',
    timestamp: Date.now(),
    status: 'completed',
    subtaskId: 1,
  },
  {
    id: 'ai-1',
    type: 'ai',
    content: 'world',
    timestamp: Date.now() + 1,
    status: 'completed',
    subtaskId: 2,
  },
]
let mockStreamingSubtaskIds: number[] = []
let mockPresentedIsStreaming = false
let mockUser: { id: number; user_name: string } | null = {
  id: 1,
  user_name: 'tester',
}
let mockTaskSession = {
  selectedTaskDetail: null as { id: number; title: string; status: string } | null,
  refreshSelectedTaskDetail: jest.fn(),
  refreshTasks: jest.fn(),
  selectTask: jest.fn(),
  cleanupMessagesAfterEdit: jest.fn(),
  taskState: null as TaskStateSnapshot | null,
}

const createTaskStateSnapshot = (
  overrides: Partial<Omit<TaskStateSnapshot, 'runtime' | 'derived'>> & {
    runtime?: Partial<TaskStateSnapshot['runtime']>
    derived?: Partial<TaskStateSnapshot['derived']>
  } = {}
): TaskStateSnapshot => {
  const taskId = overrides.taskId ?? 707
  const base: TaskStateSnapshot = {
    taskId,
    phase: 'ready',
    messages: new Map(),
    error: null,
    isStopping: false,
    runtime: {
      taskId,
      phase: 'unknown',
      joinedRoom: false,
      localStreamCursor: 0,
    },
    derived: {
      isExecutionActive: false,
      isTerminal: false,
      isStreaming: false,
      shouldJoinRoom: false,
      canSendMessage: true,
      canQueueMessage: false,
      canCancelTask: false,
      blocksQueuedDispatch: false,
      serverConfirmedNoStream: false,
    },
  }

  return {
    ...base,
    ...overrides,
    runtime: {
      ...base.runtime,
      ...overrides.runtime,
      taskId: overrides.runtime?.taskId ?? taskId,
    },
    derived: {
      ...base.derived,
      ...overrides.derived,
    },
  }
}

jest.mock('@/features/tasks/components/message/MessageBubble', () => ({
  __esModule: true,
  default: (props: unknown) => {
    messageBubbleRenderSpy(props)
    return <div data-testid="message-bubble" />
  },
}))

jest.mock('@/features/tasks/presentation/useMessagePresenter', () => ({
  useMessagePresenter: () => ({
    messages: mockMessages,
    streamingSubtaskIds: mockStreamingSubtaskIds,
    isStreaming: mockPresentedIsStreaming,
  }),
}))

jest.mock('@/features/tasks/session/TaskSession', () => ({
  useTaskSession: () => mockTaskSession,
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

jest.mock('@/hooks/use-toast', () => ({
  useToast: () => ({
    toast: mockToast,
  }),
}))

jest.mock('@/features/theme/ThemeProvider', () => ({
  useTheme: () => ({ theme: 'light' }),
}))

jest.mock('@/features/common/UserContext', () => ({
  useUser: () => ({ user: mockUser }),
}))

jest.mock('@/hooks/useTraceAction', () => ({
  useTraceAction: () => ({
    traceAction: async (_name: string, _attrs: unknown, fn: () => Promise<void>) => fn(),
  }),
}))

jest.mock('@/features/layout/hooks/useMediaQuery', () => ({
  useIsMobile: () => false,
}))

jest.mock('@/contexts/SocketContext', () => ({
  useSocket: () => ({
    registerCorrectionHandlers: () => () => {},
  }),
}))

jest.mock('@/features/tasks/components/share/TaskShareModal', () => ({
  __esModule: true,
  default: () => null,
}))

jest.mock('@/features/tasks/components/share/ExportSelectModal', () => ({
  __esModule: true,
  default: ({ open, hasOlderHistory }: { open: boolean; hasOlderHistory: boolean }) =>
    open ? <div role="dialog" aria-label="Export messages" data-partial={hasOlderHistory} /> : null,
}))

jest.mock('@/features/tasks/components/group-chat', () => ({
  TaskMembersPanel: () => null,
}))

jest.mock('@/features/tasks/components/CorrectionProgressIndicator', () => ({
  __esModule: true,
  default: () => null,
}))

jest.mock('@/features/tasks/components/CorrectionResultPanel', () => ({
  __esModule: true,
  default: () => null,
}))

jest.mock('@/features/inbox/components/ForwardMessageDialog', () => ({
  ForwardMessageDialog: () => null,
}))

jest.mock('@/features/tasks/components/message/SaveToKnowledgeDialog', () => ({
  SaveToKnowledgeDialog: (props: unknown) => {
    saveToKnowledgeDialogRenderSpy(props)
    return null
  },
}))

jest.mock('@/features/knowledge/document/components/DocumentDetailDialog', () => ({
  DocumentDetailDialog: (props: unknown) => {
    documentDetailDialogRenderSpy(props)
    return null
  },
}))

jest.mock('@/apis/knowledge', () => ({
  getDocumentProtection: (knowledgeBaseId: number) => mockGetDocumentProtection(knowledgeBaseId),
}))

jest.mock('@/apis/tasks', () => ({
  taskApis: {},
}))

jest.mock('@/features/tasks/components/right-panel', () => ({
  openTaskRightPanel: jest.fn(),
  registerTaskRightPanel: jest.fn(),
}))

describe('deriveSaveToKnowledgeTitle', () => {
  it('uses the nearest previous user message first line', () => {
    const messages: DisplayMessage[] = [
      {
        id: 'user-title',
        type: 'user',
        content: '\n  Deployment guide  \nwith details',
        timestamp: 1,
        status: 'completed',
      },
      {
        id: 'ai-answer',
        type: 'ai',
        content: 'answer',
        timestamp: 2,
        status: 'completed',
      },
    ]

    expect(deriveSaveToKnowledgeTitle(messages, 1, 'fallback')).toBe('Deployment guide')
  })
})

describe('MessagesArea memoization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockMessages = [
      {
        id: 'user-1',
        type: 'user',
        content: 'hello',
        timestamp: Date.now(),
        status: 'completed',
        subtaskId: 1,
      },
      {
        id: 'ai-1',
        type: 'ai',
        content: 'world',
        timestamp: Date.now() + 1,
        status: 'completed',
        subtaskId: 2,
      },
    ]
    mockStreamingSubtaskIds = []
    mockPresentedIsStreaming = false
    mockUser = { id: 1, user_name: 'tester' }
    mockTaskSession = {
      selectedTaskDetail: null,
      refreshSelectedTaskDetail: jest.fn(),
      refreshTasks: jest.fn(),
      selectTask: jest.fn(),
      cleanupMessagesAfterEdit: jest.fn(),
      taskState: null,
    }
  })

  it.each([false, true])(
    'keeps authorization actionable in correction mode (saved correction: %s)',
    hasSavedCorrection => {
      const correctResponse = jest
        .spyOn(correctionApis, 'correctResponse')
        .mockImplementation(() => new Promise(() => {}))
      mockTaskSession.selectedTaskDetail = { id: 707, title: 'Task 707', status: 'COMPLETED' }
      mockMessages[1] = {
        ...mockMessages[1],
        content: '[Authorize Docs](wegent://modal/connector-oauth?slug=docs)',
        result: {
          termination_reason: 'connector_auth_required',
          ...(hasSavedCorrection
            ? {
                correction: {
                  model_id: 'review-model',
                  scores: { accuracy: 0, logic: 0, completeness: 0 },
                  corrections: [],
                  summary: '',
                  improved_answer: 'Old correction',
                  is_correct: false,
                },
              }
            : {}),
        },
      }

      try {
        render(
          <MessagesArea
            enableCorrectionMode
            correctionModelId="review-model"
            selectedModel={{ name: 'chat', provider: 'test', modelId: 'chat' }}
            onSendMessageWithModel={jest.fn()}
          />
        )

        expect(correctResponse).not.toHaveBeenCalled()
        expect(messageBubbleRenderSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            msg: expect.objectContaining({ content: expect.stringContaining('[Authorize Docs]') }),
            isLastAiMessage: true,
            onContinueConnectorRequest: expect.any(Function),
          })
        )
      } finally {
        correctResponse.mockRestore()
      }
    }
  )

  it('does not re-render message bubbles when parent re-renders with identical props', () => {
    const props = {
      selectedTeam: null,
      selectedRepo: null,
      selectedBranch: null,
      isGroupChat: false,
    }

    const { rerender } = render(<MessagesArea {...props} />)
    const firstRenderCount = messageBubbleRenderSpy.mock.calls.length

    rerender(<MessagesArea {...props} />)

    expect(messageBubbleRenderSpy).toHaveBeenCalledTimes(firstRenderCount)
  })

  it('ignores an authorization check started before leaving and returning to a task', async () => {
    const connectedApp: UserConnectorApp = {
      id: 1,
      slug: 'docs',
      name: 'Docs',
      description: '',
      icon_url: null,
      auth_type: 'oauth2',
      tool_loading_mode: 'lazy',
      connection: { status: 'connected' },
    }
    let resolveOriginal!: (apps: UserConnectorApp[]) => void
    const getApps = jest
      .spyOn(adminApis, 'getUserConnectorApps')
      .mockReturnValueOnce(new Promise(resolve => (resolveOriginal = resolve)))
      .mockResolvedValue([connectedApp])
    const task = { id: 707, title: 'Task 707', status: 'COMPLETED' }
    mockTaskSession.selectedTaskDetail = task
    const storedAttachment = {
      id: 24,
      filename: 'original.txt',
      file_size: 120,
      mime_type: 'text/plain',
      status: 'ready' as const,
      file_extension: 'txt',
      created_at: '2026-01-01T00:00:00Z',
    }
    const existingContext = {
      id: 25,
      context_type: 'attachment' as const,
      name: 'new-format.txt',
      status: 'ready' as const,
    }
    mockMessages[0] = {
      ...mockMessages[0],
      attachments: [storedAttachment, { ...storedAttachment, id: 25 }],
      contexts: [existingContext],
    }
    mockMessages[1] = {
      ...mockMessages[1],
      content: 'connector_auth_required connectorSlug=docs',
      result: { termination_reason: 'connector_auth_required' },
    }
    const selectedModel = { name: 'chat', provider: 'test', modelId: 'chat' }
    const onSendMessageWithModel = jest.fn()
    const area = (hasMessages = false) => (
      <MessagesArea
        currentTaskId={mockTaskSession.selectedTaskDetail?.id}
        hasMessages={hasMessages}
        selectedModel={selectedModel}
        onSendMessageWithModel={onSendMessageWithModel}
      />
    )
    const continueLastMessage = () =>
      messageBubbleRenderSpy.mock.lastCall?.[0].onContinueConnectorRequest?.(1)

    try {
      const { rerender } = render(area())
      const originalCheck = continueLastMessage()
      expect(getApps).toHaveBeenCalledTimes(1)

      mockTaskSession.selectedTaskDetail = { ...task, id: 708 }
      rerender(area())
      mockTaskSession.selectedTaskDetail = task
      rerender(area())
      resolveOriginal([connectedApp])
      await originalCheck
      expect(onSendMessageWithModel).not.toHaveBeenCalled()

      await continueLastMessage()
      expect(onSendMessageWithModel).toHaveBeenCalledWith(
        'hello',
        selectedModel,
        [
          existingContext,
          expect.objectContaining({ id: 24, context_type: 'attachment', name: 'original.txt' }),
        ],
        { preserveDraft: true }
      )

      const nextQuestion: DisplayMessage = {
        id: 'user-new',
        type: 'user',
        content: 'new question',
        timestamp: Date.now(),
        status: 'pending',
      }
      mockMessages = [...mockMessages, nextQuestion]
      messageBubbleRenderSpy.mockClear()
      rerender(area(true))
      expect(messageBubbleRenderSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          msg: expect.objectContaining({ subtaskId: 2 }),
          onContinueConnectorRequest: undefined,
        })
      )
    } finally {
      getApps.mockRestore()
    }
  })

  it('clears externally rendered actions when the messages area unmounts', () => {
    mockTaskSession.selectedTaskDetail = { id: 707, title: 'Task 707', status: 'COMPLETED' }
    const onShareButtonRender = jest.fn()
    const { unmount } = render(<MessagesArea onShareButtonRender={onShareButtonRender} />)
    expect(onShareButtonRender.mock.lastCall?.[0]).not.toBeNull()

    unmount()

    expect(onShareButtonRender).toHaveBeenLastCalledWith(null)
  })

  it('opens timing analysis from the task actions row', async () => {
    mockTaskSession.selectedTaskDetail = { id: 707, title: 'Task 707', status: 'COMPLETED' }
    const user = userEvent.setup()

    function ActionsHost() {
      const [actions, setActions] = React.useState<React.ReactNode>(null)
      return (
        <>
          {actions ? <div data-testid="external-chat-actions">{actions}</div> : null}
          <MessagesArea onShareButtonRender={setActions} />
        </>
      )
    }

    render(<ActionsHost />)

    await user.click(screen.getByTestId('task-timing-menu-action'))

    expect(openTaskRightPanel).toHaveBeenCalledWith({
      panelType: 'task-timing',
      panelProps: { taskId: 707 },
    })
  })

  it.each([403, 404])('removes stale actions on %s and restores working export', async status => {
    mockTaskSession.selectedTaskDetail = { id: 707, title: 'Task 707', status: 'COMPLETED' }
    mockTaskSession.taskState = createTaskStateSnapshot({
      historyBefore: { id: 1, message_id: 50, created_at: '2026-01-01T00:00:00' },
    })
    const user = userEvent.setup()
    function ChatHost({ error }: { error: number | null }) {
      const [actions, setActions] = React.useState<React.ReactNode>(null)
      return (
        <>
          {actions && <div data-testid="external-chat-actions">{actions}</div>}
          {error ? (
            <div role="alert">Task error {error}</div>
          ) : (
            <MessagesArea
              onShareButtonRender={setActions}
              currentTaskId={mockTaskSession.selectedTaskDetail?.id}
            />
          )}
        </>
      )
    }
    const { rerender } = render(<ChatHost error={null} />)
    await user.click(screen.getByTestId('message-export-menu'))
    await user.click(screen.getByRole('menuitem', { name: 'chat:export.export_pdf' }))
    expect(screen.getByRole('dialog', { name: 'Export messages' })).toHaveAttribute(
      'data-partial',
      'true'
    )

    mockTaskSession.selectedTaskDetail = { id: 708, title: 'Task 708', status: 'COMPLETED' }
    rerender(<ChatHost error={null} />)
    expect(screen.queryByRole('dialog', { name: 'Export messages' })).not.toBeInTheDocument()

    mockTaskSession.selectedTaskDetail = null
    rerender(<ChatHost error={status} />)

    expect(screen.getByRole('alert')).toHaveTextContent(`Task error ${status}`)
    expect(screen.queryByTestId('external-chat-actions')).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Export messages' })).not.toBeInTheDocument()

    mockTaskSession.selectedTaskDetail = { id: 707, title: 'Task 707', status: 'COMPLETED' }
    rerender(<ChatHost error={null} />)
    await user.click(screen.getByTestId('message-export-menu'))
    await user.click(screen.getByRole('menuitem', { name: 'chat:export.export_pdf' }))
    expect(screen.getByRole('dialog', { name: 'Export messages' })).toBeInTheDocument()
  })

  it('submits an interactive form rendered while the message is streaming', () => {
    mockMessages = [
      {
        id: 'ai-streaming-form',
        type: 'ai',
        content: '',
        timestamp: Date.now(),
        status: 'streaming',
        subtaskId: 8,
        result: { blocks: [] },
      },
    ]
    const onSendMessage = jest.fn()
    render(
      <MessagesArea
        selectedTeam={null}
        selectedRepo={null}
        selectedBranch={null}
        isGroupChat={false}
        onSendMessage={onSendMessage}
      />
    )
    const streamingBubbleProps = messageBubbleRenderSpy.mock.lastCall?.[0] as {
      onAskUserSubmit: (
        toolUseId: string,
        formattedMessage: string,
        answer: InteractiveFormAnswerPayload
      ) => void
    }
    const answer: InteractiveFormAnswerPayload = {
      type: 'interactive_form_question',
      tool_use_id: 'form-tool',
      task_id: 5,
      subtask_id: 8,
      success: true,
      status: 'answered',
      answers: { style: '电影感' },
    }

    act(() => streamingBubbleProps.onAskUserSubmit('form-tool', 'formatted answer', answer))

    expect(onSendMessage).toHaveBeenCalledWith('formatted answer', {
      interactiveFormAnswer: {
        ...answer,
        message: 'formatted answer',
      },
    })
  })

  it('only supplies save-to-knowledge actions to authenticated users', () => {
    const props = {
      selectedTeam: null,
      selectedRepo: null,
      isGroupChat: false,
    }
    const { rerender } = render(
      <MessagesArea
        {...props}
        selectedBranch={{ name: 'authenticated', protected: false, default: false }}
      />
    )
    const getLatestAiBubbleProps = () =>
      [...messageBubbleRenderSpy.mock.calls]
        .reverse()
        .map(call => call[0])
        .find(messageProps => messageProps.msg.type === 'ai') as {
        onSaveToKnowledge?: (content: string) => void
      }

    expect(getLatestAiBubbleProps().onSaveToKnowledge).toEqual(expect.any(Function))

    mockUser = null
    rerender(
      <MessagesArea
        {...props}
        selectedBranch={{ name: 'anonymous', protected: false, default: false }}
      />
    )

    expect(getLatestAiBubbleProps().onSaveToKnowledge).toBeUndefined()

    mockUser = { id: 1, user_name: 'tester' }
    rerender(
      <MessagesArea
        {...props}
        selectedBranch={{ name: 'authenticated-again', protected: false, default: false }}
      />
    )

    expect(getLatestAiBubbleProps().onSaveToKnowledge).toEqual(expect.any(Function))
  })

  it('binds each success toast to the document and resolves its protection policy', async () => {
    let resolveProtection!: (value: {
      original_download_allowed: boolean
      watermark_text: string
    }) => void
    mockGetDocumentProtection.mockImplementationOnce(
      () => new Promise(resolve => (resolveProtection = resolve))
    )
    render(
      <MessagesArea
        selectedTeam={null}
        selectedRepo={null}
        selectedBranch={null}
        isGroupChat={false}
      />
    )
    const aiBubbleProps = messageBubbleRenderSpy.mock.calls
      .map(call => call[0])
      .find(props => props.msg.type === 'ai') as {
      onSaveToKnowledge: (content: string) => void
    }

    act(() => aiBubbleProps.onSaveToKnowledge('# Answer'))

    const dialogProps = saveToKnowledgeDialogRenderSpy.mock.lastCall?.[0] as {
      onCreated: (document: KnowledgeDocument, knowledgeBase: KnowledgeBaseWithGroupInfo) => void
    }
    const knowledgeBase = {
      id: 7,
      name: 'Knowledge',
      namespace: 'default',
      kb_type: 'notebook',
      group_type: 'personal',
    } as KnowledgeBaseWithGroupInfo
    const documentA = { id: 101, name: 'A' } as KnowledgeDocument
    const documentB = { id: 102, name: 'B' } as KnowledgeDocument

    act(() => {
      dialogProps.onCreated(documentA, knowledgeBase)
      dialogProps.onCreated(documentB, knowledgeBase)
    })
    const firstToastAction = mockToast.mock.calls[0][0].action as React.ReactElement<{
      onClick: () => void
    }>
    documentDetailDialogRenderSpy.mockClear()

    act(() => firstToastAction.props.onClick())

    expect(documentDetailDialogRenderSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        document: documentA,
        knowledgeBaseId: knowledgeBase.id,
        open: true,
        allowDownload: false,
      })
    )
    expect(mockGetDocumentProtection).toHaveBeenCalledWith(knowledgeBase.id)

    await act(async () => {
      resolveProtection({
        original_download_allowed: true,
        watermark_text: 'reader 220750',
      })
    })
    expect(documentDetailDialogRenderSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        document: documentA,
        allowDownload: true,
      })
    )
  })

  it('shows a sync indicator while the current task has no messages yet', () => {
    mockMessages = []
    mockTaskSession = {
      ...mockTaskSession,
      selectedTaskDetail: { id: 707, title: 'Task 707', status: 'RUNNING' },
      taskState: createTaskStateSnapshot({
        taskId: 707,
        phase: 'syncing',
        runtime: {
          phase: 'syncing',
          joinedRoom: true,
          activeStreamSubtaskId: 88,
          recoveryReason: 'task-selected',
        },
        derived: {
          isExecutionActive: true,
          isStreaming: true,
          canQueueMessage: true,
          canCancelTask: true,
          blocksQueuedDispatch: true,
        },
      }),
    }

    render(
      <MessagesArea
        selectedTeam={null}
        selectedRepo={null}
        selectedBranch={null}
        isGroupChat={false}
        hasMessages
      />
    )

    expect(screen.getByTestId('messages-syncing-indicator')).toBeInTheDocument()
    expect(screen.getByTestId('messages-syncing-animation')).toBeInTheDocument()
    expect(screen.queryByTestId('task-runtime-watermark')).not.toBeInTheDocument()
  })

  it('shows runtime glyph only for an empty non-loading message area', () => {
    jest.useFakeTimers()
    mockMessages = []
    mockTaskSession = {
      ...mockTaskSession,
      selectedTaskDetail: { id: 707, title: 'Task 707', status: 'COMPLETED' },
      taskState: createTaskStateSnapshot({
        taskId: 707,
        phase: 'ready',
        runtime: {
          phase: 'terminal',
          joinedRoom: false,
          recoveryReason: 'task-selected',
        },
        derived: {
          isTerminal: true,
        },
      }),
    }

    render(
      <MessagesArea
        selectedTeam={null}
        selectedRepo={null}
        selectedBranch={null}
        isGroupChat={false}
        hasMessages
      />
    )

    expect(screen.queryByTestId('messages-syncing-indicator')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-runtime-watermark')).not.toBeInTheDocument()

    act(() => {
      jest.advanceTimersByTime(3000)
    })

    const watermark = screen.getByTestId('task-runtime-watermark')
    expect(watermark).toHaveTextContent('✅')
    expect(watermark).toHaveTextContent('🏁')
    expect(watermark).toHaveTextContent('🚪')
    expect(watermark).toHaveTextContent('🧭')
    expect(watermark).toHaveTextContent('⚪')
    expect(watermark).toHaveTextContent('▫️')
    expect(watermark).toHaveAttribute('data-task-id', '707')
    expect(watermark).toHaveAttribute('data-runtime-code', 's4-p5-r0-q1-e0-m0')
    expect(watermark.querySelectorAll('[data-runtime-symbol]')).toHaveLength(6)
    jest.useRealTimers()
  })
})
