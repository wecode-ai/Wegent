import zhCommon from '@/i18n/locales/zh-CN/common.json'
import {
  applyRuntimeConversationAction,
  cacheRuntimeConversationQueuedMessages,
  cacheRuntimeConversationQueuePaused,
  clearRuntimeConversationCacheForTests,
  getRuntimeConversationMessages,
  getRuntimeConversationQueuedMessages,
  reconcileRuntimeConversationSnapshot,
  replaceRuntimeConversationSnapshot,
  runtimeConversationKey,
} from '@/features/workbench/runtimeConversationCache'
import {
  metadataByConversation,
  notifyRuntimeConversation,
} from '@/features/workbench/runtimeConversationCacheStore'
import { resetRuntimeConversationQueueControllersForTests } from '@/features/workbench/runtimeConversationQueueController'
import {
  RuntimeTaskLifecycleProvider,
  RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'

import { getRuntimeTaskChatScopeKey } from '@/features/workbench/workbenchProviderHelpers'
import { createScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import {
  admitSequence,
  readSequenceAdmissionMessages,
} from '@/features/workbench/runtimeMessageSequenceAdmission'

import type { RuntimeTaskAddress } from '@/types/api'
import type { RuntimeConversationTurn, WorkbenchMessage } from '@/types/workbench'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { createElement, StrictMode, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  pendingRequestUserInputPayload,
  pendingRequestUserInputResponses,
} from './requestUserInputOverlay'
import { useWorkbenchPaneSession } from './useWorkbenchPaneSession'
import { conversationTerminals, useTerminalMessages } from './backgroundTerminals'

const mocks = vi.hoisted(() => ({
  context: {} as Record<string, unknown>,
  send: vi.fn(),
  guide: vi.fn(),
  cancel: vi.fn(),
  setInput: vi.fn(),
  resetAttachments: vi.fn(),
  setError: vi.fn(),
}))

vi.mock('@/features/workbench/useWorkbench', async () => {
  const { useState, useCallback } = await import('react')
  return {
    useWorkbenchPaneContext: () => {
      const [goalDraftActiveByScope, setGoals] = useState<Record<string, boolean>>({})
      const setGoalDraftActiveForScope = useCallback((scope: string, active: boolean) => {
        setGoals(current => ({ ...current, [scope]: active }))
      }, [])
      return {
        ...mocks.context,
        projectChat: {
          ...(mocks.context.projectChat as object),
          goalDraftActiveByScope,
          setGoalDraftActiveForScope,
        },
      }
    },
  }
})

const address = {
  deviceId: 'original-device',
  taskId: 'original-task',
  threadId: 'original-thread',
  workspacePath: '/workspace/original',
} satisfies RuntimeTaskAddress
const scopeKey = getRuntimeTaskChatScopeKey(address)
const draft = 'Unsent follow-up question'
const attachment = {
  id: 42,
  filename: 'unsent.txt',
  mime_type: 'text/plain',
  file_extension: '.txt',
  local_path: '/unsent.txt',
  status: 'ready' as const,
}
const codeComment = {
  id: 'draft-comment',
  filePath: '/workspace/original/app.ts',
  fileName: 'app.ts',
  startLine: 1,
  endLine: 1,
  selectedText: 'const value = 1',
  comment: 'Unsent review feedback',
  createdAt: '2026-10-15T00:00:00Z',
}
let lifecycleStore: RuntimeTaskLifecycleStore

test('skips async questions locally without sending, cancelling, or changing the active turn', async () => {
  const { result } = await renderSession()
  act(() => {
    reconcileRuntimeConversationSnapshot(address, [
      {
        id: 'skip-turn',
        status: 'streaming',
        items: ['skipped', 'retained'].map(itemId => ({
          id: itemId,
          type: 'block',
          block: {
            id: itemId,
            type: 'tool',
            toolName: 'request_user_input_async',
            status: 'done',
            createdAt: 1,
            renderPayload: {
              kind: 'request_user_input',
              delivery: 'async',
              itemId,
              questions: [{ id: 'question_1', question: `${itemId}?` }],
            },
          },
        })),
      },
    ])
    lifecycleStore.turnStarted(address, 'skip-turn')
  })
  const messages = result.current.messages
  const lifecycle = lifecycleStore.getTask(address)
  const revision = lifecycleStore.getTaskRevision(address)
  act(() => {
    result.current.skipRequestUserInput([
      { itemId: 'skipped', delivery: 'async' },
      { itemId: 'native-blocking' },
    ])
  })
  expect(result.current.answeredRequestUserInputIds.has('item:skipped')).toBe(true)
  expect(result.current.answeredRequestUserInputIds.has('item:native-blocking')).toBe(false)
  expect(
    pendingRequestUserInputPayload(
      result.current.messages,
      result.current.answeredRequestUserInputIds
    )?.itemId
  ).toBe('retained')
  expect(result.current.messages).toBe(messages)
  expect(lifecycleStore.getTask(address)).toStrictEqual(lifecycle)
  expect(lifecycleStore.getTaskRevision(address)).toBe(revision)
  expect(mocks.send).not.toHaveBeenCalled()
  expect(mocks.guide).not.toHaveBeenCalled()
  expect(mocks.cancel).not.toHaveBeenCalled()
})

test.each(
  ['accepted', 'rejected', 'queued'].flatMap(outcome => [
    { outcome, interrupt: false },
    { outcome, interrupt: true },
  ])
)(
  'retains an unanswered question until delivery ($outcome, interrupt=$interrupt)',
  async ({ outcome, interrupt }) => {
    const restoreAttachment = vi.fn()
    Object.assign(mocks.context.projectChat as object, {
      addExistingAttachmentForScope: restoreAttachment,
    })
    const interruptSend = vi.fn()
    mocks.context.interruptAndSendRuntimePaneMessage = interruptSend
    const sendMethod = interrupt ? interruptSend : mocks.send
    const { result } = await renderSession()
    if (interrupt) act(() => lifecycleStore.turnStarted(address, 'question-turn'))
    act(() => {
      reconcileRuntimeConversationSnapshot(address, [
        {
          id: 'question-turn',
          status: 'done',
          items: [
            {
              id: 'question-item',
              type: 'block',
              block: {
                id: 'question-item',
                type: 'tool',
                toolName: 'request_user_input',
                status: 'done',
                createdAt: 1,
                renderPayload: {
                  kind: 'request_user_input',
                  delivery: 'async',
                  itemId: 'question-item',
                  questions: [{ id: 'audience', question: 'Who receives the report?' }],
                },
              },
            },
          ],
        },
      ])
    })
    let finish!: () => void
    sendMethod.mockImplementationOnce(
      (_request, options) =>
        new Promise<boolean>(resolve => {
          finish = () => {
            if (outcome === 'queued') options.onQueued?.({ queuePosition: 1 })
            resolve(outcome !== 'rejected')
          }
        })
    )
    let sending!: Promise<boolean>
    act(() => {
      sending = result.current.send('Continue with project members only', {
        interruptWhenBusy: interrupt,
      })
    })
    await waitFor(() => expect(sendMethod).toHaveBeenCalledOnce())
    expect(pendingRequestUserInputPayload(result.current.messages)?.itemId).toBe('question-item')
    expect(getRuntimeConversationQueuedMessages(address)).toContainEqual(
      expect.objectContaining({
        content: expect.stringContaining('Continue with project members only'),
        status: 'sending',
      })
    )
    expect(mocks.setInput).toHaveBeenCalledWith(scopeKey, '')
    await act(async () => {
      finish()
      await sending
    })
    expect(pendingRequestUserInputPayload(result.current.messages) === null).toBe(
      outcome === 'accepted'
    )
    expect(mocks.cancel).not.toHaveBeenCalled()
    if (outcome === 'rejected') expect(restoreAttachment).toHaveBeenCalledWith(scopeKey, attachment)
  }
)

test('retains a rejected queued send and its attachments while a question is pending', async () => {
  const { result } = await renderSession()
  const queued = {
    id: 'queued-question-retry',
    content: 'Keep this retryable',
    status: 'failed' as const,
    createdAt: new Date().toISOString(),
    attachments: [attachment],
  }
  act(() => {
    cacheRuntimeConversationQueuePaused(address, true)
    cacheRuntimeConversationQueuedMessages(address, [queued])
    reconcileRuntimeConversationSnapshot(address, [
      {
        id: 'question-turn',
        status: 'done',
        items: [
          {
            id: 'question-item',
            type: 'block',
            block: {
              id: 'question-item',
              type: 'tool',
              toolName: 'request_user_input',
              status: 'done',
              createdAt: 1,
              renderPayload: {
                kind: 'request_user_input',
                delivery: 'async',
                itemId: 'question-item',
                questions: [{ id: 'audience', question: 'Who receives the report?' }],
              },
            },
          },
        ],
      },
    ])
  })
  mocks.send.mockResolvedValueOnce(false)
  await act(async () => result.current.sendQueuedAsGuidance(queued.id))
  expect(mocks.send).toHaveBeenCalledOnce()
  expect(getRuntimeConversationQueuedMessages(address)).toEqual([
    expect.objectContaining({ ...queued, status: 'failed', error: '发送失败' }),
  ])
  expect(pendingRequestUserInputPayload(result.current.messages)?.itemId).toBe('question-item')
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.send.mockReset().mockResolvedValue(true)
  mocks.guide.mockResolvedValue({ sent: true, turnId: 'answer-turn' })
  mocks.cancel.mockResolvedValue(true)
  lifecycleStore = new RuntimeTaskLifecycleStore('pane-continuation-test')
  lifecycleStore.syncRuntimeTask(address, {
    taskId: address.taskId,
    workspacePath: address.workspacePath,
    title: 'Continuation task',
    runtime: 'codex',
    running: false,
    continuable: true,
  })
  const draftStore = createScopedDraftStore()
  draftStore.write(scopeKey, draft)
  mocks.setInput.mockImplementation((scope: string, value: string) => {
    draftStore.write(scope, value)
  })
  mocks.context = {
    state: {
      currentRuntimeTask: { ...address, taskId: 'another-selected-task' },
      runtimeWork: null,
    },
    projectChat: {
      scopeKey: 'blank-chat',
      inputByScope: { [scopeKey]: draft },
      attachmentStateByScope: {
        [scopeKey]: { attachments: [attachment], uploadingFiles: new Map(), errors: new Map() },
      },
      selectedModel: { name: 'original-model', type: 'runtime' },
      selectedModelOptions: { reasoning: 'high' },
      resolveRuntimeTaskModelSelection: vi.fn(() => ({
        selectionResolved: true,
        selectionReady: true,
        taskSelection: {
          modelName: 'original-model',
          modelType: 'runtime' as const,
          options: { reasoning: 'high' },
        },
        selectedModel: { name: 'original-model', type: 'runtime' as const },
        activeModel: { name: 'original-model', type: 'runtime' as const },
        selectedModelOptions: { reasoning: 'high' },
      })),
      setRuntimeTaskSelectedModel: vi.fn(),
      setRuntimeTaskSelectedModelAndOptions: vi.fn(),
      setRuntimeTaskSelectedModelOption: vi.fn(),
      models: [],
      draftStore,
      setInputForScope: mocks.setInput,
      replaceInputForScope: draftStore.replace,
      getInputRevisionForScope: (scope: string) => draftStore.read(scope).revision,
      captureAttachmentsForScope: (scope: string) => {
        const projectChat = mocks.context.projectChat as {
          attachmentStateByScope: Record<string, { attachments: Array<typeof attachment> }>
        }
        return [...(projectChat.attachmentStateByScope[scope]?.attachments ?? [])]
      },
      resetAttachmentsForScope: mocks.resetAttachments,
      setComposerErrorForScope: mocks.setError,
    },
    sendRuntimePaneMessage: mocks.send,
    sendRuntimePaneGuidance: mocks.guide,
    cancelRuntimePaneTask: mocks.cancel,
    getRuntimeGoal: vi.fn().mockResolvedValue({ accepted: false }),
    loadRuntimeTranscriptForPane: vi.fn().mockResolvedValue({ messages: [], turns: [] }),
    refreshWorkLists: vi.fn().mockResolvedValue(undefined),
  }
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  resetRuntimeConversationQueueControllersForTests()
  clearRuntimeConversationCacheForTests()
})

async function renderSession(
  currentRuntimeTask: RuntimeTaskAddress | null = address,
  separateTranscript = false
) {
  const hook = renderHook(
    ({ currentRuntimeTask }) =>
      useWorkbenchPaneSession({
        currentRuntimeTask,
        debugSnapshotEnabled: false,
        separateTranscript,
      }),
    {
      initialProps: { currentRuntimeTask },
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(
          StrictMode,
          null,
          createElement(RuntimeTaskLifecycleProvider, { store: lifecycleStore, children })
        ),
    }
  )
  await waitFor(() => expect(hook.result.current.transcriptLoading).toBe(false))
  act(() => hook.result.current.addCodeComment(codeComment))
  return hook
}

test('a restored page replaces its browser comments without duplicating them or dropping other comments', async () => {
  const { result } = await renderSession()
  const scope = { browserTabId: 'left', pageSessionId: 'first', url: 'https://example.org/notes' }
  const other = { ...scope, browserTabId: 'right' }
  const reloaded = { ...scope, pageSessionId: 'restored' }
  const target = {
    tagName: 'text',
    text: 'two\nlines',
    rect: { x: 10, y: 30, width: 88, height: 36 },
  }
  const annotation = (id: string, page: typeof scope) => ({
    ...codeComment,
    id,
    filePath: 'browser:' + page.url,
    source: 'browser_annotation' as const,
    browserAnnotation: { scope: page, number: 1, target },
  })
  act(() => result.current.replaceBrowserCodeComments(scope, [annotation('a', scope)]))
  act(() => result.current.replaceBrowserCodeComments(other, [annotation('b', other)]))
  act(() => result.current.replaceBrowserCodeComments(reloaded, [annotation('a', reloaded)]))
  expect(result.current.codeCommentContexts).toEqual([
    codeComment,
    annotation('a', reloaded),
    annotation('b', other),
  ])
  act(() => result.current.replaceBrowserCodeComments(reloaded, []))
  expect(result.current.codeCommentContexts).toEqual([codeComment, annotation('b', other)])
})

test('retains the pane snapshot for a notification whose visible state is unchanged', async () => {
  const { result } = await renderSession()
  const previous = result.current
  act(() => notifyRuntimeConversation(runtimeConversationKey(address)))
  expect(result.current).toBe(previous)

  act(() => cacheRuntimeConversationQueuePaused(address, true))
  const paused = result.current
  expect(paused.queuedMessagesPaused).toBe(true)
  expect(paused).not.toBe(previous)

  act(() => notifyRuntimeConversation(runtimeConversationKey(address)))
  expect(result.current).toBe(paused)
})

test('publishes live text to the transcript without replacing the pane snapshot', async () => {
  const { result } = await renderSession(address, true)
  const turnId = 'streaming-turn'
  const itemId = 'streaming-text'
  await act(async () => {
    lifecycleStore.turnStarted(address, turnId)
    reconcileRuntimeConversationSnapshot(address, [
      {
        id: turnId,
        status: 'streaming',
        items: [{ id: itemId, type: 'assistant_text', content: 'First' }],
      },
    ])
  })
  await waitFor(() => expect(result.current.messages.at(-1)?.content).toBe('First'))
  const pane = result.current

  act(() => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: turnId,
      itemId,
      content: 'First and second',
      contentMode: 'snapshot',
    })
  })
  await waitFor(() =>
    expect(pane.transcript.getSnapshot().messages.at(-1)?.content).toBe('First and second')
  )
  expect(result.current).toBe(pane)
  act(() => notifyRuntimeConversation(runtimeConversationKey(address)))
  expect(result.current).toBe(pane)

  const taskPlan = { plan: [{ step: 'Finish the response', status: 'inProgress' as const }] }
  act(() => {
    applyRuntimeConversationAction(address, {
      type: 'assistant_chunk',
      subtaskId: turnId,
      itemId,
      content: 'First and second and third',
      contentMode: 'snapshot',
    })
    // Publish the plan and text in the same coalesced conversation notification.
    metadataByConversation.set(runtimeConversationKey(address), {
      goal: null,
      taskPlan,
      subagentStatuses: [],
    })
  })
  await waitFor(() => expect(result.current.taskPlan).toBe(taskPlan))
  expect(result.current.messages.at(-1)?.content).toBe('First and second and third')

  await act(async () => {
    applyRuntimeConversationAction(address, { type: 'assistant_done', subtaskId: turnId })
  })
  await waitFor(() => expect(result.current.messages.at(-1)?.status).toBe('done'))
  expect(result.current.messages.at(-1)?.content).toBe('First and second and third')
})

