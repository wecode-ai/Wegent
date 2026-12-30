// @vitest-environment node

import { linkedChangeRequestTarget } from '@/api/changeRequests'
import type { DeviceCommandApi } from '@/api/environment'
import type { DeviceCommandResponse, DeviceInfo, RuntimeWorkListResponse } from '@/types/api'
import { describe, expect, it, vi } from 'vitest'
import { changeRequestObservations } from './changeRequestObservations'
import { updateRuntimeWorkTask } from './workbenchRuntimeHelpers'
import { ChangeRequestMonitor } from './changeRequestMonitor'
import { ChangeRequestUiObserver } from './changeRequestUiObserver'
import { connectionEventSubscriptions } from '@/lib/runtime-connection-events'
import {
  connectionObserverReply,
  createConnectionObserverFixture,
} from '@/test/connection-observer'
import { applySharedChangeRequestSnapshot } from '@/components/layout/workbenchPaneEnvironmentHelpers'
import { qualifyLocalRuntimeSource } from '@/lib/local-runtime-sidebar-identity'
import { createCloudTodoChangeRequestRepair } from '@/features/todo/cloudTodoChangeRequestRepair'
import type { CloudTodoWorkspaceObservation } from '@/features/todo/cloudTodoWorkspaceObservation'

const devices = [
  {
    device_id: 'local-device',
    runtime_features: { schemaVersion: 4, connectionEvents: { protocolVersion: 1 } },
  },
] as DeviceInfo[]

