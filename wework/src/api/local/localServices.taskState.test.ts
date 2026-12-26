import { expect, test, vi } from 'vitest'
import { createRuntimeWorkApiFromIpc } from './localServices'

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

test('sendRuntimeMessage builds executionRequest for handoffTarget runtime with newSession=true', async () => {
  const request = vi.fn(async (method: string) => {
    if (method === 'runtime.tasks.send') {
      return { success: true, accepted: true }
    }
    return { success: true }
  })
  const api = createRuntimeWorkApiFromIpc(request, async () => 'device')
  await api.sendRuntimeMessage({
    address: {
      deviceId: 'device',
      taskId: 'task-1',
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
        modelType: 'local',
        options: {},
      },
      modelLabel: 'Claude Code · claude-sonnet',
      reason: 'provider_switch',
    },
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
