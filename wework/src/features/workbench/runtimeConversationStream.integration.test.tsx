import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import {
  clearTaskProjectSelection,
  setProjectSelectionOwner,
  isSelectionCleared,
  clearSessionProjectSelections,
} from '@/features/todo/projectTaskSelectionState'
import { createDeliveryApi, type CloudProject } from '@/api/deliveries'
import { ApiError, type HttpClient } from '@/api/http'
import type { LocalExecutorEvent } from '@/desktop/localExecutor'
import type { HandoffSegmentRecord, RuntimeTaskSummary, UnifiedModel } from '@/types/api'
import { createRuntimeWorkApiFromIpc } from '@/api/local/localServices'
import {
  createWorkbenchCloudProjectContextSource,
  type CloudProjectContextObservation,
} from '@/components/layout/workbenchCloudProjectContextSource'
import { workbenchCloudProjectPendingBindings } from '@/components/layout/workbenchCloudProjectPendingBindings'
import {
  forgetProjectSpaceTaskBinding,
  rememberProjectSpaceTaskBinding,
  publishProjectSpaceTaskBindingChanged,
  subscribeProjectSpaceTaskBindingChanged,
  projectSpaceForRuntimeTask,
  reconcileProjectSpaceTaskBindings,
  verifyCloudUnlink,
  needsCloudUnlinkVerification,
  unlinkProjectTaskContext,
} from '@/features/todo/projectSpaceSelection'
import { createRuntimeChatStream } from '@/api/runtime/runtimeChatStream'
import {
  isHandoffEligibleRuntimeTask,
  useDesktopPaneHandoff,
} from '@/components/layout/useDesktopPaneHandoff'
import { createPaneCoreCommands } from '@/components/layout/workbenchPaneCoreCommands'
import { createPaneQueueGoalCommands } from '@/components/layout/workbenchPaneQueueGoalCommands'
import { getRuntimeConversationQueueController } from './runtimeConversationQueueController'
import { sendRuntimeQueuedMessage } from './runtimeQueuedMessageSender'
import { runtimeTaskModelControlOverrides } from './runtimeTaskModelControls'
import { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import { deriveRuntimePaneStatus } from './runtimePaneStatus'
import { renderRuntimeTaskLifecycle } from './runtimeTaskLifecycle/RuntimeTaskLifecycleStreamCoordinator.fixtures'
import { useRuntimeTaskModelSelection } from './useRuntimeTaskModelSelection'
import { useWorkbenchModels } from './useWorkbenchModels'
import { useWorkbenchRuntimeMessaging } from './useWorkbenchRuntimeMessaging'
import { createWorkbenchRuntimeOperations } from './workbenchRuntimeOperations'
import { initialWorkbenchState } from './workbenchReducer'
import type { WorkbenchServices } from './workbenchServices'
import {
  applyRuntimeConversationAction,
  beginRuntimeConversationHydration,
  clearRuntimeConversationCacheForTests,
  completeRuntimeConversationHydration,
  getRuntimeConversationQueuedMessages,
  getRuntimeConversationTurns,
  replaceRuntimeConversationSnapshot,
  runtimeConversationKey,
} from './runtimeConversationCache'
import { registerRuntimeConversationStream } from './runtimeConversationStreamCoordinator'
import { useRuntimeConversationSnapshot } from './useRuntimeConversationSnapshot'
import { mergeRuntimeConversationTurns } from './runtimeConversationTurns'
import type { RuntimeConversationTurn } from '@/types/workbench'

test.each([new TypeError('disconnected'), new SyntaxError('incomplete response')])(
  'verifies a lost project-only receipt before removing anything else (%s)',
  async failure => {
    const task = { deviceId: 'device', taskId: 'lost-project' }
    const remove = vi.fn().mockRejectedValue(failure)
    const get = vi.fn().mockResolvedValue({ current: { cloud_project_id: 'next' } })
    const api = createDeliveryApi({ delete: remove, get } as unknown as HttpClient)
    const project = { projectStore: 'backend', projectId: 'old' } as const
    const unlink = () => unlinkProjectTaskContext(api, task, project)
    const results = await Promise.allSettled([
      unlink(),
      unlinkProjectTaskContext(api, task, project, 'A'),
    ])
    expect(results.map(row => row.status)).toEqual(['rejected', 'rejected'])
    await expect(unlink()).rejects.toThrow('Missing cloud unlink receipt')
    await verifyCloudUnlink(task)
    expect(remove).toHaveBeenCalledOnce()
    expect(get).toHaveBeenCalledOnce()
    expect(projectSpaceForRuntimeTask(task)?.projectId).toBe('next')
    forgetProjectSpaceTaskBinding(task, { ...project, projectId: 'next' })
  }
)

test('removing a project-only binding honors the surviving cloud Issue', async () => {
  const task = { deviceId: 'device', taskId: 'project-only' }
  const remove = vi
    .fn()
    .mockResolvedValueOnce({ current: { cloud_project_id: '44' } })
    .mockResolvedValueOnce(null)
  const api = createDeliveryApi({ delete: remove } as unknown as HttpClient)
  const project = { projectStore: 'backend', projectId: '42' } as const
  const unlink = () => unlinkProjectTaskContext(api, task, project)
  await unlink()
  expect(remove).toHaveBeenCalledWith(
    '/v1/runtime-tasks/cloud-context',
    { ...task, returnSelection: true },
    expect.anything()
  )
  expect(projectSpaceForRuntimeTask(task)).toEqual({ ...project, projectId: '44' })
  await expect(unlink()).rejects.toThrow('Missing cloud unlink receipt')
  clearTaskProjectSelection(task)
})

const address = { deviceId: 'device', taskId: 'task' }
const previous: RuntimeConversationTurn[] = [
  { id: 'previous', position: 10, status: 'done' as const, items: [] },
  {
    id: 'goal-continuation',
    status: 'done',
    items: [{ id: 'old-reply', type: 'assistant_text', content: 'Browser blocked' }],
  },
]

afterEach(clearRuntimeConversationCacheForTests)

test.each(['acp', 'claude_code'] as const)(
  'allows a handoff after %s settles while the list still reports running',
  runtime => {
    const store = new RuntimeTaskLifecycleStore('handoff-eligibility')
    const currentRuntimeTask = { ...address, runtime }
    const summary: RuntimeTaskSummary = {
      ...currentRuntimeTask,
      workspacePath: '/workspace',
      title: 'Example',
      running: true,
      status: 'running',
      goalStatus: runtime === 'claude_code' ? 'complete' : null,
    }
    const canSwitch = (hasQueuedMessages = false) =>
      isHandoffEligibleRuntimeTask({
        currentRuntimeTask,
        usesLocalDevice: true,
        hasQueuedMessages,
        summary,
        paneStatus: deriveRuntimePaneStatus({
          messages: [],
          currentRuntimeTask,
          lifecycle: store.getTask(currentRuntimeTask),
        }),
      })
    expect(canSwitch()).toBe(false)
    store.syncRuntimeTask(currentRuntimeTask, summary)
    for (const id of ['first', 'second']) {
      store.turnStarted(currentRuntimeTask, id)
      expect(canSwitch()).toBe(false)
      store.turnSettled(currentRuntimeTask, id, 'succeeded')
      if (runtime === 'acp') {
        expect(canSwitch()).toBe(false)
        store.syncRuntimeTranscriptSnapshot(currentRuntimeTask, {
          running: false,
          turns: [{ id, status: 'completed', completedAt: id === 'first' ? 1 : 2 }],
        })
      }
      expect(canSwitch()).toBe(true)
      expect(canSwitch(true)).toBe(false)
      store.userInputRequested(currentRuntimeTask, 'async')
      expect(canSwitch()).toBe(false)
      store.userInputResponded(currentRuntimeTask)
      expect(canSwitch()).toBe(true)
    }
  }
)

test.each([
  ['retry', 'unchanged', undefined],
  ['retry', 'same-name', 'restored'],
  ['retry', 'model', 'chosen'],
  ['retry', 'option', 'initial'],
  ['retry', 'attempt', 'initial'],
  ['retry', 'segment', 'initial'],
  ['retry', 'started', undefined],
  ['send', 'unchanged', 'initial'],
  ['send', 'unlisted', 'initial'],
  ['send', 'model', 'chosen'],
  ['send', 'option', 'initial'],
  ['send', 'permission-after-switch', 'initial'],
  ['send', 'segment', 'chosen'],
])(
  'restores only the current handoff after a delayed %s (%s)',
  async (operation, change, expectedModel) => {
    const retry = operation === 'retry'
    const previousChoice = change === 'permission-after-switch'
    const source = { ...address, runtime: 'claude_code' as const }
    const task = retry ? source : { ...address, runtime: 'codex' as const }
    const failed: HandoffSegmentRecord = {
      taskId: task.taskId,
      segmentId: 'segment',
      segmentSeq: 1,
      firstTurnId: 'failed',
      runtime: task.runtime,
      executionState: 'failed',
      modelLabel: 'Native',
      handoffMeta: {
        permissionProfile: ':workspace',
        ...(change === 'same-name' && {
          modelSelection: {
            modelName: 'restored',
            modelType: 'runtime',
            options: { runnerModelRuntime: 'claude_code' },
          },
        }),
      },
      handoffReason: 'provider_switch',
      startedAt: 1,
    }
    const attempt = (n: number): HandoffSegmentRecord => ({
      ...failed,
      firstTurnId: 'turn-' + n,
      executionState: 'running',
      handoffMeta: { ...failed.handoffMeta, retryAttempt: n, retryClientMessageId: 'user-' + n },
    })
    let receive!: (event: LocalExecutorEvent) => void
    const chatStream = createRuntimeChatStream({
      subscribe: async handler => {
        receive = handler
        return () => {}
      },
      request: vi.fn(),
    })
    const emit = (
      segment: HandoffSegmentRecord,
      modelSelection?: RuntimeTaskSummary['modelSelection']
    ) => {
      const summary = {
        ...task,
        title: 'Example',
        workspacePath: '',
        modelSelection,
        activeSegmentId: segment.segmentId,
        handoffCount: segment.segmentSeq,
        snapshotRevision: String(10 + segment.segmentSeq),
        // The executor publishes the committed segment before scheduling its first turn.
        ...(segment.executionState === 'pending_launch' && {
          running: false,
          completedAt: 1,
          threadId: null,
          runtimeHandle: { runtime: task.runtime, runtimePermissionProfile: ':workspace' },
        }),
      }
      receive({
        event: 'runtime.task.handoff',
        payload: {
          ...task,
          subtaskId: 'handoff-' + segment.segmentId,
          data: { segment, task: summary },
        },
      })
    }
    const blocked = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let nextPayload: Record<string, unknown> | undefined
    let emitCommit!: () => void
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'runtime.models.sync_creation_profiles') return { success: true }
      if (method === 'runtime.tasks.send') {
        if (params?.clientUserMessageId === 'follow-up') {
          nextPayload = params
          return { ...task, accepted: true }
        }
        expect(params).toMatchObject({
          handoffTaskId: task.taskId,
          handoffTarget: { runtime: task.runtime, permissionProfile: ':workspace' },
          modelSelection: { modelName: 'initial' },
          executionRequest: { new_session: true },
        })
        emitCommit = () =>
          emit(
            { ...failed, firstTurnId: 'turn-1', executionState: 'pending_launch' },
            params?.modelSelection as RuntimeTaskSummary['modelSelection']
          )
        emitCommit()
        blocked.resolve()
        await release.promise
        return {
          ...task,
          accepted: true,
          handoffSegmentId: failed.segmentId,
          status: change === 'unchanged' ? 'queued' : 'running',
        }
      }
      if (method === 'runtime.tasks.handoff.retry') {
        emit(attempt(1))
        return {
          ...task,
          accepted: true,
          handoffSegmentId: failed.segmentId,
          clientUserMessageId: 'user-1',
          ...(change === 'same-name' || change === 'model'
            ? { status: 'running' }
            : { status: 'queued', queuePosition: 2 }),
        }
      }
      if (method === 'runtime.tasks.cancel') return { ...task, accepted: true }
      if (method !== 'runtime.tasks.handoff.segments') throw new Error(method)
      blocked.resolve()
      await release.promise
      return { success: true, taskId: task.taskId, segments: [attempt(1)] }
    })
    const runtimeWorkApi = createRuntimeWorkApiFromIpc(request, async () => task.deviceId)
    const store = new RuntimeTaskLifecycleStore('handoff')
    const services = {
      chatStream,
      executorClient: { runtime: runtimeWorkApi },
      runtimeWorkApi,
    } as unknown as WorkbenchServices
    renderRuntimeTaskLifecycle({ store, services })
    if (retry) emit(failed)
    else if (change !== 'unlisted')
      store.syncRuntimeTask(source, {
        ...source,
        title: 'Example',
        workspacePath: '',
        snapshotRevision: '10',
        threadId: 'previous',
        running: false,
        completedAt: 1,
        executionState: {
          revision: '9',
          phase: 'idle',
          turnId: null,
          latestTurnId: 'previous-turn',
          outcome: 'succeeded',
        },
      })
    const initial: UnifiedModel = {
      name: 'initial',
      type: 'runtime',
      runtime: { family: task.runtime },
    }
    const chosen = { ...initial, name: 'chosen' }
    const catalog = [initial, chosen]
    const prior = { ...initial, name: 'previous', runtime: { family: source.runtime } }
    if (previousChoice) catalog.push(prior)
    if (change === 'same-name') {
      catalog.push(
        { ...initial, name: 'restored', runtime: { family: 'codex' } },
        { ...initial, name: 'restored' }
      )
    }
    const api = { listModels: async () => ({ data: catalog }) }
    const { result, unmount } = renderHook(() => {
      const modelStore = useWorkbenchModels({ api, locked: false })
      const models = useRuntimeTaskModelSelection({
        userId: 1,
        devices: [],
        modelStore,
        resolveTask: target => store.getTask(target)?.task ?? null,
      })
      const activeSegmentId = store.getTask(source)?.task?.activeSegmentId
      const current = activeSegmentId ? task : source
      const controls = runtimeTaskModelControlOverrides(
        models,
        current,
        models.resolveRuntimeTaskModelSelection(current)
      )
      const handoff = useDesktopPaneHandoff({
        currentRuntimeTask: current,
        lifecycleStore: store,
        supervisorTaskKey: 'device:task',
        runtimeWorkApi: services.runtimeWorkApi,
        activeSegmentId,
        pendingRuntime: activeSegmentId ? undefined : task.runtime,
        pendingToolLabel: 'Codex',
        pendingProviderInstanceId: null,
        pendingModel: initial,
        selectedModelOptions: { permissionMode: 'workspace-write' },
        resolveTaskSelection: models.resolveRuntimeTaskModelSelection,
        paneModels: { ...models, models: modelStore.models },
      })
      type Options = Parameters<typeof useWorkbenchRuntimeMessaging>[0]
      const { sendRuntimePaneMessage } = useWorkbenchRuntimeMessaging({
        state: { ...initialWorkbenchState, currentRuntimeTask: current },
        dispatch: vi.fn(),
        executorClient: services.executorClient!,
        services,
        runtimeTasks: {} as Options['runtimeTasks'],
        lifecycleStore: store,
        projectExecutionMode: 'default',
        projectWorktreeBranch: null,
        isOptionsLocked: false,
        attachmentSelection: { attachments: [], resetAttachments: vi.fn() },
        modelSelection: modelStore,
        resolveRuntimeTaskModelSelection: models.resolveRuntimeTaskModelSelection,
        skillSelection: { selectedSkills: [] },
        refreshWorkLists: async () => {},
      })
      return { controls, handoff, sendRuntimePaneMessage, models: modelStore.models }
    })
    const clearDraft = vi.fn()
    const detach = getRuntimeConversationQueueController(task).attach({
      lifecycleStore: store,
      sendRuntimePaneMessage: result.current.sendRuntimePaneMessage,
    })
    const unregister = registerRuntimeConversationStream(
      chatStream,
      { onMessageAction: applyRuntimeConversationAction },
      true
    )
    const startRetry = () =>
      receive({
        event: 'response.created',
        payload: {
          ...task,
          subtaskId: 'turn-1',
          clientUserMessageId: 'user-1',
          runtimeGeneratedUserMessage: {
            id: 'user-1',
            message: 'Review',
            createdAt: 1000,
            source: { source: 'handoff_retry' },
          },
          data: { response: { status: 'in_progress' } },
        },
      })
    const send = () =>
      sendRuntimeQueuedMessage(
        source,
        { id: 'user', content: 'Review', status: 'queued', createdAt: '2026-01-01T00:00:00Z' },
        { lifecycleStore: store, sendRuntimePaneMessage: result.current.sendRuntimePaneMessage },
        { handoff: result.current.handoff.createHandoffSubmission(clearDraft) }
      ).then(outcome => outcome.accepted)
    let pending!: Promise<boolean>
    try {
      if (change === 'same-name' || previousChoice) {
        await waitFor(() => expect(result.current.models).toHaveLength(catalog.length))
      }
      if (previousChoice) {
        act(() => result.current.controls.setSelectedModel(prior))
        expect(result.current.controls.getSelectedModel?.()?.name).toBe(prior.name)
      }
      if (retry) {
        act(() => result.current.controls.setSelectedModel(initial))
        expect(result.current.controls.getSelectedModel?.()?.name).toBe(initial.name)
      }
      await act(async () => {
        pending = retry ? result.current.handoff.retryActiveHandoffSegment() : send()
        expect(await Promise.race([blocked.promise, pending])).toBeUndefined()
      })
      expect(result.current.handoff.handoffSegments.active?.firstTurnId).toBe('turn-1')
      if (!retry) {
        const committed = store.getTask(source)
        expect(committed?.task).toMatchObject({
          activeSegmentId: 'segment',
          runtime: 'codex',
          threadId: null,
          modelSelection: { modelName: 'initial' },
          runtimeHandle: { runtimePermissionProfile: ':workspace' },
        })
        expect(committed?.task?.executionState).toBeUndefined()
        expect(committed?.address).toMatchObject({ runtime: 'codex', threadId: null })
        expect(committed?.turn.phase).toBe('submitting')
        expect(committed?.derived.isRunning).toBe(true)
      }
      if (change === 'attempt') {
        act(() => emit({ ...attempt(1), executionState: 'failed' }))
        expect(result.current.handoff.retryingHandoffSegment).toBe(false)
      }
      act(() => {
        if (change === 'model') {
          result.current.controls.setSelectedModel(chosen)
          result.current.controls.setSelectedModel(initial)
          result.current.controls.setSelectedModel(chosen)
        }
        if (change === 'option' || previousChoice)
          result.current.controls.setSelectedModelOption('permissionMode', 'read-only')
        if (change === 'attempt') emit(attempt(2))
        if (change === 'started') startRetry()
        if (change === 'segment') {
          emit(
            { ...attempt(1), segmentSeq: 3, segmentId: 'next' },
            retry ? undefined : { modelName: chosen.name, modelType: chosen.type }
          )
        }
      })
      await act(async () => {
        release.resolve()
        expect(await pending).toBe(true)
      })
      if (!retry) expect(clearDraft).toHaveBeenCalledTimes(change === 'segment' ? 0 : 1)
      if (retry && (change === 'unchanged' || change === 'option')) {
        const queuedMessages = getRuntimeConversationQueuedMessages(task)
        expect(queuedMessages).toMatchObject([
          { id: 'user-1', status: 'queued', runtimeQueued: true, runtimeQueuePosition: 2 },
        ])
        expect(store.getTask(task)?.derived.isQueued).toBe(true)
        if (change === 'unchanged') {
          const operations = createWorkbenchRuntimeOperations({
            stateSource: { lifecycleStore: store, resources: {} },
            executorClient: services.executorClient,
            refreshWorkLists: async () => {},
          } as unknown as Parameters<typeof createWorkbenchRuntimeOperations>[0])
          const pane = {
            frame: {
              currentRuntimeTask: task,
              queuedMessageScopeKey: runtimeConversationKey(task),
              queuedMessageBusyBlocks: new Map(),
              queuedMessages,
              cancelRuntimeTask: operations.stableCancelRuntimeTask,
            },
          } as unknown as Parameters<typeof createPaneQueueGoalCommands>[0]
          Object.assign(pane, { commands: createPaneCoreCommands(pane) })
          await act(() => createPaneQueueGoalCommands(pane).cancelQueuedMessage('user-1'))
          expect(request).toHaveBeenCalledWith('runtime.tasks.cancel', task, task.deviceId)
        } else {
          act(startRetry)
        }
      }
      if (retry && (change === 'started' || change === 'option')) {
        await waitFor(() => expect(getRuntimeConversationQueuedMessages(task)).toEqual([]))
        expect(store.getTask(task)?.derived.isQueued).toBe(false)
        expect(getRuntimeConversationTurns(task)).toMatchObject([
          { id: 'turn-1', items: [{ type: 'user_message', message: { content: 'Review' } }] },
        ])
      } else if (retry) {
        expect(getRuntimeConversationQueuedMessages(task)).toEqual([])
      }
      if (!retry && change === 'unchanged') {
        expect(store.getTask(task)?.derived.isQueued).toBe(true)
        act(() => emitCommit())
        expect(store.getTask(task)?.derived.isQueued).toBe(true)
      }
      const { controls } = result.current
      expect(controls.getSelectedModel?.()?.name).toBe(expectedModel)
      if (previousChoice) {
        await act(async () => {
          expect(
            await result.current.sendRuntimePaneMessage({
              address: task,
              message: 'Continue',
              clientUserMessageId: 'follow-up',
            })
          ).toBe(true)
        })
        expect(nextPayload).toMatchObject({
          modelSelection: { modelName: 'initial', options: { permissionMode: 'read-only' } },
          executionRequest: { runtime_permission_profile: ':read-only', new_session: false },
        })
      }
      if (change === 'same-name') {
        expect(controls.getSelectedModel?.()?.runtime?.family).toBe('claude_code')
      }
      if (change === 'option' || change === 'unchanged') {
        expect(controls.getSelectedModelOptions?.().permissionMode).toBe(
          change === 'option' ? 'read-only' : 'workspace-write'
        )
      }
    } finally {
      release.resolve()
      detach()
      unregister()
      unmount()
      await pending
    }
  }
)

