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

export const phone = { taskId: 'shared', deviceId: 'mobile-local:phone' }
export const remote = { taskId: 'shared', deviceId: 'remote' }
export const waitingForInput = {
  silent_exit: true,
  silent_exit_reason: 'waiting_for_user_input',
}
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
    executionState: { phase: 'idle', latestTurnId: 'native' },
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
    collaborationTask: vi.fn().mockResolvedValue(result),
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
    ask(requestId: number, expiresAtUnixMs?: number) {
      emit(remote, 'response.block.created', {
        block: {
          ...question.block,
          id: `request-user-input-${requestId}`,
          render_payload: { ...question.block.render_payload, requestId, expiresAtUnixMs },
        },
      })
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
    readList(hidden: boolean) {
      const { deviceId, taskId } = remote
      const version = lifecycle.workVersion(deviceId)
      return (running?: boolean, fields = {}) => {
        const tasks = running === undefined ? [] : [{ taskId, running, ...fields }]
        const next = adaptRuntimeWorkListResponse(
          { workspaces: [{ workspacePath: '/work', tasks }] },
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
