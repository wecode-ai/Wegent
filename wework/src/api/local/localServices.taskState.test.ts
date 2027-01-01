import { expect, onTestFinished, test, vi } from 'vitest'
import { DSH_BACKGROUND_CONCURRENCY, scheduleDshRequest } from '@/api/dsh/backgroundRequests'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import { createRuntimeWorkApiFromIpc } from './localServices'

test('confirms a created task while passive inventory reads wait behind workspace probes', async () => {
  const api = createRuntimeWorkApiFromIpc(requestLocalExecutor, async () => 'device')
  const fetch = vi.fn(async () => Response.json({ ok: true, result: { workspaces: [] } }))
  vi.stubGlobal('fetch', fetch)
  onTestFinished(() => vi.unstubAllGlobals())
  let release!: () => void
  const held = new Promise<void>(resolve => (release = resolve))
  const probes = Array.from({ length: DSH_BACKGROUND_CONCURRENCY }, () =>
    scheduleDshRequest('background', () => held)
  )
  const passive = api.listRuntimeWork({ pendingOnly: true })
  const confirmation = api.listRuntimeWork({ priority: 'foreground' })
  try {
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    await expect(confirmation).resolves.toMatchObject({ totalTasks: 0 })
  } finally {
    release()
    await Promise.all([...probes, passive, confirmation])
  }
  expect(fetch).toHaveBeenCalledTimes(2)
})

test.each([true, false, undefined])(
  'preserves the lightweight pending Issue hint without inventing false (%s)',
  async hint => {
    const request = vi.fn().mockResolvedValue({
      success: true,
      workspaces: [],
      ...(hint !== undefined ? { localIssueQuestionsPending: hint } : {}),
    })
    const api = createRuntimeWorkApiFromIpc(request, async () => 'device')
    const result = await api.listRuntimeWork({ pendingOnly: true, preferCached: true })
    expect(result.localIssueQuestionsPending).toBe(hint)
    expect(Object.hasOwn(result, 'localIssueQuestionsPending')).toBe(hint !== undefined)
    expect(request).toHaveBeenCalledExactlyOnceWith(
      'runtime.tasks.list',
      { pendingOnly: true, preferCached: true },
      'device'
    )
  }
)

test('reads authoritative task state without loading history or preparing a model', async () => {
  const task = {
    taskId: 'task',
    title: 'Completed task',
    runtime: 'codex',
    workspacePath: '/workspace',
    running: false,
    status: 'done',
    executionState: { revision: '42', phase: 'idle', turnId: null, latestTurnId: 'turn' },
  }
  const request = vi.fn().mockResolvedValue({ success: true, task })
  const api = createRuntimeWorkApiFromIpc(request, async () => 'device')
  const controller = new AbortController()
  const address = { deviceId: 'device', taskId: 'task', workspacePath: '/workspace' }
  await expect(api.getRuntimeTask(address, { signal: controller.signal })).resolves.toMatchObject(
    task
  )
  expect(request).toHaveBeenCalledExactlyOnceWith('runtime.tasks.get', address, 'device', {
    signal: controller.signal,
  })
})

test('does not bypass project authorization with the owner task lookup', async () => {
  const request = vi.fn()
  const api = createRuntimeWorkApiFromIpc(request, async () => 'device')
  await expect(
    api.getRuntimeTask({
      deviceId: 'device',
      taskId: 'task',
      projectSession: { projectId: 'project', issueId: 'issue' },
    })
  ).resolves.toBeNull()
  expect(request).not.toHaveBeenCalled()
})

test('keeps a failed task lookup distinct from a completed execution', async () => {
  const request = vi
    .fn()
    .mockResolvedValue({ success: false, error: 'Task is no longer available' })
  const api = createRuntimeWorkApiFromIpc(request, async () => 'device')
  await expect(api.getRuntimeTask({ deviceId: 'device', taskId: 'missing' })).rejects.toThrow(
    'Task is no longer available'
  )
})