test('routes task events in registration order across scope and subscription changes', () => {
  let receive!: (event: LocalExecutorEvent) => void
  const stream = createRuntimeChatStream({
    subscribe: async handler => {
      receive = handler
      return () => {}
    },
    request: vi.fn(),
  })
  const seen: string[] = []
  let release = () => {}
  const first = stream.subscribe({
    onChatStart: () => {
      seen.push('first')
      release()
    },
  })
  const scope = { taskId: 'task', deviceId: 'local' }
  release = stream.subscribe({ scope, onChatStart: () => seen.push('task') })
  const other = stream.subscribe({
    scope: { ...scope, deviceId: 'remote' },
    onChatStart: () => seen.push('remote'),
  })
  const last = stream.subscribe({ onChatStart: () => seen.push('last') })
  const event = { event: 'response.created', payload: { ...scope, data: {} } }
  receive(event)
  receive(event)
  expect(seen).toEqual(['first', 'task', 'last', 'first', 'last'])
  first()
  other()
  last()
})

test.each(['', 'Review'])(
  'keeps attachments during a live handoff retry with text "%s"',
  message => {
    let receive!: (event: LocalExecutorEvent) => void
    const stream = createRuntimeChatStream({
      subscribe: async handler => {
        receive = handler
        return () => {}
      },
      request: vi.fn(),
    })
    const unregister = registerRuntimeConversationStream(
      stream,
      { onMessageAction: applyRuntimeConversationAction },
      true
    )
    const attachments = [
      {
        id: 'file',
        filename: 'example.txt',
        file_size: 5,
        file_extension: '.txt',
        mime_type: 'text/plain',
        created_at: 1000,
        status: 'ready',
      },
    ]
    try {
      receive({
        event: 'response.created',
        payload: {
          ...address,
          subtaskId: 'retry',
          runtime: 'claude_code',
          clientUserMessageId: 'user',
          runtimeGeneratedUserMessage: {
            id: 'user',
            message,
            attachments,
            createdAt: 1000,
            source: { source: 'handoff_retry' },
          },
          data: { response: { status: 'in_progress' } },
        },
      })
      const turns = getRuntimeConversationTurns(address)
      expect(turns).toHaveLength(1)
      expect(turns[0].items.filter(item => item.type === 'user_message')).toMatchObject([
        { message: { content: message, attachments } },
      ])
    } finally {
      unregister()
    }
  }
)