test('streams foreground commands to the transcript but exposes connector login in the pane', async () => {
  const { result } = await renderSession(address, true)
  const subtaskId = 'command-turn'
  const block = {
    id: 'command',
    subtaskId,
    type: 'tool' as const,
    toolName: 'exec_command',
    status: 'streaming' as const,
    createdAt: 1,
    renderPayload: { kind: 'command_execution', status: 'inProgress' },
  }
  await act(async () => {
    lifecycleStore.turnStarted(address, subtaskId)
    reconcileRuntimeConversationSnapshot(address, [
      {
        id: subtaskId,
        status: 'streaming',
        items: [{ id: block.id, type: 'block', block }],
      },
    ])
  })
  await waitFor(() => expect(result.current.messages.at(-1)?.blocks).toHaveLength(1))
  const pane = result.current
  const blockId = 'second'
  act(() => {
    applyRuntimeConversationAction(address, {
      type: 'block_created',
      subtaskId,
      block: { ...block, id: blockId, createdAt: 2 },
    })
  })
  await waitFor(() => expect(pane.transcript.getSnapshot().messages.at(-1)?.blocks).toHaveLength(2))
  expect(result.current).toBe(pane)

  const tabs = [`background-terminal:${address.taskId}:${block.id}`]
  const terminal = renderHook(
    () => conversationTerminals(useTerminalMessages(pane, tabs), address.taskId, tabs)[0]
  )
  act(() => {
    applyRuntimeConversationAction(address, {
      type: 'block_updated',
      subtaskId,
      blockId: block.id,
      updates: { status: 'done', toolOutput: 'finished' },
    })
  })
  await waitFor(() => expect(terminal.result.current?.block.toolOutput).toBe('finished'))
  expect(result.current).toBe(pane)

  const toolOutput = '{"error":"need_login","connectorSlug":"calendar"}'
  act(() => {
    applyRuntimeConversationAction(address, {
      type: 'block_updated',
      subtaskId,
      blockId,
      updates: { status: 'done', toolOutput },
    })
  })
  await waitFor(() =>
    expect(result.current.messages.at(-1)?.blocks?.at(-1)).toMatchObject({ toolOutput })
  )
})

