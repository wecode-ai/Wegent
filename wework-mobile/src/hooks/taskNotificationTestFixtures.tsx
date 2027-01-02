import React from 'react'
import { createPendingSignals } from '@/domain/pendingSignals'
import { adaptRuntimeWorkListResponse } from '@/domain/runtimeWorkAdapter'
import { useTaskNotifications } from './useTaskNotifications'
import type { MobileRuntimeState } from './mobileRuntimeTypes'
import type { RuntimeTaskAddress } from '@/types/runtime'

import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { vi } from 'vitest'
import { RuntimeTaskLifecycleProjection } from '@/domain/runtimeTaskLifecycle'
import { useRuntimeLifecycleEvents } from './useRuntimeLifecycleEvents'
import type { RuntimeStream } from '@/services/runtimeStream'

const native = vi.hoisted(() => ({
  app: { currentState: 'background', addEventListener: vi.fn() },
  platform: { OS: 'ios', Version: 34 },
  permission: vi.fn(),
  request: vi.fn(),
  channel: vi.fn(),
  schedule: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  last: vi.fn(),
  clear: vi.fn(),
  listen: vi.fn(),
  settings: vi.fn(),
}))

vi.mock('react-native', () => ({
  AppState: native.app,
  Platform: native.platform,
  Linking: { openSettings: native.settings },
}))
vi.mock('expo-secure-store', () => ({
  getItemAsync: native.read,
  setItemAsync: native.write,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
}))
vi.mock('expo-notifications', () => ({
  AndroidImportance: { HIGH: 4, NONE: 0 },
  IosAuthorizationStatus: { PROVISIONAL: 3 },
  DEFAULT_ACTION_IDENTIFIER: 'open',
  getPermissionsAsync: native.permission,
  requestPermissionsAsync: native.request,
  setNotificationChannelAsync: native.channel,
  scheduleNotificationAsync: native.schedule,
  getLastNotificationResponse: native.last,
  clearLastNotificationResponse: native.clear,
  addNotificationResponseReceivedListener: native.listen,
}))

export { native }

export function resetNotifications() {
  native.app.addEventListener.mockReturnValue({ remove: vi.fn() })
  native.platform.OS = 'ios'
  native.app.currentState = 'background'
  native.permission.mockResolvedValue({ granted: true })
  native.read.mockResolvedValue('true')
  native.listen.mockReturnValue({ remove: vi.fn() })
}

export function mockAppState() {
  const listeners = new Set<(state: string) => void>()
  native.app.addEventListener.mockImplementation((_event, listener) => {
    listeners.add(listener)
    return { remove: () => listeners.delete(listener) }
  })
  return (state: string) => {
    native.app.currentState = state
    listeners.forEach(listener => listener(state))
  }
}