test('a replay after transcript completion preserves the pending stream settlement', () => {
  let receive!: (event: LocalExecutorEvent) => void
  const stream = createRuntimeChatStream({
    subscribe: async handler => {
      receive = handler
      return () => {}
    },
    request: vi.fn(),
  })
  const onAssistantSettled = vi.fn()
  const unregister = registerRuntimeConversationStream(
    stream,
    { onMessageAction: applyRuntimeConversationAction, onAssistantSettled },
    true
  )
  const identity = { ...address, subtaskId: 'turn', runtime: 'codex' }
  const start = {
    event: 'response.created',
    payload: {
      ...identity,
      clientUserMessageId: 'user',
      runtimeGeneratedUserMessage: {
        id: 'user',
        message: 'Summary',
        createdAt: 1000,
        source: { source: 'wework_control' },
      },
      data: { response: { status: 'in_progress' } },
    },
  }
  try {
    receive(start)
    const token = beginRuntimeConversationHydration(address)
    completeRuntimeConversationHydration(address, token, [
      {
        id: 'turn',
        status: 'done',
        items: [{ id: 'answer', type: 'assistant_text', content: 'Answer' }],
      },
    ])
    const completed = getRuntimeConversationTurns(address)
    expect(completed[0].status).toBe('done')
    receive(start)
    expect(getRuntimeConversationTurns(address)).toBe(completed)
    receive({
      event: 'response.completed',
      payload: { ...identity, data: { response: { turnId: 'turn', status: 'completed' } } },
    })
    expect(onAssistantSettled).toHaveBeenCalledExactlyOnceWith(address, 'turn', 'succeeded')
  } finally {
    unregister()
  }
})