function expectDraftPreserved(session: ReturnType<typeof useWorkbenchPaneSession>) {
  expect(session.getInput()).toBe(draft)
  expect(session.attachments).toEqual([attachment])
  expect(session.codeCommentContexts).toEqual([codeComment])
  expect(mocks.setInput).not.toHaveBeenCalled()
  expect(mocks.resetAttachments).not.toHaveBeenCalled()
}

test('queues a Goal and an image-edit send behind an admitted message group', async () => {
  const { result } = await renderSession()
  const { draftStore } = mocks.context.projectChat as {
    draftStore: ReturnType<typeof createScopedDraftStore>
  }
  const first = {
    id: 'group-head',
    content: 'Read attachments',
    createdAt: '',
    status: 'sending',
  } as const
  admitSequence(draftStore, scopeKey, [first], async () => address, 'Send failed')

  await act(async () => {
    result.current.clearCodeComments()
    expect(await result.current.setCurrentGoal()).toBe(true)
  })
  await act(async () => {
    expect(await result.current.send('Finish the review')).toBe(true)
  })
  act(() => result.current.setInput('Keep this draft'))
  await act(async () => {
    expect(
      await result.current.send('Review the annotated image', {
        standaloneAttachments: [attachment],
      })
    ).toBe(true)
  })

  expect(readSequenceAdmissionMessages(draftStore, scopeKey)).toEqual([
    first,
    expect.objectContaining({
      content: 'Finish the review',
      initialGoal: expect.objectContaining({ objective: 'Finish the review' }),
    }),
    expect.objectContaining({
      content: 'Review the annotated image',
      attachments: expect.arrayContaining([expect.objectContaining({ id: attachment.id })]),
    }),
  ])
  expect(result.current.getInput()).toBe('Keep this draft')
  expect(mocks.send).not.toHaveBeenCalled()
})

