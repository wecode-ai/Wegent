import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  needsCloudUnlinkVerification,
  verifyCloudUnlink,
  findProjectSpaceContextForTaskInStores,
  rememberProjectSpaceTaskBinding,
  subscribeProjectSpaceTaskBindingChanged,
  forgetProjectSpaceTaskBinding,
  projectSpaceForRuntimeTask,
  publishProjectSpaceTaskBindingChanged,
  unlinkProjectTaskContext,
} from '@/features/todo/projectSpaceSelection'
import {
  clearTaskProjectSelection,
  setProjectSelectionOwner,
} from '@/features/todo/projectTaskSelectionState'
import { createLocalDeliveryApi } from './local/localDelivery'
import { createDeliveryApi } from './deliveries'
import { createProjectAutomationApi } from './projectAutomations'
import { createDeviceApi } from './devices'
import { ApiError, createHttpClient } from './http'
import {
  armRuntimeTransportGate,
  readRuntimeTransportGate,
  releaseRuntimeTransportGate,
  resetRuntimeTransportGates,
} from '@/e2e/runtime-transport-gates'
import { registerRunnerSelectionHandler } from '@wegent/collaboration/runner-selection'

describe('createHttpClient', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    localStorage.clear()
    sessionStorage.clear()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  test('only shares in-flight project reads within one account', async () => {
    let account = 'first'
    const client = createHttpClient({ baseUrl: '/api', getToken: () => account })
    const api = createDeliveryApi(client)
    const request = () => api.getCloudProject('42')
    let version = 0
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ id: '42', version: ++version }))
    )
    const first = request()
    const concurrent = request()
    expect(await concurrent).toEqual(await first)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0][1].cache).toBe('no-store')
    const older = request()
    await Promise.resolve()
    account = 'second'
    const newer = request()
    expect(await older).not.toEqual(await newer)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(await request()).toMatchObject({ version: 4 })
  })

  test.each([0, 2, undefined])('publishes the server issue read count %s', async marked => {
    const item = { id: 'issue', is_unread: false }
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ ...item, notifications_marked_read: marked }), { status: 200 })
    )
    const listener = vi.fn()
    window.addEventListener('wework-notifications-changed', listener)
    try {
      const api = createDeliveryApi(createHttpClient({ baseUrl: '/api' }))
      expect(await api.markLoopItemRead('issue')).toEqual(item)
      expect(listener).toHaveBeenCalledOnce()
      expect(listener.mock.calls[0][0].detail).toEqual({
        issueId: 'issue',
        notificationsMarkedRead: marked,
      })
    } finally {
      window.removeEventListener('wework-notifications-changed', listener)
    }
  })

  test('preserves an unrelated Issue and clears the selection on an empty writer receipt', async () => {
    const api = createDeliveryApi(createHttpClient({ baseUrl: '/api' }))
    const task = { deviceId: 'device', taskId: 'task' }
    const project = { projectStore: 'backend', projectId: '42' } as const
    const unlink = () => unlinkProjectTaskContext(api, task, project, 'ITEM-2')
    fetchMock
      .mockResolvedValueOnce(Response.json({ current: { cloud_project_id: '43' } }))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ current: null }))
    await unlink()
    expect(projectSpaceForRuntimeTask(task)).toEqual({ projectId: '43', projectStore: 'backend' })
    publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project, itemId: 'ITEM-2' })
    expect(fetchMock.mock.calls[0][0]).toContain('/v1/loop-items/ITEM-2/tasks')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      ...task,
      expectedProjectId: '42',
    })
    await expect(unlink()).rejects.toThrow('Missing cloud unlink receipt')
    await verifyCloudUnlink(task)
    expect(projectSpaceForRuntimeTask(task)).toBeUndefined()
    expect(fetchMock.mock.calls.map(call => call[1].method)).toEqual(['DELETE', 'DELETE', 'GET'])
  })

  test('uses the local unlink receipt and ignores older cloud receipts after a new selection', async () => {
    const task = { deviceId: 'device', taskId: 'pending-unlink' }
    const request = vi.fn().mockResolvedValue({ projectId: 'selected' })
    const local = createLocalDeliveryApi(request)
    const api = createDeliveryApi(createHttpClient({ baseUrl: '/api' }))
    const board = { projectStore: 'local', projectId: 'selected' } as const
    const cloud = { projectStore: 'backend', projectId: '42' } as const
    try {
      await unlinkProjectTaskContext(local, task, { ...board, projectId: 'old' }, 'B')
      expect(projectSpaceForRuntimeTask(task)).toEqual(board)
      expect(request).toHaveBeenCalledWith('runtime_tasks.unbind', {
        device_id: task.deviceId,
        task_id: task.taskId,
        item_id: 'B',
      })
      for (const current of [{ cloud_project_id: '43' }, null]) {
        fetchMock.mockResolvedValueOnce(Response.json({ current }))
        const pending = unlinkProjectTaskContext(api, task, cloud, 'C')
        publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: board, itemId: 'D' })
        await pending
        expect(projectSpaceForRuntimeTask(task)).toEqual(board)
      }
      expect(request).toHaveBeenCalledOnce()
      request.mockResolvedValueOnce({ projectId: null })
      await unlinkProjectTaskContext(local, task, board, 'D')
      expect(projectSpaceForRuntimeTask(task)).toBeUndefined()
      expect(request).toHaveBeenCalledTimes(2)
    } finally {
      forgetProjectSpaceTaskBinding(task, board)
    }
  })

  test('a stale 404 and double remove cannot lose a committed cloud deletion', async () => {
    const task = { deviceId: 'device', taskId: 'stale-lookup' }
    const cloud = { projectStore: 'backend', projectId: '42' } as const
    const lookup = Promise.withResolvers<never>()
    const writer = Promise.withResolvers<Response>()
    const api = createDeliveryApi(createHttpClient({ baseUrl: '/api' }))
    const changes = vi.fn()
    const unsubscribe = subscribeProjectSpaceTaskBindingChanged(changes)
    try {
      rememberProjectSpaceTaskBinding(task, cloud)
      const read = findProjectSpaceContextForTaskInStores(task, undefined, {
        findCloudContextForTask: () => lookup.promise,
      })
      fetchMock.mockReturnValueOnce(writer.promise).mockRejectedValueOnce(new Error('duplicate'))
      const remove = () => unlinkProjectTaskContext(api, task, cloud, 'B')
      const first = remove()
      const second = remove()
      const results = Promise.allSettled([first, second])
      lookup.reject(new ApiError('missing', 404))
      await expect(read).rejects.toThrow()
      expect(projectSpaceForRuntimeTask(task)).toBeUndefined()
      writer.resolve(Response.json({ current: null }))
      expect((await results).map(result => result.status)).toEqual(['fulfilled', 'fulfilled'])
      expect(fetchMock).toHaveBeenCalledOnce()
      expect(changes).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: 'unbound', itemId: 'B', selectedProject: undefined })
      )
      expect(projectSpaceForRuntimeTask(task)).toBeUndefined()
    } finally {
      unsubscribe()
      forgetProjectSpaceTaskBinding(task, cloud)
    }
  })

  test('orders distinct removals and honors a replacement before a queued removal', async () => {
    const task = { deviceId: 'device', taskId: 'queue' }
    const project = { projectStore: 'backend', projectId: '42' } as const
    const api = createDeliveryApi(createHttpClient({ baseUrl: '/api' }))
    const remove = (item: string) => unlinkProjectTaskContext(api, task, project, item)
    try {
      for (const replace of [false, true]) {
        const first = Promise.withResolvers<Response>()
        fetchMock.mockReset().mockReturnValueOnce(first.promise)
        if (!replace) fetchMock.mockResolvedValueOnce(Response.json({ current: null }))
        const pending = Promise.all([remove('B'), remove('A'), remove('A')])
        if (replace)
          publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project, itemId: 'C' })
        first.resolve(Response.json({ current: { cloud_project_id: '42' } }))
        await pending
        expect(fetchMock).toHaveBeenCalledTimes(replace ? 1 : 2)
        expect(projectSpaceForRuntimeTask(task)).toEqual(replace ? project : undefined)
      }
      fetchMock
        .mockResolvedValueOnce(Response.json({ detail: 'Binding changed' }, { status: 409 }))
        .mockResolvedValueOnce(Response.json({ current: null }))
      const results = await Promise.allSettled([remove('C'), remove('B')])
      expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled'])
      expect(projectSpaceForRuntimeTask(task)).toBeUndefined()
    } finally {
      clearTaskProjectSelection(task)
    }
  })

  test.each([null, { cloud_project_id: '42' }])(
    'checks the writer after a timed-out removal with selection %j',
    async current => {
      const task = { deviceId: 'device', taskId: 'timeout' }
      const project = { projectStore: 'backend', projectId: '42' } as const
      const api = createDeliveryApi(createHttpClient({ baseUrl: '/api' }))
      const deadline = new AbortController()
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
      try {
        fetchMock
          .mockImplementationOnce(
            (_url, init: RequestInit) =>
              new Promise((_, reject) =>
                init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
              )
          )
          .mockResolvedValueOnce(Response.json({ current }))
        const removal = unlinkProjectTaskContext(api, task, project, 'B')
        const queued = current && unlinkProjectTaskContext(api, task, project, 'A')
        deadline.abort(new DOMException('expired', 'TimeoutError'))
        if (queued) {
          await expect(removal).rejects.toMatchObject({ name: 'TimeoutError' })
          await expect(queued).rejects.toMatchObject({ name: 'TimeoutError' })
        } else await removal
        expect(fetchMock.mock.calls.map(call => call[1].method)).toEqual(['DELETE', 'GET'])
        expect(fetchMock.mock.calls[1][0]).toContain('/runtime-tasks/cloud-selection?')
        expect(needsCloudUnlinkVerification(task)).toBe(Boolean(current))
      } finally {
        timeout.mockRestore()
        clearTaskProjectSelection(task)
      }
    }
  )

  test('a late lost DELETE is verified without replacing a newer selection or cancelling its queue', async () => {
    const task = { deviceId: 'device', taskId: 'overlap' }
    const cloud = { projectStore: 'backend', projectId: '42' } as const
    const board = { projectStore: 'local', projectId: 'other' } as const
    const api = createDeliveryApi(createHttpClient({ baseUrl: '/api' }))
    setProjectSelectionOwner('first')
    try {
      for (const current of [null, { cloud_project_id: '42' }]) {
        const deletion = Promise.withResolvers<Response>()
        const receipt = Promise.withResolvers<{ projectId: string }>()
        const local = createLocalDeliveryApi(vi.fn().mockReturnValueOnce(receipt.promise))
        fetchMock
          .mockReturnValueOnce(deletion.promise)
          .mockResolvedValueOnce(Response.json({ current }))
        publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: cloud, itemId: 'A' })
        const pending = unlinkProjectTaskContext(api, task, cloud, 'A')
        publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project: board, itemId: 'B' })
        const removeOther = () => unlinkProjectTaskContext(local, task, board, 'C')
        const next = removeOther()
        deletion.reject(new TypeError('missing receipt'))
        await pending
        await vi.waitFor(() => expect(needsCloudUnlinkVerification(task)).toBe(true))
        await verifyCloudUnlink(task, api)
        expect(needsCloudUnlinkVerification(task)).toBe(false)
        expect(projectSpaceForRuntimeTask(task)).toEqual(board)
        expect(removeOther()).toBe(next)
        receipt.resolve({ projectId: board.projectId })
        await next
      }
      expect(fetchMock.mock.calls.map(call => call[1].method)).toEqual([
        'DELETE',
        'GET',
        'DELETE',
        'GET',
      ])
    } finally {
      clearTaskProjectSelection(task)
      setProjectSelectionOwner(undefined)
    }
  })

  test('a same-project rebind survives verification after a session change', async () => {
    const task = { deviceId: 'device', taskId: 'rebound' }
    const project = { projectStore: 'backend', projectId: '42' } as const
    const api = createDeliveryApi(createHttpClient({ baseUrl: '/api' }))
    const deletion = Promise.withResolvers<Response>()
    const changes = vi.fn()
    const unsubscribe = subscribeProjectSpaceTaskBindingChanged(changes)
    setProjectSelectionOwner('first')
    try {
      fetchMock
        .mockReturnValueOnce(deletion.promise)
        .mockResolvedValueOnce(Response.json({ current: null }))
      const removal = unlinkProjectTaskContext(api, task, project, 'A')
      publishProjectSpaceTaskBindingChanged({ type: 'bound', task, project, itemId: 'B' })
      setProjectSelectionOwner('second')
      deletion.reject(new TypeError('offline'))
      await removal
      expect(needsCloudUnlinkVerification(task)).toBe(false)
      setProjectSelectionOwner('first')
      expect(needsCloudUnlinkVerification(task)).toBe(true)
      expect(needsCloudUnlinkVerification(task, true)).toBe(false)
      await verifyCloudUnlink(task, api)
      expect(changes).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: 'bound', itemId: 'B' })
      )
      expect(needsCloudUnlinkVerification(task)).toBe(false)
      expect(fetchMock.mock.calls.map(call => call[1].method)).toEqual(['DELETE', 'GET'])
    } finally {
      unsubscribe()
      clearTaskProjectSelection(task)
      setProjectSelectionOwner(undefined)
    }
  })

  test('a credential change during DELETE or verification never replays or consumes another session’s unlink', async () => {
    const task = { deviceId: 'device', taskId: 'interrupted' }
    const project = { projectStore: 'backend', projectId: '42' } as const
    let account = 'first'
    const api = createDeliveryApi(createHttpClient({ baseUrl: '/api', getToken: () => account }))
    const deletion = Promise.withResolvers<Response>()
    const verification = Promise.withResolvers<Response>()
    fetchMock
      .mockReturnValueOnce(deletion.promise)
      .mockReturnValueOnce(verification.promise)
      .mockResolvedValueOnce(Response.json({ current: null }))
    setProjectSelectionOwner(account)
    try {
      const removal = unlinkProjectTaskContext(api, task, project, 'A')
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
      account = 'second'
      deletion.resolve(Response.json({ current: { cloud_project_id: 'old' } }))
      await expect(removal).rejects.toThrow('Missing cloud unlink receipt')
      setProjectSelectionOwner(account)
      expect(needsCloudUnlinkVerification(task)).toBe(false)
      account = 'first'
      setProjectSelectionOwner(account)
      expect(needsCloudUnlinkVerification(task)).toBe(true)
      const first = verifyCloudUnlink(task, api)
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
      setProjectSelectionOwner('second')
      setProjectSelectionOwner(account)
      verification.resolve(Response.json({ current: { cloud_project_id: 'old' } }))
      await first
      expect(needsCloudUnlinkVerification(task)).toBe(true)
      expect(projectSpaceForRuntimeTask(task)).toBeUndefined()
      await verifyCloudUnlink(task, api)
      expect(needsCloudUnlinkVerification(task)).toBe(false)
      expect(fetchMock.mock.calls.map(call => call[1].method)).toEqual(['DELETE', 'GET', 'GET'])
      expect(fetchMock.mock.calls[2][0]).toContain('/runtime-tasks/cloud-selection?')
    } finally {
      clearTaskProjectSelection(task)
      setProjectSelectionOwner(undefined)
    }
  })

  test('verification uses the renewed credentials of the same owner', async () => {
    const task = { deviceId: 'device', taskId: 'refresh' }
    const project = { projectStore: 'backend', projectId: '42' } as const
    let token = 'before'
    const api = createDeliveryApi(createHttpClient({ baseUrl: '/api', getToken: () => token }))
    fetchMock
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ current: null }))
    setProjectSelectionOwner('first')
    try {
      await expect(unlinkProjectTaskContext(api, task, project, 'A')).rejects.toThrow(
        'Missing cloud unlink receipt'
      )
      token = 'after'
      await verifyCloudUnlink(task, api)
      expect(needsCloudUnlinkVerification(task)).toBe(false)
      expect(fetchMock.mock.calls.map(call => call[1].method)).toEqual(['DELETE', 'GET'])
    } finally {
      clearTaskProjectSelection(task)
      setProjectSelectionOwner(undefined)
    }
  })

  test('deleting a task discards its uncertain and outstanding receipts', async () => {
    const task = { deviceId: 'device', taskId: 'removed' }
    const project = { projectStore: 'backend', projectId: '42' } as const
    const api = createDeliveryApi(createHttpClient({ baseUrl: '/api' }))
    fetchMock.mockResolvedValueOnce(Response.json({}))
    await expect(unlinkProjectTaskContext(api, task, project, 'A')).rejects.toThrow(
      'Missing cloud unlink receipt'
    )
    expect(needsCloudUnlinkVerification(task)).toBe(true)
    clearTaskProjectSelection(task)
    expect(needsCloudUnlinkVerification(task)).toBe(false)
    fetchMock.mockResolvedValueOnce(Response.json({ current: { cloud_project_id: 'other' } }))
    const pending = unlinkProjectTaskContext(api, task, project, 'B')
    clearTaskProjectSelection(task)
    await pending
    expect(projectSpaceForRuntimeTask(task)).toBeUndefined()
  })

  test('reports an absent cloud task binding without warning or changing the error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      fetchMock.mockImplementation(async () => new Response('{}', { status: 404 }))
      const client = createHttpClient({ baseUrl: '/api' })
      await expect(
        createDeliveryApi(client).findCloudContextForTask({ deviceId: 'device', taskId: 'task' })
      ).rejects.toMatchObject({ status: 404 })
      expect(warn).not.toHaveBeenCalled()
      await expect(client.get('/unavailable')).rejects.toMatchObject({ status: 404 })
      expect(warn).toHaveBeenCalledOnce()
    } finally {
      warn.mockRestore()
    }
  })

  test('can hold the background cloud context response in E2E mode', async () => {
    vi.stubEnv('VITE_WEWORK_E2E', 'true')
    try {
      const result = { loop_item: { id: 'issue' } }
      fetchMock.mockResolvedValue(new Response(JSON.stringify(result), { status: 200 }))
      const deliveries = createDeliveryApi(createHttpClient({ baseUrl: '/api' }))
      armRuntimeTransportGate({
        id: 'cloud-context',
        kind: 'response',
        name: 'runtime_tasks.cloud_context',
        where: [{ path: 'params.task_id', equals: 'task' }],
      })
      const delivered = vi.fn()
      const pending = deliveries
        .findCloudContextForTask({ deviceId: 'cloud', taskId: 'task' })
        .then(delivered)
      await vi.waitFor(() => {
        expect(readRuntimeTransportGate('cloud-context')?.value).toEqual({
          params: { device_id: 'cloud', task_id: 'task' },
          result,
        })
      })
      expect(delivered).not.toHaveBeenCalled()
      releaseRuntimeTransportGate('cloud-context')
      await pending
      expect(delivered).toHaveBeenCalledWith(result)
    } finally {
      resetRuntimeTransportGates()
      vi.unstubAllEnvs()
    }
  })

  test('replays a missing runner selection once without duplicate aliases', async () => {
    const selection = { execution_policy: { mode: 'project_pool' as const } }
    const unregister = registerRunnerSelectionHandler(async () => selection)
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 422,
        text: async () =>
          JSON.stringify({
            detail: {
              error_code: 'AUTOMATION_RUNNER_REQUIRED',
              message: 'Choose runner',
              runner_selection_request: {
                runtime: 'codex',
                execution_policy: { mode: 'user_select' },
                model_policy: { mode: 'user_select' },
                environments: [],
                automatic: true,
              },
            },
          }),
      })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ version: 2 }) })
    try {
      const result = await createHttpClient({ baseUrl: 'https://cloud.example/api' }).patch(
        '/automations/a',
        {
          version: 1,
          runnerSelection: null,
        }
      )
      expect(result).toEqual({ version: 2 })
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
        version: 1,
        runner_selection: selection,
      })
    } finally {
      unregister()
    }
  })

  test('reopens authorized choices once for a stale automation model, preserving the edit', async () => {
    const model = { runtime: 'codex' as const, provider: 'removed', model_id: 'same-name' }
    const input = { version: 4, enabled: true, name: 'Edited', runnerSelection: { model } }
    const selection = { model: { ...model, provider: 'replacement' } }
    const choose = vi.fn(async () => selection)
    const unregister = registerRunnerSelectionHandler(choose)
    const rejected = (error_code: string, request?: object) =>
      new Response(JSON.stringify({ detail: { error_code, runner_selection_request: request } }), {
        status: 422,
      })
    const choices = { automatic: true, environments: [{ id: '66' }] }
    fetchMock
      .mockResolvedValueOnce(rejected('RUNNER_MODEL_UNAVAILABLE'))
      .mockResolvedValueOnce(rejected('RUNNER_MODEL_REQUIRED', choices))
      .mockResolvedValueOnce(rejected('RUNNER_MODEL_UNAVAILABLE'))
      .mockResolvedValueOnce(rejected('RUNNER_ENVIRONMENT_UNAVAILABLE'))
    try {
      const api = createProjectAutomationApi(createHttpClient({ baseUrl: '/api' }))
      await expect(api.update('project', 'rule', input)).rejects.toMatchObject({
        errorCode: 'RUNNER_MODEL_UNAVAILABLE',
      })
      expect(choose).toHaveBeenCalledExactlyOnceWith(choices)
      expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([
        input,
        { ...input, runnerSelection: null },
        { version: 4, enabled: true, name: 'Edited', runner_selection: selection },
      ])
      await expect(api.update('project', 'rule', input)).rejects.toMatchObject({
        errorCode: 'RUNNER_ENVIRONMENT_UNAVAILABLE',
      })
      expect(fetchMock).toHaveBeenCalledTimes(4)
    } finally {
      unregister()
    }
  })

  test('replays failed-assignment recovery only after the user confirms the selection', async () => {
    const choose = vi.fn(async () => ({}))
    const unregister = registerRunnerSelectionHandler(choose)
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 422,
        text: async () =>
          JSON.stringify({
            detail: {
              error_code: 'ISSUE_RUNNER_CONFLICT',
              message: 'Bound runner differs',
              runner_selection_request: {
                runtime: 'codex',
                execution_policy: { mode: 'fixed', environment_id: '2' },
                model_policy: { mode: 'user_select' },
                environments: [],
                cloud_models: [],
                cloud_only: false,
                recovery_from_environment_id: '1',
              },
            },
          }),
      })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ version: 2 }) })
    try {
      await createHttpClient({ baseUrl: 'https://cloud.example/api' }).post('/assignments', {
        version: 1,
      })
      expect(choose).toHaveBeenCalledOnce()
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ version: 1 })
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
        version: 1,
        runner_selection: { recovery_from_environment_id: '1' },
      })
    } finally {
      unregister()
    }
  })

  test('cancelling recovery keeps the original routing rejection and never replays', async () => {
    const unregister = registerRunnerSelectionHandler(async () => {
      throw new Error('Cancelled')
    })
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 422,
      text: async () =>
        JSON.stringify({
          detail: {
            error_code: 'ISSUE_RUNNER_CONFLICT',
            message: 'Bound runner differs',
            runner_selection_request: {
              runtime: 'codex',
              execution_policy: { mode: 'fixed', environment_id: '2' },
              model_policy: { mode: 'user_select' },
              environments: [],
              cloud_models: [],
              cloud_only: false,
              recovery_from_environment_id: '1',
            },
          },
        }),
    })
    try {
      await expect(
        createHttpClient({ baseUrl: 'https://cloud.example/api' }).post('/assignments', {
          version: 1,
        })
      ).rejects.toMatchObject({ detail: { error_code: 'ISSUE_RUNNER_CONFLICT' } })
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally {
      unregister()
    }
  })

  test('cancels account-owned requests through the client lifetime signal', async () => {
    const controller = new AbortController()
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason))
        })
    )
    const client = createHttpClient({ baseUrl: '/api', signal: controller.signal })
    const pending = client.post('/plugins/installed/sync-device')
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })

    controller.abort()

    await rejected
    expect(fetchMock.mock.calls[0][1].signal).toBe(controller.signal)
  })

  test.each(['account', 'request'] as const)(
    'preserves %s cancellation when a request has both lifetime and view signals',
    async owner => {
      const account = new AbortController()
      const request = new AbortController()
      fetchMock.mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.throwIfAborted()
            init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
          })
      )
      const client = createHttpClient({ baseUrl: '/api', signal: account.signal })
      const pending = client.post('/runtime-work/transcript', {}, { signal: request.signal })
      const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      const active = owner === 'account' ? account : request
      const other = owner === 'account' ? request : account
      active.abort()
      await rejected
      expect(other.signal.aborted).toBe(false)
      expect(fetchMock.mock.calls[0][1].signal.reason).toBe(active.signal.reason)
    }
  )

  test('cancelling a view leaves another account-owned request usable', async () => {
    const account = new AbortController()
    const view = new AbortController()
    const completions: Array<(value: unknown) => void> = []
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((resolve, reject) => {
          completions.push(resolve)
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        })
    )
    const client = createHttpClient({ baseUrl: '/api', signal: account.signal })
    const read = client.post('/runtime-work/transcript', {}, { signal: view.signal })
    const readRejected = expect(read).rejects.toMatchObject({ name: 'AbortError' })
    const control = client.get('/runtime-work')
    view.abort()
    await readRejected
    expect(account.signal.aborted).toBe(false)
    completions[1]({ ok: true, status: 200, json: async () => ({ tasks: [] }) })
    await expect(control).resolves.toEqual({ tasks: [] })
  })

  test('a rejected credential submission cannot echo a secret into diagnostics', async () => {
    const marker = 'private-field-in-reflected-response'
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: marker }), { status: 409 })
      )
      const client = createHttpClient({ baseUrl: '/api', sensitive: true })
      await expect(client.put('/credentials', { value: marker })).rejects.toMatchObject({
        status: 409,
        message: 'HTTP 409',
        detail: undefined,
      })
      expect(JSON.stringify(warning.mock.calls)).not.toContain(marker)
    } finally {
      warning.mockRestore()
    }
  })

  test('adds auth token and parses json responses', async () => {
    localStorage.setItem('auth_token', 'token-1')
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    })

    const client = createHttpClient({ baseUrl: 'http://backend/api' })
    const result = await client.get<{ ok: boolean }>('/projects')

    expect(result).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledWith('http://backend/api/projects', {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-1',
        'X-Request-ID': expect.stringMatching(/^wework-http-/),
      },
    })
  })

  test('sends patch requests through the configured authenticated backend', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ version: 2 }),
    })

    const client = createHttpClient({
      baseUrl: 'https://cloud.example.com/api',
      getToken: () => 'cloud-token',
    })
    const result = await client.patch<{ version: number }>('/v1/loop-items/WEG-1', {
      version: 1,
      status: 'in_progress',
    })

    expect(result).toEqual({ version: 2 })
    expect(fetchMock).toHaveBeenCalledWith('https://cloud.example.com/api/v1/loop-items/WEG-1', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer cloud-token',
        'X-Request-ID': expect.stringMatching(/^wework-http-/),
      },
      body: JSON.stringify({ version: 1, status: 'in_progress' }),
    })
  })

  test('forwards idempotency headers on mutation requests', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ id: 82 }),
    })

    const client = createHttpClient({ baseUrl: '/api', getToken: () => 'cloud-token' })
    await client.post(
      '/plugins/publication-requests',
      { requestedVersion: '1.2.0' },
      { headers: { 'Idempotency-Key': 'publication-create-82' } }
    )

    expect(fetchMock).toHaveBeenCalledWith('/api/plugins/publication-requests', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer cloud-token',
        'Idempotency-Key': 'publication-create-82',
        'X-Request-ID': expect.stringMatching(/^wework-http-/),
      },
      body: JSON.stringify({ requestedVersion: '1.2.0' }),
    })
  })

  test('uses one cloud connection for devices and cloud projects', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ items: [], total: 0 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ items: [] }),
      })
    const client = createHttpClient({
      baseUrl: 'http://localhost:8000/api',
      getToken: () => 'cloud-token',
    })

    await createDeviceApi(client).listDevices()
    await createDeliveryApi(client).listCloudProjects()

    expect(fetchMock).toHaveBeenNthCalledWith(1, 'http://localhost:8000/api/devices', {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer cloud-token',
        'X-Request-ID': expect.stringMatching(/^wework-http-/),
      },
    })
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'http://localhost:8000/api/v1/cloud-projects', {
      method: 'GET',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer cloud-token',
        'X-Request-ID': expect.stringMatching(/^wework-http-/),
      },
    })
  })

  test('keeps concurrent reads of the same endpoint independent', async () => {
    localStorage.setItem('auth_token', 'token-1')
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ items: [1] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ items: [2] }),
      })

    const client = createHttpClient({ baseUrl: '/api' })
    const [firstResult, secondResult] = await Promise.all([
      client.get<{ items: number[] }>('/projects'),
      client.get<{ items: number[] }>('/projects'),
    ])

    expect(firstResult).toEqual({ items: [1] })
    expect(secondResult).toEqual({ items: [2] })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenCalledWith('/api/projects', {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-1',
        'X-Request-ID': expect.stringMatching(/^wework-http-/),
      },
    })
  })

  test('preserves headers on concurrent reads of the same endpoint', async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ language: new Headers(init.headers).get('Accept-Language') }),
    }))
    const client = createHttpClient({ baseUrl: '/api' })

    const results = await Promise.all([
      client.get('/projects', { headers: { 'Accept-Language': 'zh-CN' } }),
      client.get('/projects', { headers: { 'Accept-Language': 'en' } }),
    ])

    expect(results).toEqual([{ language: 'zh-CN' }, { language: 'en' }])
  })

  test('fetches a new response for each sequential read', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ count: 1 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ count: 2 }),
      })

    const client = createHttpClient({ baseUrl: '/api' })

    await expect(client.get<{ count: number }>('/devices')).resolves.toEqual({ count: 1 })
    await expect(client.get<{ count: number }>('/devices')).resolves.toEqual({ count: 2 })

    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  test('logs a correlated diagnostic when a request remains pending', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let resolveResponse: ((response: Response) => void) | undefined
    fetchMock.mockReturnValueOnce(
      new Promise<Response>(resolve => {
        resolveResponse = resolve
      })
    )

    try {
      const client = createHttpClient({ baseUrl: 'https://cloud.example.com/api' })
      const request = client.get('/devices')

      await vi.advanceTimersByTimeAsync(5000)

      expect(warn).toHaveBeenCalledWith(
        '[Wework] HTTP GET /devices is still pending after 5000ms.',
        expect.objectContaining({
          request_id: expect.stringMatching(/^wework-http-/),
          phase: 'waiting_for_response',
          endpoint: '/devices',
          transport: 'fetch',
        })
      )

      resolveResponse?.({
        ok: true,
        status: 200,
        headers: new Headers({ 'X-Request-ID': 'backend-request-1' }),
        json: async () => ({ items: [] }),
      } as Response)
      await request

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('completed slowly'),
        expect.objectContaining({
          backend_request_id: 'backend-request-1',
          phase: 'response_received',
          status: 200,
        })
      )
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  test('logs transport error details without logging the authorization token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      fetchMock.mockRejectedValueOnce(new TypeError('Load failed'))
      const client = createHttpClient({
        baseUrl: 'https://cloud.example.com/api',
        getToken: () => 'secret-cloud-token',
      })

      await expect(client.get('/devices')).rejects.toThrow('Load failed')

      const serializedCalls = JSON.stringify(warn.mock.calls)
      expect(serializedCalls).toContain('Load failed')
      expect(serializedCalls).toContain('"phase":"transport"')
      expect(serializedCalls).not.toContain('secret-cloud-token')
    } finally {
      warn.mockRestore()
    }
  })

  test('keeps a workbench session identifier out of HTTP diagnostics', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 403 }))
      const client = createHttpClient({ baseUrl: '/api' })
      const path = '/v1/workbench-sessions/private-session-id/operations'
      await expect(client.requestJson(path, { method: 'POST' })).rejects.toMatchObject({
        status: 403,
      })
      expect(fetchMock.mock.calls[0][0]).toBe('/api' + path)
      const logs = JSON.stringify([debug.mock.calls, warn.mock.calls])
      expect(logs).toContain('/workbench-sessions/:session/operations')
      expect(logs).not.toContain('private-session-id')
    } finally {
      debug.mockRestore()
      warn.mockRestore()
    }
  })

  test('uses the diagnostic lifecycle for blob requests', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 502,
      headers: new Headers({ 'X-Request-ID': 'backend-blob-request' }),
      text: async () => 'blob service unavailable',
    })

    try {
      const client = createHttpClient({
        baseUrl: 'https://cloud.example.com/api',
        getToken: () => 'secret-cloud-token',
      })

      await expect(client.getBlob('/attachments/1')).rejects.toMatchObject({
        status: 502,
        message: 'blob service unavailable',
      })

      expect(warn).toHaveBeenCalledWith(
        '[Wework] HTTP GET /attachments/1 returned 502.',
        expect.objectContaining({
          phase: 'http_error',
          backend_request_id: 'backend-blob-request',
        })
      )
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-cloud-token')
    } finally {
      warn.mockRestore()
    }
  })

  test('restores blob type from response headers', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'image/png' }),
      blob: async () => new Blob(['image']),
    })
    const client = createHttpClient({ baseUrl: 'https://cloud.example.com/api' })

    const blob = await client.getBlob('/attachments/1/download')

    expect(blob.type).toBe('image/png')
    await expect(blob.text()).resolves.toBe('image')
  })

  test('throws ApiError with parsed detail message', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      text: async () => JSON.stringify({ detail: 'backend exploded' }),
    })

    const client = createHttpClient({ baseUrl: '/api' })

    await expect(client.get('/tasks')).rejects.toMatchObject<ApiError>({
      message: 'backend exploded',
      status: 500,
    })
  })

  test('preserves structured error details and codes', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      text: async () =>
        JSON.stringify({
          detail: {
            code: 'TURN_FILE_CHANGES_CONFLICT',
            message: 'Patch does not apply',
            file_changes: { status: 'conflicted' },
          },
        }),
    })

    const client = createHttpClient({ baseUrl: '/api' })

    await expect(client.post('/subtasks/9/file-changes/revert')).rejects.toMatchObject({
      message: 'Patch does not apply',
      status: 409,
      errorCode: 'TURN_FILE_CHANGES_CONFLICT',
      detail: {
        file_changes: { status: 'conflicted' },
      },
    })
  })

  test('parses nested external service errors', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 502,
      text: async () =>
        JSON.stringify({
          error: {
            code: 'site_publish_failed',
            message: 'CDN failed',
          },
        }),
    })

    const client = createHttpClient({ baseUrl: 'https://sites.example.com' })

    await expect(client.post('/api/sites/site-1/publish')).rejects.toMatchObject<ApiError>({
      message: 'CDN failed',
      status: 502,
      errorCode: 'site_publish_failed',
      detail: {
        code: 'site_publish_failed',
        message: 'CDN failed',
      },
    })
  })

  test('posts FormData without forcing a json content type', async () => {
    localStorage.setItem('auth_token', 'token-1')
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    })

    const formData = new FormData()
    formData.append('file', new File(['zip'], 'plugin.zip'))
    const client = createHttpClient({ baseUrl: '/api' })

    await client.post('/plugins/upload', formData)

    expect(fetchMock).toHaveBeenCalledWith('/api/plugins/upload', {
      method: 'POST',
      body: formData,
      headers: {
        Authorization: 'Bearer token-1',
        'X-Request-ID': expect.stringMatching(/^wework-http-/),
      },
    })
  })

  test('clears token and redirects to login on 401', async () => {
    localStorage.setItem('auth_token', 'token-1')
    window.history.pushState({}, '', '/current?x=1')
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ detail: 'Unauthorized' }),
    })

    const client = createHttpClient({ baseUrl: '/api' })

    await expect(client.get('/users/me')).rejects.toMatchObject<ApiError>({
      status: 401,
    })
    expect(localStorage.getItem('auth_token')).toBeNull()
    expect(sessionStorage.getItem('postLoginRedirectPath')).toBe('/current?x=1')
    expect(window.location.pathname).toBe('/login')
  })

  test('can disable login redirects for anonymous 401 handshakes', async () => {
    localStorage.setItem('auth_token', 'token-1')
    window.history.pushState({}, '', '/login')
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ detail: 'Unauthorized' }),
    })

    const client = createHttpClient({ baseUrl: '/api' })

    await expect(
      client.get('/users/me', { redirectOnUnauthorized: false })
    ).rejects.toMatchObject<ApiError>({
      status: 401,
    })
    expect(localStorage.getItem('auth_token')).toBe('token-1')
    expect(sessionStorage.getItem('postLoginRedirectPath')).toBeNull()
    expect(window.location.pathname).toBe('/login')
  })
})