test('unlinking an older Issue preserves the store selected by the executor', () => {
  let receive!: (event: LocalExecutorEvent) => void
  const stream = createRuntimeChatStream({
    subscribe: async handler => {
      receive = handler
      return () => {}
    },
    request: vi.fn(),
  })
  const unregister = registerRuntimeConversationStream(
    stream,
    { onMessageAction: applyRuntimeConversationAction },
    true
  )
  const local = { projectId: 'example', projectStore: 'local' }
  const cloud = { projectId: '42', projectStore: 'backend' }
  const unlink = (itemId: string, selectedProject?: typeof local) =>
    receive({
      event: 'project.task.unlinked',
      payload: { ...address, ...local, itemId, selectedProject },
    })
  try {
    receive({ event: 'project.task.linked', payload: { ...address, ...local, itemId: 'B' } })
    unlink('A', local)
    expect(projectSpaceForRuntimeTask(address)).toEqual(local)
    unlink('B')
    expect(projectSpaceForRuntimeTask(address)).toBeUndefined()
    receive({ event: 'project.task.linked', payload: { ...address, ...cloud, itemId: 'C' } })
    unlink('A', cloud)
    expect(projectSpaceForRuntimeTask(address)).toEqual(cloud)
  } finally {
    receive({ event: 'project.task.unlinked', payload: { ...address, ...cloud, itemId: 'C' } })
    unregister()
  }
})