describe('pane continuation without composer submission', () => {
  test('keeps a new turn interactive when the runtime reuses a previously answered request ID', async () => {
    const { result } = await renderSession()
    const formTurn = (id: string): RuntimeConversationTurn => ({
      id,
      status: 'streaming',
      items: [
        {
          id: 'request-user-input-0',
          type: 'block',
          block: {
            id: 'request-user-input-0',
            subtaskId: id,
            type: 'tool',
            toolName: 'request_user_input',
            status: 'pending',
            createdAt: 1,
            renderPayload: {
              kind: 'request_user_input',
              requestId: 0,
              itemId: 'mcp_server_elicitation',
              interactionScope: id,
              questions: [{ id: 'action', question: 'Publish?' }],
            },
          },
        },
      ],
    })
    const previous = formTurn('previous-turn')
    const response = {
      requestId: 0,
      itemId: 'mcp_server_elicitation',
      interactionScope: previous.id!,
      answers: { action: { answers: ['Publish'] } },
    }
    act(() => reconcileRuntimeConversationSnapshot(address, [previous]))
    await act(async () => {
      expect(await result.current.sendRequestUserInputResponse(response)).toBe(true)
    })
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ requestUserInputResponse: response })
    )

    act(() => {
      reconcileRuntimeConversationSnapshot(address, [
        { ...previous, status: 'done' },
        formTurn('current-turn'),
      ])
    })
    await act(async () => {
      await result.current.sendRequestUserInputResponse(response)
    })

    const pending = pendingRequestUserInputPayload(
      result.current.messages,
      result.current.answeredRequestUserInputIds
    )
    expect(pending).toMatchObject({ requestId: 0, interactionScope: 'current-turn' })
    expect(pending).not.toHaveProperty('response')
  })
  test.each([
    { running: false, accepted: true },
    { running: false, accepted: false },
    { running: true, accepted: true },
    { running: true, accepted: false },
  ])(
    'updates async question waiting state only after an accepted reply (running=$running, accepted=$accepted)',
    async ({ running, accepted }) => {
      const { result } = await renderSession()
      mocks.send.mockImplementation(async (request, options) => {
        if (accepted)
          options?.onAccepted?.({
            accepted: true,
            taskId: address.taskId,
            ...(running
              ? { turnId: 'question-turn', guidanceId: request.clientUserMessageId }
              : {}),
          })
        return accepted
      })
      act(() => {
        reconcileRuntimeConversationSnapshot(address, [
          {
            id: 'question-turn',
            status: running ? 'streaming' : 'done',
            items: [
              {
                id: 'async-question',
                type: 'block',
                block: {
                  id: 'async-question',
                  type: 'tool',
                  toolName: 'request_user_input',
                  status: 'done',
                  createdAt: 1,
                  renderPayload: {
                    kind: 'request_user_input',
                    requestId: 'async-question',
                    delivery: 'async',
                    questions: [{ id: 'direction', question: 'Which direction?' }],
                  },
                },
              },
            ],
          },
        ])
        if (running) lifecycleStore.turnStarted(address, 'question-turn')
        lifecycleStore.userInputRequested(address, 'async')
      })
      expect(lifecycleStore.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(true)

      await act(async () => {
        expect(
          await result.current.sendRequestUserInputResponse({
            requestId: 'async-question',
            answers: { direction: { answers: ['Continue'] } },
          })
        ).toBe(accepted)
      })

      expect(lifecycleStore.getTask(address)?.derived.shouldShowSidebarWaiting).toBe(!accepted)
      expect(mocks.send).toHaveBeenCalledWith(
        expect.objectContaining({
          address,
          message: 'Continue',
          requestUserInputResponse: {
            requestId: 'async-question',
            delivery: 'async',
            answers: { direction: { answers: ['Continue'] } },
          },
        }),
        expect.any(Object)
      )
      if (running && accepted) {
        expect(result.current.queuedMessages).toContainEqual(
          expect.objectContaining({
            content: 'Continue',
            status: 'sending',
            deliveryMode: 'guidance',
          })
        )
        expect(result.current.messages).toContainEqual(
          expect.objectContaining({
            role: 'user',
            content: 'Continue',
            runtimeGuidance: true,
          })
        )
      }
      if (!accepted) {
        expect(result.current.queuedMessages).toContainEqual(
          expect.objectContaining({
            status: 'failed',
            requestUserInputResponse: {
              requestId: 'async-question',
              delivery: 'async',
              answers: { direction: { answers: ['Continue'] } },
            },
          })
        )
      }
      expect(mocks.guide).not.toHaveBeenCalled()
      expectDraftPreserved(result.current)
    }
  )

  test.each([true])(
    'retains a form while terminal history arrives before its response acknowledgment (accepted=%s)',
    async accepted => {
      const { result } = await renderSession()
      const response = { requestId: 2, answers: { audience: { answers: ['owner'] } } }
      const terminal: RuntimeConversationTurn = {
        id: 'elicitation-turn',
        status: 'done',
        items: [{ id: 'final', type: 'assistant_text', content: 'Complete' }],
      }
      act(() => {
        reconcileRuntimeConversationSnapshot(address, [
          {
            ...terminal,
            status: 'streaming',
            items: [
              {
                id: 'request-user-input-2',
                type: 'block',
                block: {
                  id: 'request-user-input-2',
                  type: 'tool',
                  toolName: 'request_user_input',
                  status: 'pending',
                  createdAt: 1,
                  renderPayload: {
                    kind: 'request_user_input',
                    requestId: 2,
                    questions: [{ id: 'audience', question: 'Access audience?' }],
                  },
                },
              },
            ],
          },
        ])
      })
      mocks.send.mockImplementation(async () => {
        replaceRuntimeConversationSnapshot(address, [terminal])
        return accepted
      })

      await act(async () => {
        expect(await result.current.sendRequestUserInputResponse(response)).toBe(accepted)
      })

      const form = getRuntimeConversationMessages(address)
        .flatMap(message => message.blocks ?? [])
        .find(block => block.id === 'request-user-input-2')
      expect(form).toBeDefined()
      expect(form?.renderPayload).toMatchObject({
        requestId: 2,
        ...(accepted ? { response } : {}),
      })
      if (!accepted) expect(form?.renderPayload).not.toHaveProperty('response')
      act(() => replaceRuntimeConversationSnapshot(address, [terminal]))
      expect(
        getRuntimeConversationMessages(address)
          .flatMap(message => message.blocks ?? [])
          .some(block => block.id === 'request-user-input-2')
      ).toBe(accepted)
    }
  )
})

test.each([true, false])(
  'dismisses a question group with one cancellation and restores all IDs on failure (%s)',
  async accepted => {
    const { result } = await renderSession()
    mocks.cancel.mockResolvedValueOnce(accepted)
    await act(async () => {
      await result.current.ignoreRequestUserInput([
        { kind: 'request_user_input', delivery: 'async', itemId: 'first' },
        { kind: 'request_user_input', delivery: 'async', itemId: 'second' },
      ])
    })
    expect(mocks.cancel).toHaveBeenCalledTimes(1)
    expect(result.current.answeredRequestUserInputIds.has('item:first')).toBe(accepted)
    expect(result.current.answeredRequestUserInputIds.has('item:second')).toBe(accepted)
  }
)

function completedGuidanceTurn(guidance: Partial<WorkbenchMessage> = {}): RuntimeConversationTurn {
  return {
    id: 'guidance-turn',
    status: 'done',
    items: [
      {
        id: 'native-guidance-item',
        position: 9,
        type: 'user_message',
        message: {
          id: 'guidance-message',
          role: 'user',
          content: 'Original guidance',
          status: 'done',
          createdAt: '2026-11-25T00:00:00.000Z',
          runtimeGuidance: true,
          ...guidance,
        },
      },
      {
        id: 'assistant-after-guidance',
        type: 'assistant_text',
        content: 'Completed response',
        createdAt: '2026-11-25T00:00:01.000Z',
      },
    ],
  }
}