export const phone = { taskId: 'shared', deviceId: 'mobile-local:phone' }
export const remote = { taskId: 'shared', deviceId: 'remote' }
export const waitingForInput = {
  silent_exit: true,
  silent_exit_reason: 'waiting_for_user_input',
}
const finished = { taskId: remote.taskId, interactionStatus: null }
export const questionCases: [string, string[], Record<string, unknown>?][] = [
  ['patch', []],
  ['answer', []],
  ['cancel', []],
  ['pending', ['任务需要你回复']],
  ['nested', ['任务需要你回复'], { response: waitingForInput }],
  ['completed', ['任务已完成'], { task: finished }],
  [
    'waiting',
    ['任务需要你回复'],
    { task: { ...finished, interactionStatus: 'awaitingUserReply' } },
  ],
  ['reason', ['任务需要你回复'], { silent_exit_reason: waitingForInput.silent_exit_reason }],
  ['follow-up', [], { task: finished }],
  ['queued', [], { task: { ...finished, status: 'queued' } }],
  ['archived', [], { task: { ...finished, status: 'archived' } }],
  ['missing', []],
  ['idle', []],
  ['running', []],
  ['running-visible', []],
  ['running-failed', []],
  ['running-failed-visible', []],
]
export const question = {
  block: {
    id: 'input',
    type: 'tool',
    tool_name: 'request_user_input',
    status: 'pending',
    render_payload: {
      kind: 'request_user_input',
      interactionScope: 'turn',
      requestId: 0,
      questions: [{ id: 'color', question: 'Private content' }],
    },
  },
}
export const reused = {
  block: {
    ...question.block,
    render_payload: { ...question.block.render_payload, interactionScope: undefined },
  },
}
export function pendingReview() {
  const { taskId } = remote
  const task = {
    taskId,
    threadId: 'thread',
    executionState: { phase: 'idle', latestTurnId: 'turn', outcome: 'succeeded' },
    snapshotRevision: '11',
    goalStatus: 'active',
    supervisorCompletionPending: true,
  }
  const final = {
    ...task,
    snapshotRevision: '13',
    goalStatus: 'complete',
    supervisorCompletionPending: false,
  }
  return { task, final }
}
export const result = {
  taskId: remote.taskId,
  runtime: 'codex',
  title: 'task',
  workspacePath: '/work',
}
export const response = (data: object, identifier: string) => ({
  actionIdentifier: 'open',
  notification: { request: { identifier, content: { data } } },
})