test('a failed lookup after clearing can retry a newer writer selection despite clock skew', async () => {
  const task = { deviceId: 'device', taskId: 'retry-clear' }
  const cloud = { projectStore: 'backend', projectId: 'cloud' } as const
  const project = { id: 'cloud', project_store: 'backend', name: 'Project' }
  const read = vi
    .fn()
    .mockResolvedValueOnce({ project, issueId: 'A', linkedAt: '2001-01-01T00:00:00' })
    .mockRejectedValueOnce(new ApiError('read failed', 500))
    .mockResolvedValueOnce({ project, issueId: 'B', linkedAt: '2001-01-01T00:00:01' })
  const input = {
    active: true,
    paneKey: 'retry',
    currentRuntimeTask: task,
    t: (key: string) => key,
    services: {
      workspaceRuntimePort: {
        findCloudContextForTask: read,
        findIssueForTask: vi
          .fn()
          .mockResolvedValueOnce({ id: 'A', cloud_project_id: 'cloud' })
          .mockResolvedValueOnce({ id: 'B', cloud_project_id: 'cloud' }),
      },
    },
  } as unknown as CloudProjectContextObservation
  const open = () =>
    createWorkbenchCloudProjectContextSource(
      input,
      workbenchCloudProjectPendingBindings(undefined, input.services)
    )
  setProjectSelectionOwner('test-retry')
  let source = open()
  let close = source.subscribe(input, vi.fn())
  try {
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('A'))
    publishProjectSpaceTaskBindingChanged({ type: 'unbound', task, project: cloud, itemId: 'A' })
    close()
    await Promise.resolve()
    clearSessionProjectSelections()
    source = open()
    close = source.subscribe(input, vi.fn())
    await waitFor(() => expect(source.getSnapshot().contextAvailabilityError).toBeTruthy())
    expect(source.prepareSubmission('retry').origin).toBeUndefined()
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Full', 'QuotaExceededError')
    })
    try {
      source.retryProjectSpaceContext()
      await waitFor(() => expect(source.prepareSubmission('new').origin?.loopItemId).toBe('B'))
      expect(write).toHaveBeenCalled()
    } finally {
      write.mockRestore()
    }
    expect(source.getSnapshot().contextAvailabilityError).toBeNull()
    expect(read).toHaveBeenCalledTimes(3)
  } finally {
    close()
    clearTaskProjectSelection(task)
    setProjectSelectionOwner(undefined)
  }
})