test('updates a guidance correction in place before transport and never appends a duplicate', async () => {
  const correction = '    Revised guidance  \n'
  const { result } = await renderSession()
  act(() => reconcileRuntimeConversationSnapshot(address, [completedGuidanceTurn()]))
  const guidance = await waitFor(() => {
    const message = result.current.messages.find(item => item.id === 'guidance-message')
    expect(message).toBeDefined()
    return message!
  })
  let finish!: (accepted: boolean) => void
  let usersAtTransport: WorkbenchMessage[] = []
  mocks.send.mockImplementationOnce((_request, options) => {
    usersAtTransport = getRuntimeConversationMessages(address).filter(
      message => message.role === 'user'
    )
    return new Promise<boolean>(resolve => {
      finish = accepted => {
        if (accepted) {
          options?.onAccepted?.({
            accepted: true,
            taskId: address.taskId,
            turnId: 'correction-turn',
          })
        }
        resolve(accepted)
      }
    })
  })

  let sending!: Promise<boolean>
  act(() => {
    sending = result.current.editLastUserMessage(guidance, correction)
  })
  await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce())
  expect(usersAtTransport).toHaveLength(1)
  expect(usersAtTransport[0]).toMatchObject({
    id: 'guidance-message',
    runtimeItemId: 'native-guidance-item',
    content: correction,
  })

  const pendingGuidance = getRuntimeConversationMessages(address).filter(
    message => message.role === 'user'
  )
  expect(pendingGuidance).toHaveLength(1)
  expect(pendingGuidance[0]).toMatchObject({
    id: 'guidance-message',
    content: correction,
    runtimeGuidance: true,
  })
  expect(mocks.send.mock.calls[0][0].message).toContain(correction)
  expect(mocks.send.mock.calls[0][0].clientUserMessageId).not.toBe('guidance-message')
  expect(mocks.send.mock.calls[0][0].guidanceCorrection).toEqual({
    clientGuidanceId: 'guidance-message',
    content: correction,
  })

  await act(async () => {
    finish(true)
    await sending
  })
  expect(
    getRuntimeConversationMessages(address).filter(message => message.role === 'user')
  ).toHaveLength(1)
  expect(result.current.messages.filter(message => message.role === 'user')).toHaveLength(1)
})

test('admits an attachment-only guidance correction before transport', async () => {
  const { result } = await renderSession()
  act(() =>
    reconcileRuntimeConversationSnapshot(address, [
      completedGuidanceTurn({ content: '', attachments: [attachment] }),
    ])
  )
  const guidance = await waitFor(() => {
    const message = result.current.messages.find(item => item.id === 'guidance-message')
    expect(message).toBeDefined()
    return message!
  })
  let finish!: () => void
  let usersAtTransport: WorkbenchMessage[] = []
  mocks.send.mockImplementationOnce(() => {
    usersAtTransport = getRuntimeConversationMessages(address).filter(
      message => message.role === 'user'
    )
    return new Promise<boolean>(resolve => {
      finish = () => resolve(true)
    })
  })

  let sending!: Promise<boolean>
  act(() => {
    sending = result.current.editLastUserMessage(guidance, '')
  })
  await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce())
  expect(usersAtTransport).toHaveLength(1)
  expect(usersAtTransport[0]).toMatchObject({ id: 'guidance-message', content: '' })
  const request = mocks.send.mock.calls[0][0]
  expect(request.message).not.toBe('')
  expect(request.attachments).toEqual([attachment])
  expect(
    getRuntimeConversationMessages(address).filter(message => message.role === 'user')
  ).toHaveLength(1)

  await act(async () => {
    finish()
    await sending
  })
  expect(
    getRuntimeConversationMessages(address).filter(message => message.role === 'user')
  ).toHaveLength(1)
})

test.each([true, false])(
  'settles the whole async group only after the runtime accepts its response (accepted=%s)',
  async accepted => {
    const { result } = await renderSession()
    mocks.send.mockResolvedValueOnce(accepted)
    act(() => {
      reconcileRuntimeConversationSnapshot(address, [
        {
          id: 'group-turn',
          status: 'streaming',
          items: ['first', 'second'].map(itemId => ({
            id: itemId,
            type: 'block',
            block: {
              id: itemId,
              type: 'tool',
              toolName: 'request_user_input',
              status: 'done',
              createdAt: 1,
              renderPayload: {
                kind: 'request_user_input',
                delivery: 'async',
                itemId,
                questions: [{ id: 'question_1', question: `${itemId}?` }],
              },
            },
          })),
        },
      ])
      lifecycleStore.turnStarted(address, 'group-turn')
    })
    const response = {
      itemId: 'first',
      answers: {
        question_1: { answers: ['One'] },
        '["item:second","question_1",0]': { answers: ['Two'] },
      },
    }
    const responses = pendingRequestUserInputResponses(response, result.current.messages)
    await act(async () => {
      expect(
        await result.current.sendRequestUserInputResponse(response, {
          requestUserInputResponses: responses,
        })
      ).toBe(accepted)
    })
    if (accepted) {
      expect(result.current.messages.flatMap(message => message.blocks ?? [])).toMatchObject([
        {
          renderPayload: {
            response: { itemId: 'first', answers: { question_1: { answers: ['One'] } } },
          },
        },
        {
          renderPayload: {
            response: { itemId: 'second', answers: { question_1: { answers: ['Two'] } } },
          },
        },
      ])
    }
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({
        requestUserInputResponse: { ...response, delivery: 'async' },
      }),
      expect.objectContaining({ onAccepted: expect.any(Function) })
    )
    expect(mocks.guide).not.toHaveBeenCalled()
    expect(result.current.answeredRequestUserInputIds.has('item:first')).toBe(accepted)
    expect(result.current.answeredRequestUserInputIds.has('item:second')).toBe(accepted)
    expect(
      pendingRequestUserInputPayload(
        result.current.messages,
        result.current.answeredRequestUserInputIds
      ) === null
    ).toBe(accepted)
  }
)

describe('pendingRequestUserInputPayload with steered guidance and source events', () => {
  const approvalMessage = (turnId = 'turn-1') => ({
    id: `${turnId}:assistant`,
    role: 'assistant' as const,
    content: '',
    status: 'done' as const,
    turnId,
    blocks: [
      {
        id: `${turnId}:approval`,
        type: 'tool' as const,
        subtaskId: turnId,
        toolName: 'mcp_server_elicitation',
        status: 'pending' as const,
        createdAt: 1,
        renderPayload: {
          kind: 'request_user_input',
          interactionKind: 'mcp_form',
          requestId: 0,
          itemId: 'mcp_server_elicitation',
          interactionScope: turnId,
          questions: [
            {
              id: '__mcp_approval',
              question: 'Confirm sending DingTalk reply',
              options: [{ label: 'Allow' }, { label: 'Decline' }],
            },
          ],
        },
      },
    ],
  })

  const asyncQuestionMessage = (turnId = 'turn-1') => ({
    id: `${turnId}:async-assistant`,
    role: 'assistant' as const,
    content: '',
    status: 'done' as const,
    turnId,
    blocks: [
      {
        id: `${turnId}:async`,
        type: 'tool' as const,
        subtaskId: turnId,
        toolName: 'request_user_input_async',
        status: 'pending' as const,
        createdAt: 1,
        renderPayload: {
          kind: 'request_user_input',
          delivery: 'async',
          requestId: 'async-1',
          itemId: 'async-1',
          questions: [{ id: 'q1', question: 'Which recipient?' }],
        },
      },
    ],
  })

  test('keeps a blocking approval pending after steered source events or human guidance', () => {
    const connectionWorkGuidance = {
      id: 'followup-1',
      role: 'user' as const,
      content: 'AI协作试点项目 · 崔嘉琪\n@姚四芳 【另一个无关的消息】',
      status: 'done' as const,
      turnId: 'turn-1',
      runtimeGuidance: true,
      source: { source: 'connection_work' },
    }
    const humanGuidance = {
      id: 'human-guidance-1',
      role: 'user' as const,
      content: 'Also check the docs',
      status: 'done' as const,
      turnId: 'turn-1',
      runtimeGuidance: true,
    }
    expect(
      pendingRequestUserInputPayload([approvalMessage(), connectionWorkGuidance])
    ).toMatchObject({ requestId: 0, itemId: 'mcp_server_elicitation' })
    expect(pendingRequestUserInputPayload([approvalMessage(), humanGuidance])).toMatchObject({
      requestId: 0,
      itemId: 'mcp_server_elicitation',
    })
  })

  test('does not resurrect an earlier turn approval after a new non-guidance human turn', () => {
    const newHumanTurn = {
      id: 'turn-2-user',
      role: 'user' as const,
      content: 'Start something else',
      status: 'done' as const,
      turnId: 'turn-2',
    }
    expect(pendingRequestUserInputPayload([approvalMessage('turn-1'), newHumanTurn])).toBeNull()
  })

  test('keeps async questions pending across automated source events until a human replies', () => {
    const sourceEvent = {
      id: 'source-event-1',
      role: 'user' as const,
      content: 'Incoming unrelated DingTalk mention',
      status: 'done' as const,
      turnId: 'turn-1',
      runtimeGuidance: true,
      source: { source: 'connection_work' },
    }
    expect(pendingRequestUserInputPayload([asyncQuestionMessage(), sourceEvent])).toMatchObject({
      requestId: 'async-1',
    })
    const humanReply = {
      id: 'human-reply-1',
      role: 'user' as const,
      content: 'Send to project group',
      status: 'done' as const,
      turnId: 'turn-2',
    }
    expect(
      pendingRequestUserInputPayload([asyncQuestionMessage(), sourceEvent, humanReply])
    ).toBeNull()
  })
})