export async function mountNotifications(remoteEnabled = true) {
  let renderer: ReactTestRenderer
  let receive!: Parameters<RuntimeStream['subscribeLifecycle']>[0]
  const stream = {
    subscribeLifecycle: (callback: typeof receive) => {
      receive = callback
      return () => {}
    },
  } as unknown as RuntimeStream
  const work: Record<string, ReturnType<typeof adaptRuntimeWorkListResponse>> = {}
  const lifecycle = new RuntimeTaskLifecycleProjection(id => work[id])
  const pendingSignals = createPendingSignals(lifecycle)
  const get = vi.fn().mockResolvedValue({ tasks: { system: remoteEnabled } })
  const put = vi.fn().mockImplementation((_path, input) => {
    const saved = { tasks: { system: input.enabled } }
    get.mockResolvedValue(saved)
    return Promise.resolve(saved)
  })
  const api = {
    notificationTask: vi.fn().mockResolvedValue(result),
    collaborationTransport: () => ({ get, put }),
  }
  const hasQueued = vi.fn(() => false)
  const open = vi.fn()
  const revocations = new Set<(ids: ReadonlySet<string>) => void>()
  const runtime = {
    devices: [phone, remote].map(({ deviceId }) => ({
      device_id: deviceId,
      status: 'online',
      name: deviceId,
    })),
    api,
    pendingSignals,
    loading: false,
    cloudConnected: true,
    subscribeRevocations: (listener: (ids: ReadonlySet<string>) => void) => {
      revocations.add(listener)
      return () => revocations.delete(listener)
    },
  } as unknown as MobileRuntimeState
  let state!: ReturnType<typeof useTaskNotifications>
  function Harness({ account }: { account?: string }) {
    useRuntimeLifecycleEvents({
      stream,
      lifecycle,
      pendingSignals,
      hasQueued,
      currentAddressRef: { current: null },
      workByDeviceRef: { current: work },
      setCurrentAddress: vi.fn(),
      commitDeviceWork: vi.fn(),
      publishTaskLifecycle: vi.fn(),
      reloadTranscript: vi.fn(),
    })
    state = useTaskNotifications({
      runtime,
      open,
      phoneIdentity: 'phone',
      backendIdentity: account,
      restoring: false,
    })
    return null
  }
  await act(async () => {
    renderer = create(<Harness account="first" />)
  })
  function emit(
    address: RuntimeTaskAddress,
    name: string,
    data = {},
    subtaskId = 'turn',
    eventSeq?: number
  ) {
    receive(address, { name, payload: { ...address, subtaskId, data, eventSeq } })
  }
  return {
    renderer: renderer!,
    api,
    get,
    put,
    lifecycle,
    pendingSignals,
    work,
    revoke: (id: string) => revocations.forEach(listener => listener(new Set([id]))),
    hasQueued,
    open,
    state: () => state,
    switchTo: (account?: string) =>
      act(async () => {
        renderer!.update(<Harness account={account} />)
      }),
    emit,
    finish(taskId = remote.taskId) {
      const address = { ...remote, taskId }
      emit(address, 'response.created')
      emit(address, 'response.completed')
    },
    ask(requestId: number, expiresAtUnixMs?: number, address = remote) {
      emit(address, 'response.block.created', {
        block: {
          ...question.block,
          id: `request-user-input-${requestId}`,
          render_payload: { ...question.block.render_payload, requestId, expiresAtUnixMs },
        },
      })
    },
    async setPreference(source: 'phone' | 'remote' | 'desktop', enabled: boolean) {
      const target = source === 'phone' ? 'phone' : 'remote'
      if (source === 'desktop') {
        get.mockResolvedValue({ tasks: { system: enabled } })
        await act(async () => {
          await state.settings.remote!.refresh()
        })
      } else await act(async () => state.settings[target]!.save(enabled))
      return state.settings[target]!.enabled
    },
    update(
      requestId: number,
      interactionStatus: string,
      interactionScope = 'turn',
      subtaskId = 'turn'
    ) {
      emit(
        remote,
        'response.block.updated',
        {
          block_id: `request-user-input-${requestId}`,
          updates: {
            status: 'done',
            render_payload: {
              kind: 'request_user_input',
              requestId,
              interactionScope,
              interactionStatus,
            },
          },
        },
        subtaskId
      )
    },
    readList(hidden: boolean, complete = true) {
      const { deviceId, taskId } = remote
      const version = lifecycle.workVersion(deviceId)
      return (running?: boolean, fields = {}, duplicate = false) => {
        const tasks = running === undefined ? [] : [{ taskId, running, ...fields }]
        const workspaces = [{ workspacePath: '/work', tasks }]
        if (duplicate) workspaces.push({ workspacePath: '/other', tasks })
        const next = adaptRuntimeWorkListResponse(
          {
            coverage: { authorized_index_complete: complete },
            workspaces,
          },
          deviceId,
          undefined,
          version.onListed
        )
        lifecycle.recordWork(next, version)
        work[deviceId] = next
        if (hidden) lifecycle.syncHiddenWork(next, version)
        else lifecycle.syncWork(next, version)
      }
    },
    holdPreference() {
      const read = Promise.withResolvers<unknown>()
      get.mockReturnValueOnce(read.promise)
      return () => read.resolve({ tasks: { system: true } })
    },
  }
}

export async function renderLifecycle(onCommandExit?: () => void) {
  let renderer!: ReactTestRenderer
  let listener!: Parameters<RuntimeStream['subscribeLifecycle']>[0]
  const lifecycle = new RuntimeTaskLifecycleProjection()
  const reloadTranscript = vi.fn()
  const commitDeviceWork = vi.fn()
  const publishTaskLifecycle = vi.fn()
  const stream = {
    subscribeLifecycle: vi.fn(callback => {
      listener = callback
      return () => {}
    }),
  } as unknown as RuntimeStream
  function Harness() {
    useRuntimeLifecycleEvents({
      stream,
      lifecycle,
      currentAddressRef: { current: null },
      workByDeviceRef: { current: {} },
      setCurrentAddress: vi.fn(),
      commitDeviceWork,
      publishTaskLifecycle,
      onCommandExit,
      reloadTranscript,
    })
    return null
  }
  await act(() => {
    renderer = create(<Harness />)
  })
  return { renderer, listener, lifecycle, reloadTranscript, commitDeviceWork, publishTaskLifecycle }
}