test('a committed unlink clears the composer without a fallback and lost receipts only verify the writer', async () => {
  setProjectSelectionOwner('example-owner')
  const task = { deviceId: 'device', taskId: 'unlink' }
  const cloud = { projectStore: 'backend', projectId: 'cloud' } as const
  const local = { projectStore: 'local', projectId: 'local' } as const
  let cloudItem = 'B'
  const unbindCloudContext = vi.fn().mockResolvedValue(null)
  const verifyCloudSelection = vi.fn()
  const readIssue = vi.fn(async () => ({ id: cloudItem, cloud_project_id: 'cloud' }))
  const readCloud = vi.fn(async () => ({
    project: context(cloud).project,
    issueId: cloudItem,
    linkedAt: '2099-01-01T00:00:00.000001',
  }))
  const context = (ref: typeof cloud | typeof local) => ({
    project: { id: ref.projectId, project_store: ref.projectStore, name: 'Project' },
    loop_item: { id: 'A', cloud_project_id: ref.projectId },
  })
  const readLocal = vi.fn(async () => ({ ...context(local), linked_at: '2026-01-01T00:00:00Z' }))
  const bindTask = vi.fn<() => Promise<void>>()
  const input = {
    active: true,
    paneKey: 'test',
    currentRuntimeTask: task,
    t: (key: string) => key,
    services: {
      workspaceRuntimePort: {
        findCloudContextForTask: readCloud,
        findIssueForTask: readIssue,
        unbindCloudContext,
        verifyCloudSelection,
      },
      projectSpaceApis: {
        local: {
          findCloudContextForTask: readLocal,
          bindTask,
          listLoopItems: async () => ({ items: [context(local).loop_item] }),
        },
      },
    },
  } as unknown as CloudProjectContextObservation
  rememberProjectSpaceTaskBinding(task, cloud)
  const createSource = () =>
    createWorkbenchCloudProjectContextSource(
      input,
      workbenchCloudProjectPendingBindings(undefined, input.services)
    )
  let source = createSource()
  let release = source.subscribe(input, vi.fn())
  const changes = vi.fn()
  const unsubscribe = subscribeProjectSpaceTaskBindingChanged(changes)
  try {
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('B'))
    const change = {
      task,
      project: cloud,
      type: 'unbound',
      itemId: 'B',
      selectedProject: cloud,
    } as const
    expect(source.prepareSubmission('before').origin?.loopItemId).toBe('B')
    cloudItem = 'C'
    publishProjectSpaceTaskBindingChanged(change)
    expect(source.prepareSubmission('during').origin).toBeUndefined()
    expect(source.getSnapshot().boundCloudProject?.id).toBe('cloud')
    source.removeCloudProjectContext()
    expect(unbindCloudContext).not.toHaveBeenCalled()
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('C'))
    reconcileProjectSpaceTaskBindings(local, [task])
    expect(source.prepareSubmission('after').origin?.loopItemId).toBe('C')
    readCloud.mockClear()
    source.removeCloudProjectContext()
    await waitFor(() => expect(source.getSnapshot().boundCloudItem).toBeNull())
    reconcileProjectSpaceTaskBindings(local, [task])
    reconcileProjectSpaceTaskBindings(cloud, [task])
    expect(source.prepareSubmission('after unlink').origin).toBeUndefined()
    expect(source.prepareSubmission('after unlink').additionalContext).toBeUndefined()
    expect(source.getSnapshot().boundCloudProject).toBeNull()
    expect(projectSpaceForRuntimeTask(task)).toBeUndefined()
    expect(changes).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'unbound', itemId: 'C', selectedProject: undefined })
    )
    expect(source.getSnapshot().contextAvailabilityError).toBeNull()
    expect(unbindCloudContext).toHaveBeenCalledOnce()
    expect(readLocal).not.toHaveBeenCalled()
    expect(readCloud).not.toHaveBeenCalled()
    // A second unlink can arrive while the first lookup is fetching the
    // current Issue. Its late result must never be used by the next send.
    cloudItem = 'B'
    publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: cloud, itemId: 'B' })
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('B'))
    cloudItem = 'C'
    const late = Promise.withResolvers<Awaited<ReturnType<typeof readCloud>>>()
    readCloud.mockReturnValueOnce(late.promise)
    publishProjectSpaceTaskBindingChanged(change)
    publishProjectSpaceTaskBindingChanged({ type: 'unbound', task, project: cloud, itemId: 'C' })
    late.resolve({
      project: context(cloud).project,
      issueId: cloudItem,
      linkedAt: '2099-01-01T00:00:00.000001',
    })
    await act(async () => {
      await late.promise
    })
    expect(source.getSnapshot().boundCloudProject).toBeNull()
    expect(source.prepareSubmission('after two removals').origin).toBeUndefined()
    cloudItem = 'D'
    publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: cloud, itemId: 'D' })
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('D'))
    readCloud.mockClear()
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ current: { cloud_project_id: 'cloud' } })
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockResolvedValueOnce({ current: null })
    const deadline = new AbortController()
    deadline.abort(new DOMException('expired', 'TimeoutError'))
    const remove = vi.fn().mockRejectedValue(deadline.signal.reason)
    const api = createDeliveryApi({ get, delete: remove } as unknown as HttpClient)
    unbindCloudContext.mockImplementation(api.unbindCloudContext)
    verifyCloudSelection.mockImplementation(api.verifyCloudSelection)
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    source.removeCloudProjectContext()
    await waitFor(() =>
      expect(source.getSnapshot().contextAvailabilityError).toBe(
        'workbench.cloud_project_context_load_failed'
      )
    )
    expect(source.getSnapshot().todoBindingError).toBeNull()
    expect(source.prepareSubmission('after timeout').origin).toBeUndefined()
    expect(readCloud).not.toHaveBeenCalled()
    readIssue.mockRejectedValueOnce(new Error('offline'))
    source.retryProjectSpaceContext()
    await waitFor(() => expect(source.getSnapshot().contextAvailabilityError).toBeTruthy())
    expect(readCloud).toHaveBeenCalledOnce()
    readCloud.mockClear()
    source.retryProjectSpaceContext()
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('D'))
    expect(readCloud).toHaveBeenCalledOnce()
    expect(get).toHaveBeenCalledTimes(2)
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    source.removeCloudProjectContext()
    await waitFor(() => expect(source.getSnapshot().contextAvailabilityError).toBeTruthy())
    release()
    setProjectSelectionOwner('offline', 'example-owner')
    setProjectSelectionOwner('another-owner')
    expect(needsCloudUnlinkVerification(task)).toBe(false)
    for (let attempt = 0; attempt < 2; attempt++) {
      setProjectSelectionOwner('example-owner')
      source = createSource()
      release = source.subscribe(input, vi.fn())
      expect(source.getSnapshot().contextAvailabilityError).toBeTruthy()
      expect(source.prepareSubmission('unverified').origin).toBeUndefined()
      source.retryProjectSpaceContext()
      if (!attempt) {
        await waitFor(() => expect(source.getSnapshot().contextAvailabilityError).toBeTruthy())
        release()
        setProjectSelectionOwner('offline', 'example-owner')
      }
    }
    // Reactivating the pane starts a normal lookup while the retry is still in flight.
    for (const active of [false, true, false, true]) {
      release()
      release = source.subscribe({ ...input, active }, vi.fn())
    }
    await waitFor(() =>
      expect(changes).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'unbound', itemId: 'D' })
      )
    )
    expect(source.getSnapshot().boundCloudProject).toBeNull()
    expect(source.getSnapshot().contextAvailabilityError).toBeNull()
    expect(source.prepareSubmission('after verification').origin).toBeUndefined()
    expect(readLocal).not.toHaveBeenCalled()
    expect(projectSpaceForRuntimeTask(task)).toBeUndefined()
    expect(remove).toHaveBeenCalledTimes(2)
    expect(get).toHaveBeenCalledTimes(5)
    expect(verifyCloudSelection).toHaveBeenCalledTimes(3)
    expect(needsCloudUnlinkVerification(task)).toBe(false)

    // The offline local writer cannot deselect D on the server.
    publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: cloud, itemId: 'D' })
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('D'))
    setProjectSelectionOwner('offline', 'example-owner')
    publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: local, itemId: 'A' })
    await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('A'))
    publishProjectSpaceTaskBindingChanged({ type: 'unbound', task, project: local, itemId: 'A' })
    const offlineClear = isSelectionCleared(task)
    expect(offlineClear).toBe(true)
    setProjectSelectionOwner('another-owner')
    expect(isSelectionCleared(task)).toBe(false)
    setProjectSelectionOwner('example-owner')
    expect(isSelectionCleared(task)).toBe(offlineClear)
    // Unlinking an unrelated cloud Issue can report D, which predates the clear.
    await act(async () => publishProjectSpaceTaskBindingChanged(change))
    expect(source.prepareSubmission('older cloud receipt').origin).toBeUndefined()
    expect(isSelectionCleared(task)).toBe(offlineClear)
    readCloud.mockClear()
    readLocal.mockClear()
    readIssue.mockClear()
    for (const restart of [false, true]) {
      release()
      await Promise.resolve()
      if (restart) clearSessionProjectSelections()
      reconcileProjectSpaceTaskBindings(cloud, [task])
      source = createSource()
      await act(async () => {
        release = source.subscribe(input, vi.fn())
        expect(source.prepareSubmission('reopened').additionalContext).toBeUndefined()
      })
      expect(readIssue).not.toHaveBeenCalled()
      expect(source.prepareSubmission('still cleared').origin).toBeUndefined()
      expect(projectSpaceForRuntimeTask(task)).toBeUndefined()
    }
    expect(readLocal).toHaveBeenCalledTimes(2)
    expect(readCloud).toHaveBeenCalledTimes(2)
    // An explicit cloud selection made while the renderer was closed wins
    // even when the stale local lookup finishes first.
    release()
    await Promise.resolve()
    clearSessionProjectSelections()
    cloudItem = 'E'
    readCloud.mockResolvedValueOnce({
      project: context(cloud).project,
      issueId: cloudItem,
      linkedAt: '2099-01-01T00:00:00.000002',
    })
    source = createSource()
    release = source.subscribe(input, vi.fn())
    await waitFor(() => expect(source.prepareSubmission('newer').origin?.loopItemId).toBe('E'))
    expect(projectSpaceForRuntimeTask(task)).toEqual(cloud)
    publishProjectSpaceTaskBindingChanged({ type: 'unbound', task, project: cloud, itemId: 'E' })
    // The write can finish after the pane has gone away.
    const reselect = async () => {
      const receipt = Promise.withResolvers<void>()
      bindTask.mockReturnValueOnce(receipt.promise)
      source.handleSelectCloudProject(context(local).project as CloudProject)
      await waitFor(() => expect(source.getSnapshot().taskBoardAssociation?.loading).toBe(false))
      source.associateRuntimeTaskWithExistingItem(
        source.getSnapshot().taskBoardAssociation!.items[0]
      )
      expect(source.getSnapshot().taskBoardAssociation?.pending).toBe(true)
      release()
      await Promise.resolve()
      return receipt
    }
    const stale = await reselect()
    clearSessionProjectSelections()
    stale.resolve()
    await stale.promise
    expect(projectSpaceForRuntimeTask(task)).toBeUndefined()
    source = createSource()
    release = source.subscribe(input, vi.fn())
    const current = await reselect()
    // Reopen before the bind finishes. The old empty lookup must not clear
    // the binding receipt while its follow-up read is still pending.
    const oldLookup = Promise.withResolvers<Awaited<ReturnType<typeof readLocal>>>()
    const refresh = Promise.withResolvers<Awaited<ReturnType<typeof readLocal>>>()
    readLocal.mockReturnValueOnce(oldLookup.promise).mockReturnValueOnce(refresh.promise)
    source = createSource()
    release = source.subscribe(input, vi.fn())
    current.resolve()
    await current.promise
    expect(projectSpaceForRuntimeTask(task)).toEqual(local)
    expect(source.prepareSubmission('reselected').origin?.loopItemId).toBe('A')
    await act(async () =>
      oldLookup.resolve({ ...context(local), linked_at: '2026-01-01T00:00:00Z' })
    )
    expect(source.prepareSubmission('after stale read').origin?.loopItemId).toBe('A')
    await act(async () => refresh.resolve({ ...context(local), linked_at: '2026-01-01T00:00:01Z' }))
    cloudItem = 'D'
    publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: cloud, itemId: 'D' })
    await waitFor(() => expect(source.prepareSubmission('explicit').origin?.loopItemId).toBe('D'))
    // A bind from an Issue detail while the pane is closed supersedes D.
    // The newer E still predates the subsequent local selection and its clear.
    release()
    await Promise.resolve()
    cloudItem = 'E'
    publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: cloud, itemId: 'E' })
    publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: local, itemId: 'A' })
    publishProjectSpaceTaskBindingChanged({ type: 'unbound', task, project: local, itemId: 'A' })
    readCloud.mockResolvedValueOnce({
      project: context(cloud).project,
      issueId: 'E',
      linkedAt: '2099-01-01T00:00:00.000003',
    })
    readCloud.mockClear()
    source = createSource()
    await act(async () => {
      release = source.subscribe(input, vi.fn())
    })
    expect(source.prepareSubmission('cleared after E').origin).toBeUndefined()
    expect(readCloud).not.toHaveBeenCalled()

    // A local selection made offline must survive even if the old cloud
    // context is still available when the same account reconnects.
    for (const cycle of [1, 2]) {
      publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: cloud, itemId: 'E' })
      await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('E'))
      if (cycle === 1) {
        remove.mockRejectedValueOnce(new TypeError('lost receipt'))
        await expect(unlinkProjectTaskContext(api, task, cloud, 'E')).rejects.toThrow(
          'Missing cloud unlink receipt'
        )
      }
      setProjectSelectionOwner('offline', 'example-owner')
      publishProjectSpaceTaskBindingChanged({ type: 'unbound', task, project: local, itemId: 'A' })
      if (cycle === 2) setProjectSelectionOwner('example-owner')
      readLocal.mockResolvedValue({ ...context(local), linked_at: `2026-01-01T00:00:0${cycle}Z` })
      publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: local, itemId: 'A' })
      await waitFor(() => expect(source.getSnapshot().boundCloudItem?.id).toBe('A'))
      release()
      await Promise.resolve()
      setProjectSelectionOwner('example-owner')
      clearSessionProjectSelections()
      reconcileProjectSpaceTaskBindings(cloud, [task])
      readLocal.mockClear()
      readLocal.mockRejectedValueOnce(new Error('Local writer unavailable'))
      source = createSource()
      await act(async () => {
        release = source.subscribe(input, vi.fn())
      })
      expect(source.getSnapshot().contextAvailabilityError).toBeTruthy()
      expect(readLocal).toHaveBeenCalledOnce()
      if (cycle === 1) {
        expect(needsCloudUnlinkVerification(task)).toBe(true)
        get.mockResolvedValueOnce({ current: null })
      }
      await act(async () => source.retryProjectSpaceContext())
      expect(needsCloudUnlinkVerification(task)).toBe(false)
      expect(source.prepareSubmission('reconnected').origin?.loopItemId).toBe('A')
      await act(async () => publishProjectSpaceTaskBindingChanged(change))
      expect(source.prepareSubmission('retained cloud link').origin?.loopItemId).toBe('A')
      readCloud.mockClear()
      for (const active of [false, true, false, true]) {
        release()
        await act(async () => {
          release = source.subscribe({ ...input, active }, vi.fn())
        })
      }
      expect(readCloud).not.toHaveBeenCalled()
      expect(source.prepareSubmission('reactivated').origin?.loopItemId).toBe('A')
    }
  } finally {
    vi.restoreAllMocks()
    unsubscribe()
    release()
    clearTaskProjectSelection(task)
    setProjectSelectionOwner('offline')
    clearTaskProjectSelection(task)
    setProjectSelectionOwner(undefined)
  }
})