describe('blank pane scope isolation', () => {
  test('keeps blank pane attachments, drafts, and sends isolated from an active runtime task pane', async () => {
    const blankScopeKey = 'blank:1'
    const blankAttachment = {
      id: 99,
      filename: 'cross-session.txt',
      mime_type: 'text/plain',
      file_extension: '.txt',
      local_path: '/cross-session.txt',
      status: 'ready' as const,
    }
    const handleFileSelectForScope = vi.fn()
    const sendCurrentInput = vi.fn().mockResolvedValue(true)
    const projectChat = mocks.context.projectChat as Record<string, unknown>
    projectChat.scopeKey = scopeKey
    projectChat.attachmentStateByScope = {
      [scopeKey]: { attachments: [], uploadingFiles: new Map(), errors: new Map() },
      [blankScopeKey]: {
        attachments: [blankAttachment],
        uploadingFiles: new Map(),
        errors: new Map(),
      },
    }
    projectChat.handleFileSelectForScope = handleFileSelectForScope
    mocks.context.sendCurrentInput = sendCurrentInput

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        StrictMode,
        null,
        createElement(RuntimeTaskLifecycleProvider, { store: lifecycleStore, children })
      )

    const existingPane = renderHook(
      () =>
        useWorkbenchPaneSession({
          currentRuntimeTask: address,
          scopeKey,
          debugSnapshotEnabled: false,
        }),
      { wrapper }
    )
    const blankPane = renderHook(
      () =>
        useWorkbenchPaneSession({
          currentRuntimeTask: null,
          scopeKey: blankScopeKey,
          debugSnapshotEnabled: false,
        }),
      { wrapper }
    )

    await waitFor(() => expect(existingPane.result.current.transcriptLoading).toBe(false))
    expect(existingPane.result.current.scopeKey).toBe(scopeKey)
    expect(blankPane.result.current.scopeKey).toBe(blankScopeKey)
    expect(existingPane.result.current.attachments).toEqual([])
    expect(blankPane.result.current.attachments).toEqual([blankAttachment])

    const uploadedFile = new File(['hello'], 'cross-session.txt', { type: 'text/plain' })
    act(() => {
      blankPane.result.current.handleFileSelect([uploadedFile])
      blankPane.result.current.setInput('New blank draft')
    })
    expect(handleFileSelectForScope).toHaveBeenCalledWith(blankScopeKey, [uploadedFile])
    expect(blankPane.result.current.getInput()).toBe('New blank draft')
    expect(existingPane.result.current.getInput()).toBe(draft)

    await act(async () => {
      expect(await existingPane.result.current.send('ONLY_TEXT_MESSAGE')).toBe(true)
    })
    expect(mocks.send).toHaveBeenCalledTimes(1)
    const runtimeRequest = mocks.send.mock.calls[0][0]
    expect(runtimeRequest.message).toBe('ONLY_TEXT_MESSAGE')
    expect(runtimeRequest.attachments).toBeUndefined()
    expect(runtimeRequest.attachmentIds).toBeUndefined()

    await act(async () => {
      expect(await blankPane.result.current.send('Start new chat with attachment')).toBe(true)
    })
    expect(sendCurrentInput).toHaveBeenCalledWith(
      'Start new chat with attachment',
      expect.objectContaining({
        forceNewTask: true,
        preserveAttachments: true,
        attachments: [blankAttachment],
      })
    )
    expect(mocks.resetAttachments).toHaveBeenCalledWith(blankScopeKey)
  })

  test('never inherits a runtime task scope when a blank pane omits scopeKey', () => {
    const projectChat = mocks.context.projectChat as Record<string, unknown>
    projectChat.scopeKey = scopeKey

    const blankPane = renderHook(
      () =>
        useWorkbenchPaneSession({
          currentRuntimeTask: null,
          debugSnapshotEnabled: false,
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(
            StrictMode,
            null,
            createElement(RuntimeTaskLifecycleProvider, { store: lifecycleStore, children })
          ),
      }
    )

    expect(blankPane.result.current.scopeKey).toBe('blank:0')
    expect(blankPane.result.current.attachments).toEqual([])
  })

  test('isolates empty sends and preserves newer drafts when blank pane submission fails', async () => {
    const blankScopeKey = 'blank:2'
    const blankAttachment = {
      id: 101,
      filename: 'retry-me.txt',
      mime_type: 'text/plain',
      file_extension: '.txt',
      local_path: '/retry-me.txt',
      status: 'ready' as const,
    }
    const addExistingAttachmentForScope = vi.fn()
    let finishSend!: (accepted: boolean) => void
    const sendCurrentInput = vi.fn().mockImplementation(
      () =>
        new Promise<boolean>(resolve => {
          finishSend = resolve
        })
    )
    const projectChat = mocks.context.projectChat as Record<string, unknown>
    projectChat.scopeKey = scopeKey
    projectChat.attachmentStateByScope = {
      [scopeKey]: { attachments: [attachment], uploadingFiles: new Map(), errors: new Map() },
      [blankScopeKey]: { attachments: [], uploadingFiles: new Map(), errors: new Map() },
    }
    projectChat.addExistingAttachmentForScope = addExistingAttachmentForScope
    projectChat.setBlankPaneSelectedModelOption = vi.fn()
    mocks.context.sendCurrentInput = sendCurrentInput

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        StrictMode,
        null,
        createElement(RuntimeTaskLifecycleProvider, { store: lifecycleStore, children })
      )

    const blankPane = renderHook(
      () =>
        useWorkbenchPaneSession({
          currentRuntimeTask: null,
          scopeKey: blankScopeKey,
          debugSnapshotEnabled: false,
        }),
      { wrapper }
    )

    // Empty send must not inherit the active runtime task's attachments or post errors there.
    await act(async () => {
      await blankPane.result.current.send('')
    })
    expect(sendCurrentInput).toHaveBeenCalledWith(
      '',
      expect.objectContaining({
        forceNewTask: true,
        attachments: [],
        preserveAttachments: true,
        onError: expect.any(Function),
      })
    )
    const emptySendOnError = sendCurrentInput.mock.calls[0][1].onError as (error: string) => void
    emptySendOnError('请输入内容或添加附件后再发送')
    expect(mocks.setError).toHaveBeenCalledWith(blankScopeKey, '请输入内容或添加附件后再发送')

    // Failed send restores attachments only to blankScopeKey and never overwrites a newer edit.
    projectChat.attachmentStateByScope = {
      [scopeKey]: { attachments: [attachment], uploadingFiles: new Map(), errors: new Map() },
      [blankScopeKey]: {
        attachments: [blankAttachment],
        uploadingFiles: new Map(),
        errors: new Map(),
      },
    }
    blankPane.rerender()
    act(() => {
      blankPane.result.current.setInput('Initial blank prompt')
    })

    let pendingSend!: Promise<boolean>
    act(() => {
      pendingSend = blankPane.result.current.send()
    })
    act(() => {
      blankPane.result.current.setInput('Newer draft while sending')
      blankPane.result.current.onDraftEdit()
    })
    await act(async () => {
      finishSend(false)
      expect(await pendingSend).toBe(false)
    })

    expect(blankPane.result.current.getInput()).toBe('Newer draft while sending')
    expect(addExistingAttachmentForScope).toHaveBeenCalledWith(blankScopeKey, blankAttachment)
    expect(addExistingAttachmentForScope).not.toHaveBeenCalledWith(scopeKey, expect.anything())
    expect(mocks.resetAttachments).toHaveBeenCalledWith(blankScopeKey)
    expect(mocks.resetAttachments).not.toHaveBeenCalledWith(scopeKey)
  })

  test('routes blank pane model submission and goal collaboration mode through the blank pane scope', async () => {
    const blankScopeKey = 'blank:3'
    const blankModel = {
      name: 'gpt-5.5',
      displayName: 'GPT-5.5',
      type: 'public' as const,
      provider: 'cloud',
    }
    const leftTaskModel = {
      name: 'gpt-5.6-luna',
      displayName: 'GPT-5.6 Luna',
      type: 'runtime' as const,
      provider: 'local',
    }
    const setGlobalModelOption = vi.fn()
    const setBlankPaneSelectedModelOption = vi.fn()
    const resolveBlankPaneModelSelection = vi.fn(() => ({
      selectionReady: true,
      selectedModel: blankModel,
      selectedModelOptions: { reasoning: 'high' },
    }))
    const sendCurrentInput = vi.fn().mockResolvedValue(true)
    const projectChat = mocks.context.projectChat as Record<string, unknown>
    projectChat.scopeKey = scopeKey
    projectChat.models = [leftTaskModel, blankModel]
    projectChat.selectedModel = leftTaskModel
    projectChat.selectedModelOptions = { reasoning: 'low' }
    projectChat.getSelectedModel = vi.fn(() => leftTaskModel)
    projectChat.getSelectedModelOptions = vi.fn(() => ({ reasoning: 'low' }))
    projectChat.setSelectedModelOption = setGlobalModelOption
    projectChat.resolveBlankPaneModelSelection = resolveBlankPaneModelSelection
    projectChat.setBlankPaneSelectedModelOption = setBlankPaneSelectedModelOption
    projectChat.attachmentStateByScope = {
      [scopeKey]: { attachments: [], uploadingFiles: new Map(), errors: new Map() },
      [blankScopeKey]: { attachments: [], uploadingFiles: new Map(), errors: new Map() },
    }
    mocks.context.sendCurrentInput = sendCurrentInput

    const blankPane = renderHook(
      () =>
        useWorkbenchPaneSession({
          currentRuntimeTask: null,
          scopeKey: blankScopeKey,
          projectId: 42,
          debugSnapshotEnabled: false,
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(
            StrictMode,
            null,
            createElement(RuntimeTaskLifecycleProvider, { store: lifecycleStore, children })
          ),
      }
    )

    // Normal blank-pane message submission carries the blank pane's own modelSelection.
    await act(async () => {
      expect(await blankPane.result.current.send('Start scoped chat')).toBe(true)
    })
    expect(resolveBlankPaneModelSelection).toHaveBeenCalledWith(blankScopeKey, 42)
    expect(sendCurrentInput).toHaveBeenCalledWith(
      'Start scoped chat',
      expect.objectContaining({
        forceNewTask: true,
        modelSelection: expect.objectContaining({
          modelName: blankModel.name,
          modelType: blankModel.type,
          options: expect.objectContaining({ reasoning: 'high' }),
        }),
      })
    )

    // Entering goal mode writes collaborationMode to the blank pane scope, never the global active task.
    await act(async () => {
      expect(await blankPane.result.current.setCurrentGoal()).toBe(true)
    })
    expect(setBlankPaneSelectedModelOption).toHaveBeenCalledWith(
      blankScopeKey,
      'collaborationMode',
      'default',
      42
    )
    expect(setGlobalModelOption).not.toHaveBeenCalled()

    await act(async () => {
      expect(await blankPane.result.current.send('Start scoped goal')).toBe(true)
    })
    expect(sendCurrentInput).toHaveBeenLastCalledWith(
      'Start scoped goal',
      expect.objectContaining({
        forceNewTask: true,
        initialGoal: expect.objectContaining({ objective: 'Start scoped goal' }),
        modelSelection: expect.objectContaining({
          modelName: blankModel.name,
          modelType: blankModel.type,
          options: expect.objectContaining({ reasoning: 'high' }),
        }),
      })
    )
  })

  test('records pending blank pane messages before async preparation and recovers on failure or throw', async () => {
    const blankScopeKey = 'blank:4'
    const blankAttachment = {
      id: 104,
      filename: 'pending-scope.txt',
      mime_type: 'text/plain',
      file_extension: '.txt',
      local_path: '/pending-scope.txt',
      status: 'ready' as const,
    }
    const addExistingAttachmentForScope = vi.fn()
    let finishSend!: (result: boolean | RuntimeTaskAddress) => void
    let failSend!: (error: Error) => void
    let capturedOptions:
      | {
          onError?: (error: string) => void
          onRuntimeTaskOptimisticOpen?: (address: RuntimeTaskAddress) => void
          optimisticUserMessage?: WorkbenchMessage
        }
      | undefined
    const sendCurrentInput = vi.fn().mockImplementation((_input, options) => {
      capturedOptions = options
      return new Promise<boolean | RuntimeTaskAddress>((resolve, reject) => {
        finishSend = resolve
        failSend = reject
      })
    })
    const projectChat = mocks.context.projectChat as Record<string, unknown>
    projectChat.scopeKey = scopeKey
    projectChat.attachmentStateByScope = {
      [scopeKey]: { attachments: [attachment], uploadingFiles: new Map(), errors: new Map() },
      [blankScopeKey]: {
        attachments: [blankAttachment],
        uploadingFiles: new Map(),
        errors: new Map(),
      },
    }
    projectChat.addExistingAttachmentForScope = addExistingAttachmentForScope
    projectChat.setBlankPaneSelectedModelOption = vi.fn()
    mocks.context.sendCurrentInput = sendCurrentInput

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        StrictMode,
        null,
        createElement(RuntimeTaskLifecycleProvider, { store: lifecycleStore, children })
      )

    const existingPane = renderHook(
      () =>
        useWorkbenchPaneSession({
          currentRuntimeTask: address,
          scopeKey,
          debugSnapshotEnabled: false,
        }),
      { wrapper }
    )
    const blankPane = renderHook(
      () =>
        useWorkbenchPaneSession({
          currentRuntimeTask: null,
          scopeKey: blankScopeKey,
          debugSnapshotEnabled: false,
        }),
      { wrapper }
    )
    await waitFor(() => expect(existingPane.result.current.transcriptLoading).toBe(false))

    // 1. Blocked preparation keeps the pending message visible after clearing draft, then cleans up on failure.
    act(() => {
      blankPane.result.current.setInput('Pending blank message')
    })
    let firstSend!: Promise<boolean>
    act(() => {
      firstSend = blankPane.result.current.send()
    })
    expect(blankPane.result.current.getInput()).toBe('')
    expect(blankPane.result.current.sending).toBe(true)
    expect(blankPane.result.current.waitingForAssistant).toBe(true)
    expect(blankPane.result.current.messages).toEqual([
      expect.objectContaining({
        id: capturedOptions?.optimisticUserMessage?.id,
        role: 'user',
        content: 'Pending blank message',
        status: 'pending',
        attachments: [expect.objectContaining({ id: blankAttachment.id })],
      }),
    ])
    expect(existingPane.result.current.messages).toEqual([])

    await act(async () => {
      capturedOptions?.onError?.('模型准备已取消')
      finishSend(false)
      expect(await firstSend).toBe(false)
    })
    expect(blankPane.result.current.messages).toEqual([])
    expect(blankPane.result.current.sending).toBe(false)
    expect(blankPane.result.current.waitingForAssistant).toBe(false)
    expect(blankPane.result.current.getInput()).toBe('Pending blank message')
    expect(addExistingAttachmentForScope).toHaveBeenCalledWith(blankScopeKey, blankAttachment)
    expect(mocks.setError).toHaveBeenCalledWith(blankScopeKey, '模型准备已取消')
    expect(mocks.setError).not.toHaveBeenCalledWith(scopeKey, expect.anything())

    // 2. Direct rejection during preparation clears pending state, restores draft, and reports error.
    let rejectedSend!: Promise<boolean>
    act(() => {
      rejectedSend = blankPane.result.current.send()
    })
    expect(blankPane.result.current.messages).toHaveLength(1)
    expect(blankPane.result.current.messages[0]?.status).toBe('pending')
    await act(async () => {
      failSend(new Error('Model preparation crashed'))
      await expect(rejectedSend).rejects.toThrow('Model preparation crashed')
    })
    expect(blankPane.result.current.messages).toEqual([])
    expect(blankPane.result.current.sending).toBe(false)
    expect(blankPane.result.current.getInput()).toBe('Pending blank message')
    expect(mocks.setError).toHaveBeenCalledWith(blankScopeKey, 'Model preparation crashed')

    // 3. Goal blank-pane send also records pending message synchronously and cleans up on failure.
    await act(async () => {
      expect(await blankPane.result.current.setCurrentGoal()).toBe(true)
    })
    act(() => {
      blankPane.result.current.setInput('Ship goal while model prepares')
    })
    let goalSend!: Promise<boolean>
    act(() => {
      goalSend = blankPane.result.current.send()
    })
    expect(blankPane.result.current.getInput()).toBe('')
    expect(blankPane.result.current.sending).toBe(true)
    expect(blankPane.result.current.messages).toEqual([
      expect.objectContaining({
        role: 'user',
        content: 'Ship goal while model prepares',
        status: 'pending',
        runtimeGoalRequest: true,
      }),
    ])
    await act(async () => {
      finishSend(false)
      expect(await goalSend).toBe(false)
    })
    expect(blankPane.result.current.messages).toEqual([])
    expect(blankPane.result.current.sending).toBe(false)
    expect(blankPane.result.current.goalDraftActive).toBe(true)
    expect(blankPane.result.current.getInput()).toBe('Ship goal while model prepares')
  })

  test('keeps a parallel draft while the blank pane is admitting a message group', async () => {
    const scope = 'blank:8'
    const { draftStore } = mocks.context.projectChat as {
      draftStore: ReturnType<typeof createScopedDraftStore>
    }
    const first = {
      id: 'sequence-head',
      content: 'First',
      createdAt: '',
      status: 'sending',
    } as const
    admitSequence(draftStore, scope, [first], async () => address, 'Send failed')
    const pane = renderHook(
      () => useWorkbenchPaneSession({ currentRuntimeTask: null, scopeKey: scope }),
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(RuntimeTaskLifecycleProvider, { store: lifecycleStore, children }),
      }
    )
    act(() => pane.result.current.setInput('Compare models'))
    await act(async () => {
      expect(
        await pane.result.current.send(undefined, {
          parallelModels: [
            {
              label: 'Second model',
              selection: { modelName: 'model-b', modelType: 'runtime', options: {} },
            },
          ],
          onParallelTasksReady: vi.fn(),
        })
      ).toBe(false)
    })
    expect(readSequenceAdmissionMessages(draftStore, scope)).toEqual([first])
    expect(pane.result.current.getInput()).toBe('Compare models')
    expect(mocks.send).not.toHaveBeenCalled()
  })

  test('keeps a successful parallel task when the primary launch throws during preparation', async () => {
    const scope = 'blank:8'
    const launched = { ...address, taskId: 'parallel-task', threadId: 'parallel-thread' }
    const onParallelTasksReady = vi.fn()
    let resolveParallel!: (result: RuntimeTaskAddress) => void
    mocks.context.sendCurrentInput = vi.fn((_text, options) => {
      if (options.openInMainPane === false) {
        return new Promise<RuntimeTaskAddress>(resolve => {
          resolveParallel = resolve
        })
      }
      return Promise.reject(new Error('Primary model preparation failed'))
    })
    const pane = renderHook(
      () => useWorkbenchPaneSession({ currentRuntimeTask: null, scopeKey: scope }),
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(RuntimeTaskLifecycleProvider, { store: lifecycleStore, children }),
      }
    )
    act(() => pane.result.current.setInput('Compare models'))

    let submission!: Promise<boolean>
    act(() => {
      submission = pane.result.current.send(undefined, {
        parallelModels: [
          {
            label: 'Second model',
            selection: { modelName: 'model-b', modelType: 'runtime', options: {} },
          },
        ],
        onParallelTasksReady,
      })
    })
    expect(pane.result.current.getInput()).toBe('')
    expect(pane.result.current.messages).toEqual([
      expect.objectContaining({ content: 'Compare models', status: 'pending' }),
    ])

    await act(async () => {
      resolveParallel(launched)
      expect(await submission).toBe(true)
    })
    expect(onParallelTasksReady).toHaveBeenCalledExactlyOnceWith([launched])
    expect(pane.result.current.getInput()).toBe('')
    expect(pane.result.current.messages).toEqual([])
    expect(mocks.setError).toHaveBeenCalledWith(
      getRuntimeTaskChatScopeKey(launched),
      [
        zhCommon.workbench.parallel_primary_failed,
        zhCommon.workbench.project_chat_send_failed,
      ].join('\n')
    )
  })
})