test('only a handoff-aware executor can address the task and confirm the new session', async () => {
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'runtime.tasks.send') {
      const address = params?.address as Record<string, unknown>
      // Both legacy send handlers resolve these four keys before queueing any turn.
      expect(params?.taskId ?? params?.task_id ?? address.taskId ?? address.task_id).toBeUndefined()
      return {
        accepted: true,
        taskId: params?.handoffTaskId,
        handoffSegmentId: 'seg-1',
        runtime: 'claude_code',
      }
    }
    return { success: true }
  })
  const api = createRuntimeWorkApiFromIpc(request, async () => 'device')
  const input = {
    task_id: 'legacy-alias',
    address: {
      deviceId: 'device',
      taskId: 'task-1',
      task_id: 'legacy-alias',
      runtime: 'codex',
      workspacePath: '/workspace',
    },
    message: 'Review this plan with Claude',
    handoffTarget: {
      expectedSegmentId: 'seg-0',
      runtime: 'claude_code',
      runtimeExecutablePath: 'custom-claude',
      runtimePermissionMode: 'plan',
      modelSelection: {
        modelName: 'claude-sonnet',
        modelType: 'runtime',
        options: {},
      },
      modelLabel: 'Claude Code · claude-sonnet',
      reason: 'provider_switch',
    },
  } as const
  await expect(api.sendRuntimeMessage(input)).resolves.toMatchObject({
    accepted: true,
    taskId: 'task-1',
    handoffSegmentId: 'seg-1',
  })

  const sendCall = request.mock.calls.find(([method]) => method === 'runtime.tasks.send')
  expect(sendCall).toBeDefined()
  const payload = sendCall?.[1] as Record<string, unknown>
  expect(payload.handoffTarget).toMatchObject({
    expectedSegmentId: 'seg-0',
    runtime: 'claude_code',
  })
  expect(payload.executionRequest).toMatchObject({
    new_session: true,
    runtime_executable_path: 'custom-claude',
    claude_permission_mode: 'plan',
    bot: [expect.objectContaining({ shell_type: 'ClaudeCode' })],
  })
  expect(input.address.taskId).toBe('task-1')
  expect(payload.address).toMatchObject({ runtime: 'codex' })
})

test('refuses unconfirmed handoffs and never retries as ordinary sends', async () => {
  const input = {
    address: { deviceId: 'device', taskId: 'task-1', runtime: 'codex' },
    message: 'Continue',
    handoffTarget: { runtime: 'claude_code' },
  }
  const ordinary = { accepted: true, taskId: input.address.taskId, runtime: 'codex' }
  const request = vi.fn(async (method: string) =>
    method === 'runtime.tasks.send' ? ordinary : { success: true }
  )
  const api = createRuntimeWorkApiFromIpc(request, async () => 'device')
  await expect(api.sendRuntimeMessage(input)).resolves.toMatchObject({
    accepted: false,
    code: 'command_recovery_required',
  })
  await expect(api.interruptAndSendRuntimeMessage(input)).resolves.toMatchObject({
    accepted: false,
  })
  await expect(api.rollbackRuntimeTask(input)).resolves.toMatchObject({ accepted: false })
  expect(
    request.mock.calls
      .map(([method]) => method)
      .filter(method => method.startsWith('runtime.tasks.'))
  ).toEqual(['runtime.tasks.send'])
})

test('lists and retries handoff segments through local RPC methods', async () => {
  const request = vi.fn(async (method: string) => {
    if (method === 'runtime.tasks.handoff.segments') {
      return { success: true, taskId: 'task-1', activeSegmentId: 'seg-1', segments: [] }
    }
    if (method === 'runtime.tasks.handoff.retry') {
      return { success: true, accepted: true }
    }
    return { success: true }
  })
  const api = createRuntimeWorkApiFromIpc(request, async () => 'device')
  const address = { deviceId: 'device', taskId: 'task-1', runtime: 'claude_code' as const }

  await expect(api.listHandoffSegments!(address)).resolves.toMatchObject({
    success: true,
    activeSegmentId: 'seg-1',
  })
  await api.listHandoffSegments!(address, { segmentSeqs: [0, 23] })
  expect(request).toHaveBeenCalledWith(
    'runtime.tasks.handoff.segments',
    { taskId: 'task-1', address, segmentSeqs: [0, 23] },
    'device'
  )
  await api.listHandoffSegments!(address, { activeOnly: true })
  expect(request).toHaveBeenCalledWith(
    'runtime.tasks.handoff.segments',
    { taskId: 'task-1', address, activeOnly: true },
    'device'
  )
  await expect(
    api.retryHandoffSegment!({
      address,
      segmentId: 'seg-1',
      expectedFirstTurnId: 'failed-turn',
      message: 'Retry turn',
    })
  ).resolves.toMatchObject({ success: true })
  expect(request).toHaveBeenCalledWith(
    'runtime.tasks.handoff.segments',
    { taskId: 'task-1', address },
    'device'
  )
  expect(request).toHaveBeenCalledWith(
    'runtime.tasks.handoff.retry',
    expect.objectContaining({
      taskId: 'task-1',
      address,
      segmentId: 'seg-1',
      expectedFirstTurnId: 'failed-turn',
      message: 'Retry turn',
      executionRequest: expect.objectContaining({
        new_session: true,
        bot: [expect.objectContaining({ shell_type: 'ClaudeCode' })],
      }),
    }),
    'device'
  )
})