test('keeps already observed turns before the live overlay of an older page', () => {
  const active = { id: 'native-turn', status: 'streaming' as const, items: [] }
  const merged = mergeRuntimeConversationTurns(
    [...previous, active],
    [{ id: 'older', position: 1, status: 'done', items: [] }, previous[0], active]
  )
  expect(merged.map(turn => turn.id)).toEqual([
    'older',
    'previous',
    'goal-continuation',
    'native-turn',
  ])
})

test('publishes a resumed native turn through transport, shared cache and pane during history paging', async () => {
  let receive!: (event: LocalExecutorEvent) => void
  const stream = createRuntimeChatStream({
    subscribe: async handler => {
      receive = handler
      return () => {}
    },
    request: vi.fn(),
  })
  const unregister = registerRuntimeConversationStream(
    stream,
    { onMessageAction: applyRuntimeConversationAction },
    true
  )
  replaceRuntimeConversationSnapshot(address, previous)
  const { result, unmount } = renderHook(() => useRuntimeConversationSnapshot(address))
  const task = {
    taskId: address.taskId,
    executionState: {
      revision: '1',
      phase: 'running',
      turnId: 'native-turn',
      latestTurnId: 'native-turn',
      outcome: null,
      startedAt: 1793773122000,
    },
  } as RuntimeTaskSummary
  const emit = (event: string, data: Record<string, unknown>, subtaskId = 'native-turn') =>
    receive({ event, payload: { ...address, subtaskId, data } })
  try {
    await act(async () => {
      applyRuntimeConversationAction(address, {
        type: 'user_added',
        message: { id: 'user', role: 'user', content: 'Continue', status: 'done', createdAt: '' },
      })
      emit('runtime.turn.updated', { status: 'started', turnId: 'native-turn', task })
      receive({
        event: 'response.created',
        payload: {
          ...address,
          subtaskId: 'native-turn',
          clientUserMessageId: 'user',
          data: { task },
        },
      })
      const token = beginRuntimeConversationHydration(address)
      emit('response.block.created', {
        block: { id: 'build-tool', type: 'tool', tool_name: 'bash', status: 'streaming' },
      })
      emit('response.output_text.delta', {
        item_id: 'progress',
        delta: 'Build submitted',
        offset: 0,
      })
      // An older page can include the executor's live transcript overlay. It does
      // not contain the more recent Goal continuation already loaded by the pane.
      completeRuntimeConversationHydration(address, token, [
        { id: 'older', position: 1, status: 'done', items: [] },
        previous[0],
        getRuntimeConversationTurns(address).find(turn => turn.id === 'native-turn')!,
      ])
    })
    await waitFor(() => expect(result.current.messages.at(-1)?.content).toBe('Build submitted'))
    expect(result.current.turns.map(turn => turn.id)).toEqual([
      'older',
      'previous',
      'goal-continuation',
      'native-turn',
    ])
    expect(result.current.messages.find(message => message.role === 'user')?.content).toBe(
      'Continue'
    )
    expect(result.current.messages.at(-1)?.blocks).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'build-tool', status: 'streaming' })])
    )
    await act(async () => {
      emit('response.output_text.done', {
        item_id: 'progress',
        text: 'Build submitted successfully',
      })
    })
    await waitFor(() =>
      expect(result.current.messages.at(-1)?.content).toBe('Build submitted successfully')
    )
  } finally {
    unmount()
    unregister()
  }
})