function pushRemoteReply(remoteUrl: string): DeviceCommandResponse {
  return { success: true, stdout: { remoteUrl }, stderr: '' }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

describe('ChangeRequestMonitor', () => {
  it('loads a task registered while another task is refreshing', async () => {
    const pending = deferred<DeviceCommandResponse>()
    let reply: DeviceCommandResponse | undefined
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementationOnce(async (_device, request) => {
        reply = connectionObserverReply(request)
        return pending.promise
      })
      .mockImplementation(async (_device, request) => connectionObserverReply(request))
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const first = {
      ...linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!,
      taskId: 'first',
    }
    const second = { ...first, taskId: 'second' }
    const stopFirst = monitor.register(first)
    let stopSecond = () => {}
    try {
      const refresh = monitor.refresh()
      await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledTimes(1))
      stopSecond = monitor.register(second)
      // Let the new target's scheduled refresh join the already running collection.
      await Promise.resolve()
      pending.resolve(reply!)
      await refresh
      await vi.waitFor(() => expect(monitor.getSnapshot(second)?.changeRequest?.number).toBe(1))
      expect(monitor.getSnapshot(first)?.changeRequest?.number).toBe(1)
    } finally {
      pending.resolve(reply!)
      stopFirst()
      stopSecond()
    }
  })

  it('starts only the upgraded route and never falls back to the old Git poll', async () => {
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) => connectionObserverReply(request))
    const monitor = new ChangeRequestMonitor({ executeCommand })
    const target = linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!
    monitor.syncConnectionObservations(null, [{ ...devices[0], device_id: 'other-device' }])
    const stop = monitor.register(target)
    try {
      await monitor.refresh()
      expect(executeCommand).not.toHaveBeenCalled()
      monitor.syncConnectionObservations(null, devices)
      await monitor.refresh()
      expect(executeCommand.mock.calls.map(([, request]) => request.command_key)).toEqual([
        'connection_observer_start',
      ])
      executeCommand.mockClear()
      monitor.syncConnectionObservations(null, [])
      await monitor.refresh({ shareInflight: false })
      expect(executeCommand).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })

  it.each([false, true])(
    'forces one shared UI collection for two tasks (native alias: %s)',
    async alias => {
      const executeCommand = vi
        .fn<DeviceCommandApi['executeCommand']>()
        .mockImplementation(async (_device, request) => connectionObserverReply(request))
      const monitor = new ChangeRequestMonitor({ executeCommand })
      monitor.syncConnectionObservations(null, devices)
      if (alias) {
        const identity = {
          deviceId: 'native-device',
          runtimeInstanceId: 'installation',
          provenance: 'local-ipc' as const,
        }
        monitor.syncConnectionObservations(null, [
          qualifyLocalRuntimeSource(
            {
              device_id: identity.deviceId,
              runtime_features: devices[0].runtime_features,
              device_type: 'local',
              runtime_instance_id: identity.runtimeInstanceId,
            } as DeviceInfo,
            identity
          ),
        ])
      }
      const target = linkedChangeRequestTarget(
        'local-device',
        'https://github.com/org/repo/pull/1'
      )!
      const own = { ...target, taskId: 'first-task' }
      const other = {
        ...target,
        taskId: 'second-task',
        deviceId: alias ? 'native-device' : target.deviceId,
      }
      const stops = [monitor.register(own), monitor.register(other)]
      try {
        await monitor.refresh()
        await monitor.refresh({ shareInflight: false })
        expect(executeCommand.mock.calls.map(([, request]) => request.command_key)).toEqual([
          'connection_observer_start',
          'connection_observer_refresh',
        ])
        expect(monitor.getSnapshot(own)?.target.taskId).toBe('first-task')
        expect(monitor.getSnapshot(other)?.target.taskId).toBe('second-task')
        expect(monitor.getSnapshot(other)?.resourceEvents).toBeUndefined()
      } finally {
        stops.forEach(stop => stop())
      }
    }
  )

  it.each(['delivered', 'needs_attention'])(
    'does not rearm %s when a manual refresh returns late',
    async status => {
      const response = deferred<DeviceCommandResponse>()
      const executeCommand = vi
        .fn<DeviceCommandApi['executeCommand']>()
        .mockImplementation(async (_device, request) =>
          request.command_key === 'connection_observation_refresh'
            ? response.promise
            : {
                success: true,
                stderr: '',
                stdout: { number: 1, url: 'https://github.com/org/repo/pull/1', state: 'OPEN' },
              }
        )
      const monitor = new ChangeRequestMonitor({ executeCommand })
      monitor.syncConnectionObservations(null, devices)
      const work = observationWork()
      const original = connectionEventSubscriptions(
        work.chats[0].tasks[0].runtimeHandle?.connectionEventSubscriptions
      )[0]
      monitor.syncConnectionObservations(work, devices)
      const target = {
        ...linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!,
        taskId: 'task',
      }
      const stop = monitor.register(target)
      try {
        await monitor.refresh()
        const running = monitor.refresh({ shareInflight: false })
        await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledTimes(1))
        const terminal = observationWork()
        connectionEventSubscriptions(
          terminal.chats[0].tasks[0].runtimeHandle?.connectionEventSubscriptions
        )[0].status = status
        monitor.syncConnectionObservations(terminal, devices)
        response.resolve({ success: true, stderr: '', stdout: { subscription: original } })
        await running
        await monitor.refresh({ shareInflight: false })
        expect(
          executeCommand.mock.calls.filter(
            ([, request]) => request.command_key === 'connection_observation_refresh'
          )
        ).toHaveLength(1)
      } finally {
        stop()
      }
    }
  )

  it('keeps newer shared facts when an older manual refresh returns', async () => {
    const response = deferred<DeviceCommandResponse>()
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockReturnValue(response.promise)
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const work = observationWork()
    const original = structuredClone(
      connectionEventSubscriptions(
        work.chats[0].tasks[0].runtimeHandle?.connectionEventSubscriptions
      )[0]
    )
    monitor.syncConnectionObservations(work, devices)
    const target = {
      ...linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!,
      taskId: 'task',
    }
    const stop = monitor.register(target)
    try {
      await monitor.refresh()
      const running = monitor.refresh({ shareInflight: false })
      const newer = observationWork()
      const subscription = connectionEventSubscriptions(
        newer.chats[0].tasks[0].runtimeHandle?.connectionEventSubscriptions
      )[0]
      subscription.last_collected_at! += 1000
      subscription.resource_states![0].data.title = 'Newest shared facts'
      subscription.resource_states![0].observedAt = '2026-11-15T00:00:01Z'
      monitor.syncConnectionObservations(newer, devices)
      response.resolve({ success: true, stderr: '', stdout: { subscription: original } })
      await running
      expect(monitor.getSnapshot(target)?.changeRequest?.title).toBe('Newest shared facts')
      expect(executeCommand).toHaveBeenCalledTimes(1)
    } finally {
      stop()
    }
  })

  it('projects a shared business snapshot including merge queue without another GitHub query', async () => {
    const executeCommand = vi.fn<DeviceCommandApi['executeCommand']>()
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const work = observationWork()
    const subscription = connectionEventSubscriptions(
      work.chats[0].tasks[0].runtimeHandle?.connectionEventSubscriptions
    )[0]
    const url = 'https://github.com/org/repo/pull/1'
    subscription.resource_states = [
      {
        kind: 'change_request',
        provider: 'github',
        topicId: url,
        observedAt: '2026-11-15T00:00:00Z',
        data: {
          number: 1,
          url,
          title: 'Observed PR',
          state: 'OPEN',
          headRefOid: 'revision',
          statusCheckRollup: { state: 'FAILURE' },
          mergeQueueEntry: { state: 'AWAITING_CHECKS' },
        },
      },
    ]
    monitor.syncConnectionObservations(work, devices)
    const target = { ...linkedChangeRequestTarget('local-device', url)!, taskId: 'task' }
    const stop = monitor.register(target)
    try {
      await monitor.refresh()
      expect(executeCommand).not.toHaveBeenCalled()
      expect(monitor.getSnapshot(target)).toMatchObject({
        changeRequest: {
          checks: 'failure',
          headSha: 'revision',
          mergeQueue: 'checking',
          title: 'Observed PR',
        },
        observation: { transport: 'connection' },
      })
      subscription.observed_events = 1
      subscription.resource_states[0].data.statusCheckRollup = { state: 'SUCCESS' }
      monitor.syncConnectionObservations(work, devices)
      await monitor.refresh()
      expect(monitor.getSnapshot(target)?.changeRequest?.checks).toBe('success')
      expect(executeCommand).not.toHaveBeenCalled()
      subscription.error_code = 'connector_auth_required'
      monitor.syncConnectionObservations(work, devices)
      expect(monitor.getSnapshot(target)).toMatchObject({
        stale: true,
        changeRequest: { checks: 'success' },
        observation: { state: 'auth_required' },
      })
    } finally {
      stop()
    }
  })
  function observationWork(
    observed = 0,
    error?: string,
    profile = 'account'
  ): RuntimeWorkListResponse {
    return {
      projects: [],
      chats: [
        {
          deviceId: 'local-device',
          tasks: [
            {
              taskId: 'task',
              title: 'Original',
              runtimeHandle: {
                connectionEventSubscriptions: [
                  {
                    subscription_key: 'watch',
                    status: 'armed',
                    observation_id: `observation-${profile}`,
                    last_collected_at: Date.parse('2026-11-15T00:00:00Z'),
                    resource_states: [
                      {
                        kind: 'change_request',
                        provider: 'github',
                        topicId: 'https://github.com/org/repo/pull/1',
                        observedAt: '2026-11-15T00:00:00Z',
                        data: {
                          number: 1,
                          url: 'https://github.com/org/repo/pull/1',
                          state: 'OPEN',
                          title: 'Shared observation',
                          headRefName: 'fix/status',
                          headRepository: { nameWithOwner: 'fork/repo' },
                        },
                      },
                    ],
                    observed_events: observed,
                    resource_events: [
                      { key: 'a'.repeat(64), topicId: 'https://github.com/org/repo/pull/1' },
                    ],
                    error_code: error,
                    source: {
                      providerId: '@wegent/dsh-connection-git/github',
                      profile: JSON.stringify(['https://github.com', profile]),
                      kind: 'repository',
                      name: 'org/repo',
                      monitoredObjects: [{ entityKind: 'change_request', number: 1 }],
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    } as unknown as RuntimeWorkListResponse
  }

  it('reuses observations across title changes but follows task identity and subscription changes', () => {
    const work = observationWork()
    const address = { deviceId: 'local-device', taskId: 'task' }
    const original = changeRequestObservations(work)
    const renamed = updateRuntimeWorkTask(work, address, { title: 'Edited' })
    expect(changeRequestObservations(renamed)).toBe(original)

    const moved = updateRuntimeWorkTask(renamed, address, { taskId: 'accepted' })
    expect(changeRequestObservations(moved).map(item => item.taskId)).toEqual(['accepted'])
    const removed = updateRuntimeWorkTask(
      moved,
      { ...address, taskId: 'accepted' },
      {
        runtimeHandle: undefined,
      }
    )
    expect(changeRequestObservations(removed)).toEqual([])
    expect(changeRequestObservations(work)).toEqual(original)
  })

  it('does not refresh or notify an existing branch when an unrelated branch is registered', async () => {
    const fixture = createConnectionObserverFixture()
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) =>
        request.command_key === 'git_push_remote_url'
          ? pushRemoteReply('https://github.com/org/repo')
          : fixture(request)
      )
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const first = {
      deviceId: 'local-device',
      workspacePath: '/work/first',
      remoteUrl: 'https://github.com/org/repo',
      taskId: 'first',
      branch: 'fix/first',
    }
    const second = {
      ...first,
      workspacePath: '/work/second',
      taskId: 'second',
      branch: 'fix/second',
    }
    const stopFirst = monitor.register(first)
    const firstListener = vi.fn()
    const unsubscribe = monitor.subscribeTarget(first, firstListener)
    try {
      await monitor.refresh()
      firstListener.mockClear()
      executeCommand.mockClear()
      const stopSecond = monitor.register(second)
      try {
        await vi.waitFor(() => expect(monitor.getSnapshot(second)?.changeRequest).toBeTruthy())
        expect(
          executeCommand.mock.calls
            .filter(([, request]) => request.command_key === 'git_push_remote_url')
            .map(([, request]) => request.path)
        ).toEqual([second.workspacePath])
        expect(firstListener).not.toHaveBeenCalled()
      } finally {
        stopSecond()
      }
    } finally {
      unsubscribe()
      stopFirst()
    }
  })

  it('shares an active PR observation only after resolving the push remote', async () => {
    let remoteUrl: string | null = 'git@github.com:fork/repo.git'
    const fixture = createConnectionObserverFixture()
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) =>
        request.command_key === 'git_push_remote_url'
          ? remoteUrl
            ? pushRemoteReply(remoteUrl)
            : { success: false, stdout: '', stderr: 'lookup failed' }
          : fixture(request)
      )
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(observationWork(), devices)
    const target = {
      deviceId: 'local-device',
      workspacePath: '/work/repo',
      remoteUrl: 'git@github.com:org/repo.git',
      taskId: 'task',
      branch: 'fix/status',
    }
    const stop = monitor.register(target)
    try {
      await monitor.refresh()
      expect(monitor.getSnapshot(target)?.changeRequest?.title).toBe('Shared observation')
      expect(executeCommand.mock.calls.map(([, request]) => request.command_key)).toEqual([
        'git_push_remote_url',
      ])
      remoteUrl = null
      await monitor.refresh()
      expect(monitor.getSnapshot(target)).toMatchObject({
        changeRequest: { title: 'Shared observation' },
        stale: true,
        error: 'git_push_remote_unavailable',
      })
      remoteUrl = 'git@github.com:fork/repo.git'
      await monitor.refresh()
      expect(monitor.getSnapshot(target)).toMatchObject({
        changeRequest: { title: 'Shared observation' },
        stale: false,
      })
      remoteUrl = 'git@github.com:org/repo.git'
      await monitor.refresh()
      expect(monitor.getSnapshot(target)?.changeRequest).toMatchObject({
        url: 'https://github.com/org/repo/pull/1',
        title: 'Observed PR',
      })
      expect(executeCommand.mock.calls.map(([, request]) => request.command_key)).toEqual([
        'git_push_remote_url',
        'git_push_remote_url',
        'git_push_remote_url',
        'git_push_remote_url',
        'connection_observer_start',
      ])
    } finally {
      stop()
    }
  })

  it('shares one manual observation refresh across explicit and branch targets', async () => {
    const pending = deferred<DeviceCommandResponse>()
    let hold = false
    const work = observationWork()
    const subscription = connectionEventSubscriptions(
      work.chats[0].tasks[0].runtimeHandle?.connectionEventSubscriptions
    )[0]
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) => {
        if (request.command_key === 'git_push_remote_url')
          return hold ? pending.promise : pushRemoteReply('https://github.com/fork/repo')
        return { success: true, stdout: { subscription }, stderr: '' }
      })
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(work, devices)
    const branch = {
      deviceId: 'local-device',
      taskId: 'task',
      workspacePath: '/repo',
      remoteUrl: 'https://github.com/org/repo',
      branch: 'fix/status',
    }
    const exact = linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!
    const stops = [monitor.register(branch), monitor.register(exact)]
    try {
      await monitor.refresh()
      hold = true
      const refreshing = monitor.refresh({ shareInflight: false })
      await vi.waitFor(() => {
        expect(
          executeCommand.mock.calls.filter(
            ([, req]) => req.command_key === 'connection_observation_refresh'
          )
        ).toHaveLength(1)
        expect(monitor.getSnapshot(exact)?.observation?.state).toBe('observing')
      })
      const updatedWork = observationWork()
      connectionEventSubscriptions(
        updatedWork.chats[0].tasks[0].runtimeHandle?.connectionEventSubscriptions
      )[0].resource_states![0].data.title = 'Updated watch state'
      monitor.syncConnectionObservations(updatedWork, devices)
      pending.resolve(pushRemoteReply('https://github.com/fork/repo'))
      await refreshing
      expect(monitor.getSnapshot(exact)?.changeRequest?.title).toBe('Updated watch state')
      expect(monitor.getSnapshot(branch)).toMatchObject({
        changeRequest: { title: 'Updated watch state' },
        observation: { state: 'observing' },
      })
      expect(
        executeCommand.mock.calls.filter(
          ([, req]) => req.command_key === 'connection_observation_refresh'
        )
      ).toHaveLength(1)
    } finally {
      pending.resolve(pushRemoteReply('https://github.com/fork/repo'))
      stops.forEach(stop => stop())
    }
  })

  it('does not replay an older linked refresh failure when its branch resolves late', async () => {
    const firstRemote = deferred<DeviceCommandResponse>()
    const secondRemote = deferred<DeviceCommandResponse>()
    const initial = observationWork()
    const newer = observationWork()
    const subscription = connectionEventSubscriptions(
      newer.chats[0].tasks[0].runtimeHandle?.connectionEventSubscriptions
    )[0]
    subscription.resource_states![0].data.title = 'New observation'
    const remote = pushRemoteReply('https://github.com/fork/repo')
    let lookups = 0
    let reads = 0
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) => {
        if (request.command_key === 'git_push_remote_url') {
          lookups++
          return lookups === 1 ? remote : lookups === 2 ? firstRemote.promise : secondRemote.promise
        }
        return ++reads === 1
          ? { success: false, stdout: '', stderr: '', error: 'connector_auth_required' }
          : { success: true, stdout: { subscription }, stderr: '' }
      })
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(initial, devices)
    const branch = {
      deviceId: 'local-device',
      taskId: 'task',
      workspacePath: '/repo',
      remoteUrl: 'https://github.com/org/repo',
      branch: 'fix/status',
    }
    const exact = linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!
    const stops = [monitor.register(branch), monitor.register(exact)]
    let first: Promise<void> | undefined
    let second: Promise<void> | undefined
    try {
      await monitor.refresh()
      first = monitor.refresh({ shareInflight: false })
      await vi.waitFor(() =>
        expect(monitor.getSnapshot(exact)?.observation?.state).toBe('auth_required')
      )
      second = monitor.refresh({ shareInflight: false })
      await vi.waitFor(() =>
        expect(monitor.getSnapshot(exact)).toMatchObject({
          changeRequest: { title: 'New observation' },
          observation: { state: 'observing' },
          stale: false,
        })
      )
      firstRemote.resolve(remote)
      await first
      expect(monitor.getSnapshot(exact)).toMatchObject({
        changeRequest: { title: 'New observation' },
        observation: { state: 'observing' },
        stale: false,
      })
      expect(monitor.getSnapshot(branch)).toMatchObject({
        changeRequest: { title: 'New observation' },
        observation: { state: 'observing' },
        stale: false,
      })
      expect(reads).toBe(2)
      secondRemote.resolve(remote)
      await second
      expect(reads).toBe(2)
    } finally {
      firstRemote.resolve(remote)
      secondRemote.resolve(remote)
      await Promise.allSettled([first, second])
      stops.forEach(stop => stop())
    }
  })

  it('publishes a ready branch before another workspace resolves and reuses its observer', async () => {
    let slow = deferred<DeviceCommandResponse>()
    const remote = pushRemoteReply('https://github.com/fork/repo')
    const fixture = createConnectionObserverFixture()
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) =>
        request.command_key === 'git_push_remote_url'
          ? request.path === '/slow'
            ? slow.promise
            : remote
          : fixture(request)
      )
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const first = {
      deviceId: 'local-device',
      taskId: 'slow-task',
      workspacePath: '/slow',
      remoteUrl: 'https://github.com/org/repo',
      branch: 'fix/status',
    }
    const second = { ...first, taskId: 'fast-task', workspacePath: '/fast' }
    const stops = [monitor.register(first), monitor.register(second)]
    let refreshing = monitor.refresh()
    try {
      await vi.waitFor(() => expect(monitor.getSnapshot(second)?.changeRequest?.number).toBe(1))
      expect(monitor.getSnapshot(first)).toBeNull()
      slow.resolve(remote)
      await refreshing
      expect(monitor.getSnapshot(first)?.changeRequest?.number).toBe(1)
      expect(
        executeCommand.mock.calls.filter(
          ([, request]) => request.command_key === 'connection_observer_start'
        )
      ).toHaveLength(1)

      slow = deferred<DeviceCommandResponse>()
      refreshing = monitor.refresh({ shareInflight: false })
      await vi.waitFor(() =>
        expect(
          executeCommand.mock.calls.filter(
            ([, request]) => request.command_key === 'connection_observer_refresh'
          )
        ).toHaveLength(1)
      )
      slow.resolve(remote)
      await refreshing
      expect(
        executeCommand.mock.calls.filter(
          ([, request]) => request.command_key === 'connection_observer_refresh'
        )
      ).toHaveLength(1)
      stops[0]()
      expect(
        executeCommand.mock.calls.filter(
          ([, request]) => request.command_key === 'connection_observer_stop'
        )
      ).toHaveLength(0)
      stops[1]()
      expect(
        executeCommand.mock.calls.filter(
          ([, request]) => request.command_key === 'connection_observer_stop'
        )
      ).toHaveLength(1)
    } finally {
      slow.resolve(remote)
      await Promise.allSettled([refreshing])
      stops.forEach(stop => stop())
    }
  })

  it('collects again when a previous branch observer was released before a later workspace resolves', async () => {
    const pending = deferred<DeviceCommandResponse>()
    const remote = pushRemoteReply('https://github.com/fork/repo')
    const fixture = createConnectionObserverFixture()
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) =>
        request.command_key === 'git_push_remote_url'
          ? request.path === '/slow'
            ? pending.promise
            : remote
          : fixture(request)
      )
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const slow = {
      deviceId: 'local-device',
      taskId: 'slow-task',
      workspacePath: '/slow',
      remoteUrl: 'https://github.com/org/repo',
      branch: 'fix/status',
    }
    const fast = { ...slow, taskId: 'fast-task', workspacePath: '/fast' }
    const stopSlow = monitor.register(slow)
    const stopFast = monitor.register(fast)
    const refreshing = monitor.refresh()
    try {
      await vi.waitFor(() => expect(monitor.getSnapshot(fast)?.changeRequest?.number).toBe(1))
      stopFast()
      expect(
        executeCommand.mock.calls.filter(
          ([, request]) => request.command_key === 'connection_observer_stop'
        )
      ).toHaveLength(1)
      pending.resolve(remote)
      await refreshing
      expect(monitor.getSnapshot(slow)?.changeRequest?.number).toBe(1)
      expect(
        executeCommand.mock.calls.filter(
          ([, request]) => request.command_key === 'connection_observer_start'
        )
      ).toHaveLength(2)
    } finally {
      pending.resolve(remote)
      await Promise.allSettled([refreshing])
      stopSlow()
      stopFast()
    }
  })

  it('drops a branch snapshot when its device alias moves while a collection is pending', async () => {
    const fixture = createConnectionObserverFixture()
    const pending = deferred<DeviceCommandResponse>()
    let delay = false
    let held: DeviceCommandResponse | undefined
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (device, request) => {
        if (request.command_key === 'git_push_remote_url')
          return pushRemoteReply(`https://github.com/org/${device}.git`)
        const reply = fixture(request)
        if (delay && device === 'device-a' && request.command_key === 'connection_observer_renew') {
          held = reply
          return pending.promise
        }
        return reply
      })
    const monitor = new ChangeRequestMonitor({ executeCommand })
    const route = (deviceId: string) =>
      ['device-a', 'device-b'].map(id => {
        const device = {
          device_id: id,
          device_type: 'local',
          runtime_instance_id: id,
          runtime_features: devices[0].runtime_features,
        } as DeviceInfo
        return id === deviceId
          ? qualifyLocalRuntimeSource(device, {
              deviceId: id,
              runtimeInstanceId: id,
              provenance: 'local-ipc',
            })
          : device
      })
    const target = {
      deviceId: 'local-device',
      workspacePath: '/work/repo',
      remoteUrl: 'https://github.com/org/repo',
      taskId: 'task',
      branch: 'fix/status',
    }
    monitor.syncConnectionObservations(null, route('device-a'))
    const stop = monitor.register(target)
    try {
      await monitor.refresh()
      expect(monitor.getSnapshot(target)?.changeRequest?.url).toBe(
        'https://github.com/org/device-a/pull/1'
      )
      delay = true
      const refreshing = monitor.refresh()
      await vi.waitFor(() => expect(held).toBeDefined())
      monitor.syncConnectionObservations(null, route('device-b'))
      expect(monitor.getSnapshot(target)).toBeNull()
      pending.resolve(held!)
      await refreshing
      await vi.waitFor(() =>
        expect(monitor.getSnapshot(target)?.changeRequest?.url).toBe(
          'https://github.com/org/device-b/pull/1'
        )
      )
      expect(monitor.getSnapshot(target)?.sourceDeviceId).toBe('device-b')
    } finally {
      if (held) pending.resolve(held)
      stop()
    }
  })

  it('loads an explicit PR while a branch remote lookup is pending', async () => {
    const pending = deferred<DeviceCommandResponse>()
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) =>
        request.command_key === 'git_push_remote_url'
          ? pending.promise
          : connectionObserverReply(request)
      )
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const branch = {
      deviceId: 'local-device',
      workspacePath: '/work/repo',
      remoteUrl: 'https://github.com/org/repo',
      taskId: 'branch',
      branch: 'fix/status',
    }
    const linked = linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!
    const stopBranch = monitor.register(branch)
    let stopLinked = () => {}
    try {
      const refreshing = monitor.refresh()
      await vi.waitFor(() =>
        expect(
          executeCommand.mock.calls.some(([, req]) => req.command_key === 'git_push_remote_url')
        ).toBe(true)
      )
      stopLinked = monitor.register(linked)
      await vi.waitFor(() => expect(monitor.getSnapshot(linked)?.changeRequest?.number).toBe(1))
      expect(monitor.getSnapshot(branch)).toBeNull()
      pending.resolve(pushRemoteReply('https://github.com/org/repo'))
      await refreshing
    } finally {
      pending.resolve(pushRemoteReply('https://github.com/org/repo'))
      stopBranch()
      stopLinked()
    }
  })

  it('keeps simultaneous task projections separate while sharing PR observation facts', async () => {
    const executeCommand = vi.fn<DeviceCommandApi['executeCommand']>()
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    monitor.syncConnectionObservations(observationWork(), devices)
    const own = {
      ...linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!,
      taskId: 'task',
    }
    const other = { ...own, taskId: 'other-task' }
    const stops = [monitor.register(own), monitor.register(other)]
    try {
      await monitor.refresh()
      expect(monitor.getSnapshot(own)?.target.taskId).toBe('task')
      expect(monitor.getSnapshot(own)?.resourceEvents).toHaveLength(1)
      expect(monitor.getSnapshot(other)?.target.taskId).toBe('other-task')
      expect(monitor.getSnapshot(other)?.resourceEvents).toBeUndefined()
      expect(monitor.getSnapshot(other)?.changeRequest).toEqual(
        monitor.getSnapshot(own)?.changeRequest
      )
      stops[1]()
      monitor.syncConnectionObservations(observationWork(1), devices)
      expect(monitor.getSnapshot(own)?.resourceEvents).toHaveLength(1)
      expect(executeCommand).not.toHaveBeenCalled()
    } finally {
      stops.forEach(stop => stop())
    }
  })

  it('shares observation health across tasks without granting another task event consumption', async () => {
    const executeCommand = vi.fn<DeviceCommandApi['executeCommand']>().mockResolvedValue({
      success: true,
      stdout: { number: 1, url: 'https://github.com/org/repo/pull/1', state: 'OPEN' },
    })
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const target = {
      ...linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!,
      taskId: 'other-task',
    }
    const stop = monitor.register(target)
    try {
      await monitor.refresh()
      monitor.syncConnectionObservations(observationWork(), devices)
      expect(monitor.getSnapshot(target)?.observation?.transport).toBe('connection')
      expect(monitor.getSnapshot(target)?.resourceEvents).toBeUndefined()
      await monitor.refresh({ shareInflight: false })
      expect(monitor.getSnapshot(target)?.resourceEvents).toBeUndefined()
    } finally {
      stop()
    }
  })

  it('does not substitute an ambiguous account or another device for the requested observation', async () => {
    const executeCommand = vi.fn<DeviceCommandApi['executeCommand']>().mockResolvedValue({
      success: true,
      stdout: { number: 1, url: 'https://github.com/org/repo/pull/1', state: 'OPEN' },
    })
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const target = linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!
    const stop = monitor.register(target)
    try {
      await monitor.refresh()
      const work = observationWork()
      const other = observationWork(0, undefined, 'another-account').chats[0].tasks[0]
      other.taskId = 'another-task'
      work.chats[0].tasks.push(other)
      monitor.syncConnectionObservations(work, devices)
      const before = executeCommand.mock.calls.length
      await monitor.refresh()
      expect(executeCommand.mock.calls.length).toBeGreaterThan(before)
      const remote = observationWork()
      remote.chats[0].deviceId = 'remote-device'
      monitor.syncConnectionObservations(remote, devices)
      const previous = executeCommand.mock.calls.length
      await monitor.refresh()
      expect(executeCommand.mock.calls.length).toBeGreaterThan(previous)
    } finally {
      stop()
    }
  })

  it('shares active observation with the status UI and keeps observing after model cancellation', async () => {
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) =>
        request.command_key === 'connection_observation_refresh'
          ? {
              success: true,
              stderr: '',
              stdout: {
                subscription: {
                  ...connectionEventSubscriptions(
                    observationWork().chats[0].tasks[0].runtimeHandle?.connectionEventSubscriptions
                  )[0],
                  refresh_pending: true,
                },
              },
            }
          : request.command_key.startsWith('connection_observer_')
            ? connectionObserverReply(request)
            : {
                success: true,
                stdout: { number: 1, url: 'https://github.com/org/repo/pull/1', state: 'OPEN' },
                stderr: '',
              }
      )
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    monitor.syncConnectionObservations(observationWork(), devices)
    const target = linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!
    const stop = monitor.register(target)
    try {
      await monitor.refresh()
      const initial = executeCommand.mock.calls.length
      monitor.syncConnectionObservations(observationWork(), devices)
      await monitor.refresh()
      expect(executeCommand).toHaveBeenCalledTimes(initial)
      await monitor.refresh({ shareInflight: false })
      expect(executeCommand).toHaveBeenCalledTimes(initial + 1)
      expect(executeCommand).toHaveBeenLastCalledWith('local-device', {
        command_key: 'connection_observation_refresh',
        args: ['task', 'watch'],
      })
      expect(monitor.getSnapshot(target)?.observation?.state).toBe('refreshing')
      const manual = executeCommand.mock.calls.length
      monitor.syncConnectionObservations(observationWork(0, 'connector_auth_required'), devices)
      expect(monitor.getSnapshot(target)).toMatchObject({
        stale: true,
        changeRequest: { number: 1 },
        observation: { state: 'auth_required' },
      })
      monitor.syncConnectionObservations(observationWork(), devices)
      await vi.waitFor(() => expect(monitor.getSnapshot(target)?.stale).toBeFalsy())
      expect(executeCommand).toHaveBeenCalledTimes(manual)
      const recovered = executeCommand.mock.calls.length
      monitor.syncConnectionObservations(null, devices)
      await vi.waitFor(() => expect(executeCommand.mock.calls.length).toBeGreaterThan(recovered))
      expect(executeCommand.mock.calls.at(-1)![1].command_key).toBe('connection_observer_start')
      expect(
        executeCommand.mock.calls.some(([, request]) => request.command_key.startsWith('git_'))
      ).toBe(false)
    } finally {
      stop()
    }
  })

  it('does not publish a released observation while another observer in its batch is pending', async () => {
    const pending = deferred<DeviceCommandResponse>()
    const reopened = deferred<DeviceCommandResponse>()
    const fixture = createConnectionObserverFixture()
    const first = linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!
    const second = linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/2')!
    let firstStarts = 0
    let secondReply: DeviceCommandResponse | undefined
    let reopenedReply: DeviceCommandResponse | undefined
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) => {
        const reply = fixture(request)
        if (request.command_key !== 'connection_observer_start') return reply
        const input = JSON.parse(request.args![0])
        const number = JSON.parse(input.discovery.query).monitoredObjects[0].number
        if (number === 2) {
          secondReply = reply
          return pending.promise
        }
        if (++firstStarts === 1) return reply
        reopenedReply = reply
        return reopened.promise
      })
    const read = vi.spyOn(ChangeRequestUiObserver.prototype, 'read')
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const stops = [monitor.register(first), monitor.register(second)]
    const refreshing = monitor.refresh()
    try {
      await vi.waitFor(() => expect(secondReply).toBeDefined())
      const accepted = read.mock.calls.findIndex(
        ([target]) => target.changeRequestUrl === first.changeRequestUrl
      )
      await read.mock.results[accepted].value
      expect(monitor.getSnapshot(first)?.changeRequest).toBeNull()

      // The first read finished, but the lane is waiting on the second read.
      // A conversation watch takes ownership and releases the first UI lease.
      monitor.syncConnectionObservations(observationWork(), devices)
      expect(monitor.getSnapshot(first)?.changeRequest?.title).toBe('Shared observation')
      monitor.syncConnectionObservations(null, devices)
      pending.resolve(secondReply!)
      await refreshing

      // The old UI reply must not overwrite the newer conversation watch snapshot.
      expect(monitor.getSnapshot(first)?.changeRequest?.title).toBe('Shared observation')
      expect(monitor.getSnapshot(second)?.changeRequest?.number).toBe(2)
      await vi.waitFor(() => expect(reopenedReply).toBeDefined())
      reopened.resolve(reopenedReply!)
      await monitor.refresh()
      expect(monitor.getSnapshot(first)?.changeRequest?.title).toBe('Observed PR')
      expect(firstStarts).toBe(2)
    } finally {
      if (secondReply) pending.resolve(secondReply)
      if (reopenedReply) reopened.resolve(reopenedReply)
      stops.forEach(stop => stop())
      await Promise.allSettled([refreshing])
      read.mockRestore()
    }
  })

  it('keeps a new shared observation when an older UI observer request finishes', async () => {
    const first = deferred<DeviceCommandResponse>()
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue({
        success: true,
        stdout: { number: 1, url: 'https://github.com/org/repo/pull/1', state: 'OPEN' },
      })
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const target = linkedChangeRequestTarget('local-device', 'https://github.com/org/repo/pull/1')!
    const stop = monitor.register(target)
    try {
      await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledTimes(1))
      monitor.syncConnectionObservations(observationWork(1), devices)
      first.resolve({
        success: true,
        stdout: { number: 1, url: target.changeRequestUrl, state: 'OPEN' },
      })
      await monitor.refresh()
      expect(executeCommand.mock.calls.map(([, request]) => request.command_key)).toEqual([
        'connection_observer_start',
        'connection_observer_stop',
      ])
      expect(monitor.getSnapshot(target)?.changeRequest?.title).toBe('Shared observation')
      expect(monitor.getSnapshot(target)?.observation?.transport).toBe('connection')
    } finally {
      stop()
    }
  })

  it('keeps distinct PR links in one repository separate and marks failed refreshes stale', async () => {
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_deviceId, request) => {
        return connectionObserverReply(request)
      })
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const targets = [1, 2].map(
      number =>
        linkedChangeRequestTarget('local-device', `https://github.com/org/repo/pull/${number}`)!
    )
    const unregister = targets.map(target => monitor.register(target))
    try {
      await monitor.refresh()
      expect(targets.map(target => monitor.getSnapshot(target)?.changeRequest?.number)).toEqual([
        1, 2,
      ])
      executeCommand.mockResolvedValue({ success: false, stderr: 'network unavailable' })
      await monitor.refresh()
      expect(targets.map(target => monitor.getSnapshot(target))).toEqual([
        expect.objectContaining({
          stale: true,
          changeRequest: expect.objectContaining({ number: 1 }),
        }),
        expect.objectContaining({
          stale: true,
          changeRequest: expect.objectContaining({ number: 2 }),
        }),
      ])
    } finally {
      unregister.forEach(stop => stop())
    }
  })

  it('queues a fresh request after an in-flight request for explicit refreshes', async () => {
    const firstResponse = deferred<DeviceCommandResponse>()
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) =>
        request.command_key === 'git_push_remote_url'
          ? pushRemoteReply('https://github.com/wecode-ai/Wegent.git')
          : request.command_key === 'connection_observer_start'
            ? firstResponse.promise
            : connectionObserverReply(request)
      )
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const unregister = monitor.register({
      deviceId: 'local-device',
      taskId: 'runtime-1',
      workspacePath: '/repo',
      remoteUrl: 'https://github.com/wecode-ai/Wegent.git',
      branch: 'fix/pr-status',
    })
    await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledTimes(2))

    const refresh = monitor.refresh({ shareInflight: false })
    firstResponse.resolve(connectionObserverReply(executeCommand.mock.calls[1][1]))
    await refresh

    expect(executeCommand.mock.calls.map(([, request]) => request.command_key)).toEqual([
      'git_push_remote_url',
      'connection_observer_start',
      'git_push_remote_url',
      'connection_observer_refresh',
    ])
    unregister()
  })

  it('keeps structured lookup failures when preserving a previous snapshot', async () => {
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) =>
        request.command_key === 'git_push_remote_url'
          ? pushRemoteReply('https://github.com/wecode-ai/Wegent.git')
          : request.command_key === 'connection_observer_start'
            ? connectionObserverReply(request)
            : { success: false, stdout: '', stderr: 'git_cli_missing' }
      )
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const target = {
      deviceId: 'local-device',
      taskId: 'runtime-1',
      workspacePath: '/repo',
      remoteUrl: 'https://github.com/wecode-ai/Wegent.git',
      branch: 'fix/pr-status',
    }
    const unregister = monitor.register(target)
    await monitor.refresh()
    await monitor.refresh()

    expect(monitor.getSnapshot(target)).toMatchObject({
      provider: 'github',
      lookupState: 'unavailable',
      stale: true,
      error: 'git_cli_missing',
    })
    unregister()
  })

  it('clears a previous lookup error when a branch successfully returns no pull request', async () => {
    const fixture = createConnectionObserverFixture()
    let failed = true
    const collectedAt = Date.now()
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) => {
        if (request.command_key === 'git_push_remote_url')
          return pushRemoteReply('https://github.com/fork/repo')
        const reply = fixture(request)
        if (request.command_key === 'connection_observer_stop') return reply
        const stdout = reply.stdout as Record<string, unknown>
        const observation = stdout.observation as Record<string, unknown>
        observation.resourceStates = []
        observation.lastCollectedAt = failed ? null : collectedAt
        observation.errorCode = failed ? 'request_timeout' : null
        return reply
      })
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const target = {
      deviceId: 'local-device',
      taskId: 'runtime-1',
      workspacePath: '/repo',
      remoteUrl: 'https://github.com/fork/repo',
      branch: 'fix/pr-status',
    }
    const unregister = monitor.register(target)
    try {
      await monitor.refresh()
      const environment = { additions: '', deletions: '', executionTarget: 'local' as const }
      const error = applySharedChangeRequestSnapshot(environment, monitor.getSnapshot(target)!)
      expect(error.changeRequest?.state).toBe('error')
      failed = false
      await monitor.refresh()
      const recovered = monitor.getSnapshot(target)!
      expect(recovered).toMatchObject({
        changeRequest: null,
        lookupState: 'not_found',
        stale: false,
        error: null,
        observation: { state: 'observing', lastSuccessAt: collectedAt },
      })
      expect(applySharedChangeRequestSnapshot(error, recovered)).toMatchObject({
        changeRequest: { state: 'not_found' },
        changeRequestObservation: { state: 'observing', stale: false, error: null },
      })
    } finally {
      unregister()
    }
  })

  it('keeps the cached branch PR visible while silently refreshing after re-registration', async () => {
    const fixture = createConnectionObserverFixture()
    let pendingRemote = deferred<DeviceCommandResponse>()
    let holdRemote = false
    let remoteUrl = 'https://github.com/org/repo'
    let title = 'Initial PR'
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) => {
        if (request.command_key === 'git_push_remote_url') {
          return holdRemote ? pendingRemote.promise : pushRemoteReply(remoteUrl)
        }
        const reply = fixture(request)
        if (request.command_key === 'connection_observer_stop') return reply
        const observation = (reply.stdout as Record<string, unknown>).observation as Record<
          string,
          unknown
        >
        const states = observation.resourceStates as Array<{ data: Record<string, unknown> }>
        if (states?.[0]?.data) states[0].data.title = title
        return reply
      })
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const target = {
      deviceId: 'local-device',
      taskId: 'runtime-1',
      workspacePath: '/repo',
      remoteUrl: 'https://github.com/org/repo',
      branch: 'fix/pr-status',
    }
    const stopFirst = monitor.register(target)
    await monitor.refresh()
    expect(monitor.getSnapshot(target)?.changeRequest?.title).toBe('Initial PR')
    expect(monitor.hasConfirmedTargetSnapshot(target)).toBe(true)
    stopFirst()

    holdRemote = true
    title = 'Updated PR'
    const stopSecond = monitor.register(target)
    try {
      // Cached status must stay visible while push-remote verification runs in the background,
      // but the snapshot is not confirmed until git_push_remote_url completes.
      expect(monitor.getSnapshot(target)?.changeRequest?.title).toBe('Initial PR')
      expect(monitor.hasConfirmedTargetSnapshot(target)).toBe(false)
      const refreshing = monitor.refresh()
      await vi.waitFor(() =>
        expect(
          executeCommand.mock.calls.filter(([, req]) => req.command_key === 'git_push_remote_url')
        ).toHaveLength(2)
      )
      expect(monitor.getSnapshot(target)?.changeRequest?.title).toBe('Initial PR')
      expect(monitor.hasConfirmedTargetSnapshot(target)).toBe(false)
      pendingRemote.resolve(pushRemoteReply(remoteUrl))
      await refreshing
      expect(monitor.hasConfirmedTargetSnapshot(target)).toBe(true)
      expect(monitor.getSnapshot(target)?.changeRequest?.title).toBe('Updated PR')

      // If the push remote actually changed, the stale snapshot is replaced once confirmed.
      pendingRemote = deferred<DeviceCommandResponse>()
      remoteUrl = 'https://github.com/fork/other-repo'
      title = 'Fork PR'
      const remoteChange = monitor.refresh()
      pendingRemote.resolve(pushRemoteReply(remoteUrl))
      await remoteChange
      expect(monitor.getSnapshot(target)?.changeRequest?.url).toBe(
        'https://github.com/fork/other-repo/pull/1'
      )
      expect(monitor.getSnapshot(target)?.changeRequest?.title).toBe('Fork PR')
    } finally {
      pendingRemote.resolve(pushRemoteReply(remoteUrl))
      stopSecond()
    }
  })

  it('delays automatic PR repair until the branch push remote is confirmed', async () => {
    const fixture = createConnectionObserverFixture()
    let pendingRemote = deferred<DeviceCommandResponse>()
    let holdRemote = false
    let remoteUrl = 'https://github.com/org/repo'
    let rollupState: 'FAILURE' | 'SUCCESS' = 'FAILURE'
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) => {
        if (request.command_key === 'git_push_remote_url') {
          return holdRemote ? pendingRemote.promise : pushRemoteReply(remoteUrl)
        }
        const reply = fixture(request)
        if (request.command_key === 'connection_observer_stop') return reply
        const observation = (reply.stdout as Record<string, unknown>).observation as Record<
          string,
          unknown
        >
        const states = observation.resourceStates as Array<{ data: Record<string, unknown> }>
        if (states?.[0]?.data) {
          states[0].data.statusCheckRollup = { state: rollupState }
          states[0].data.updatedAt = '2026-11-15T00:00:00Z'
        }
        return reply
      })
    const monitor = new ChangeRequestMonitor({ executeCommand })
    monitor.syncConnectionObservations(null, devices)
    const target = {
      deviceId: 'local-device',
      taskId: 'runtime-1',
      workspacePath: '/repo',
      remoteUrl: 'https://github.com/org/repo',
      branch: 'fix/pr-status',
    }
    const stopWarm = monitor.register(target)
    await monitor.refresh()
    expect(monitor.getSnapshot(target)?.changeRequest?.checks).toBe('failure')
    stopWarm()

    const sendRuntimePaneMessage = vi.fn().mockResolvedValue(true)
    const makeObservation = (itemId: string) =>
      ({
        monitor,
        project: {
          id: 42,
          location: 'cloud',
          pull_request_automation: {
            enabled: true,
            statuses: ['checks_failed'],
            prompt: '',
          },
        },
        localBindingsProjectKey: '',
        boardBindings: {
          [itemId]: [
            {
              device_id: 'local-device',
              task_id: 'runtime-1',
              task_title: 'Fix PR',
              running: false,
              changeRequestTarget: target,
            },
          ],
        },
        props: {
          user: { id: 1 },
          runtimeWork: null,
        },
        workbench: { sendRuntimePaneMessage },
        t: (key: string, values?: Record<string, unknown>) =>
          values?.url ? `${key}:${String(values.url)}` : key,
        repairFailedError: 'repair failed',
      }) as unknown as CloudTodoWorkspaceObservation

    const repair = createCloudTodoChangeRequestRepair()
    try {
      // Case 1: Cached failing PR stays visible, but auto-repair must wait for push remote.
      // When the push remote points to a different repository whose PR passes, no prompt is sent.
      holdRemote = true
      remoteUrl = 'https://github.com/fork/other-repo'
      rollupState = 'SUCCESS'
      repair.observe(makeObservation('item-remote-changed'))
      await Promise.resolve()
      await Promise.resolve()
      expect(monitor.getSnapshot(target)?.changeRequest?.checks).toBe('failure')
      expect(monitor.hasConfirmedTargetSnapshot(target)).toBe(false)
      expect(sendRuntimePaneMessage).not.toHaveBeenCalled()

      pendingRemote.resolve(pushRemoteReply(remoteUrl))
      await vi.waitFor(() =>
        expect(monitor.getSnapshot(target)?.changeRequest?.url).toBe(
          'https://github.com/fork/other-repo/pull/1'
        )
      )
      await Promise.resolve()
      await Promise.resolve()
      expect(sendRuntimePaneMessage).not.toHaveBeenCalled()
      repair.stop()

      // Case 2: Re-warm a failing snapshot and confirm the same remote with an identical fresh
      // payload (deep-equal to cache). Auto-repair waits for confirmation and then fires once.
      holdRemote = false
      remoteUrl = 'https://github.com/org/repo'
      rollupState = 'FAILURE'
      const stopWarmAgain = monitor.register(target)
      await monitor.refresh()
      stopWarmAgain()

      pendingRemote = deferred<DeviceCommandResponse>()
      holdRemote = true
      repair.observe(makeObservation('item-same-remote'))
      await Promise.resolve()
      await Promise.resolve()
      expect(monitor.hasConfirmedTargetSnapshot(target)).toBe(false)
      expect(sendRuntimePaneMessage).not.toHaveBeenCalled()

      pendingRemote.resolve(pushRemoteReply(remoteUrl))
      await vi.waitFor(() => expect(sendRuntimePaneMessage).toHaveBeenCalledTimes(1))
      expect(sendRuntimePaneMessage.mock.calls[0][0].message).toContain(
        'https://github.com/org/repo/pull/1'
      )
    } finally {
      pendingRemote.resolve(pushRemoteReply(remoteUrl))
      repair.stop()
    }
  })

  it('preserves a cached branch snapshot when its local device alias resolves', async () => {
    const fixture = createConnectionObserverFixture()
    const pendingRemote = deferred<DeviceCommandResponse>()
    const nativeIdentity = {
      deviceId: 'native-device',
      runtimeInstanceId: 'installation',
      provenance: 'local-ipc' as const,
    }
    const nativeDevices = [
      qualifyLocalRuntimeSource(
        {
          device_id: nativeIdentity.deviceId,
          runtime_features: devices[0].runtime_features,
          device_type: 'local',
          runtime_instance_id: nativeIdentity.runtimeInstanceId,
        } as DeviceInfo,
        nativeIdentity
      ),
    ]
    let holdRemote = false
    const executeCommand = vi
      .fn<DeviceCommandApi['executeCommand']>()
      .mockImplementation(async (_device, request) =>
        request.command_key === 'git_push_remote_url'
          ? holdRemote
            ? pendingRemote.promise
            : pushRemoteReply('https://github.com/org/repo')
          : fixture(request)
      )
    const monitor = new ChangeRequestMonitor({ executeCommand })
    const target = {
      deviceId: 'local-device',
      taskId: 'runtime-1',
      workspacePath: '/repo',
      remoteUrl: 'https://github.com/org/repo',
      branch: 'fix/pr-status',
    }
    monitor.syncConnectionObservations(null, nativeDevices)
    const stopFirst = monitor.register(target)
    await monitor.refresh()
    expect(monitor.getSnapshot(target)?.sourceDeviceId).toBe('native-device')
    expect(monitor.getSnapshot(target)?.changeRequest?.number).toBe(1)
    stopFirst()

    // Simulate transient empty device inventory while the target stays registered,
    // then alias resolution back to the cached snapshot's device ID.
    const stopActive = monitor.register(target)
    try {
      await monitor.refresh()
      monitor.syncConnectionObservations(null, [])
      expect(monitor.getSnapshot(target)).toBeNull()
      holdRemote = true
      monitor.syncConnectionObservations(null, nativeDevices)
      expect(monitor.getSnapshot(target)?.changeRequest?.number).toBe(1)
    } finally {
      pendingRemote.resolve(pushRemoteReply('https://github.com/org/repo'))
      stopActive()
    }
  })
})