test('keeps one assistant message when a persisted shell result arrives before its live events', async () => {
  let receive!: (event: LocalExecutorEvent) => void
  const stream = createRuntimeChatStream({
    subscribe: async handler => {
      receive = handler
      return () => {}
    },
    request: vi.fn(),
  })
  const unregister = registerRuntimeConversationStream(
    stream,
    { onMessageAction: applyRuntimeConversationAction },
    true
  )
  const subtaskId = 'shell-turn'
  const itemId = 'msg_shell-turn'
  const first = '提示：'
  const last = 'A response sent once'
  const text = first + last
  const emit = (event: string, data: Record<string, unknown>) =>
    receive({ event, payload: { ...address, subtaskId, runtime: 'acp', data } })
  try {
    emit('response.created', { shell_type: 'Acp' })
    // Executor persists the result before publishing the terminal event. An independent RPC
    // can finish hydration before the renderer drains its buffered output text.
    const token = beginRuntimeConversationHydration(address)
    completeRuntimeConversationHydration(address, token, [
      {
        id: subtaskId,
        status: 'done',
        items: [{ id: itemId, type: 'assistant_text', content: text }],
      },
    ])
    emit('response.output_text.delta', { item_id: itemId, delta: first, offset: 0 })
    emit('response.output_text.delta', { item_id: itemId, delta: last, offset: first.length })
    emit('response.completed', {
      response: {
        output: [{ id: itemId, role: 'assistant', content: [{ type: 'output_text', text }] }],
      },
    })
    const result = getRuntimeConversationTurns(address).find(turn => turn.id === subtaskId)!
    expect(result.items.filter(item => item.type === 'assistant_text')).toEqual([
      expect.objectContaining({ id: itemId, content: text }),
    ])
  } finally {
    unregister()
  }
})
