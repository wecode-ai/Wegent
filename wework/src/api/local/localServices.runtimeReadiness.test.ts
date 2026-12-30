import {
  registerRunnerSelectionHandler,
  type RunnerSelectionRequest,
} from '@wegent/collaboration/runner-selection'
import { createAssignmentRouting } from './assignmentRouting'
import { createDefaultLocalModelCatalogEntry } from '@/features/model-settings/localModelCatalog'
import {
  clearLocalModelConfigs,
  LOCAL_MODEL_SETTINGS_STORAGE_KEY,
  saveLocalModelConfig,
} from '@/features/model-settings/localModelSettings'
import { getLocalRuntimeSourceIdentity } from '@/lib/local-runtime-sidebar-identity'
import { modelSelectionKey } from '@/lib/model-ui'
import { controlSupervisor } from '@/features/workbench/controlSupervisor'
import type { ProjectControlInput } from '@/features/workbench/projectSource'
import { selectedModelExecutionFields } from '@/features/workbench/runtimeModelSelection'
import type { UnifiedModel } from '@/types/api'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import {
  createLocalAppServices,
  createRuntimeWorkApiFromIpc,
  resetLocalRuntimeChatStreamsForTests,
} from './localServices'

const status = {
  running: true,
  ready: true,
  deviceId: 'local-device',
  runtimeInstanceId: 'local-runtime',
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe('local transcript startup ordering', () => {
  test('skips reply prediction for sessions without native prediction support', async () => {
    const request = vi.fn()
    const services = createLocalAppServices({
      available: async () => status,
      request,
      subscribe: vi.fn(),
    })
    for (const input of [
      {
        address: { deviceId: status.deviceId, taskId: 'acp-task', runtime: 'acp' },
        modelSelection: { modelType: 'user' as const, modelName: 'model-without-a-cloud-gateway' },
      },
      {
        address: {
          deviceId: status.deviceId,
          taskId: 'opencode-task',
          runtime: 'acp',
          runtimeHandle: { providerInstanceId: 'acp-opencode' },
        },
      },
      {
        address: {
          deviceId: status.deviceId,
          taskId: 'managed-agy-task',
          runtime: 'acp',
          runtimeHandle: {
            providerInstanceId: 'antigravity',
            providerRevision: 'antigravity-wework-v1',
          },
        },
        modelSelection: {
          modelType: 'public' as const,
          modelName: 'acp:["antigravity","managed"]',
          options: { providerInstanceId: 'antigravity', weworkAntigravityModel: 'shared-model' },
        },
      },
    ]) {
      await expect(services.replyPredictionApi!.predict(input)).resolves.toEqual({
        suggestion: null,
      })
    }
    expect(request).not.toHaveBeenCalled()
  })

  test('direct supervisor control distinguishes same-name models on the same provider by runtime', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const claude: UnifiedModel = {
      name: 'review',
      type: 'runtime',
      runtime: { family: 'claude_code', provider: 'shared' },
    }
    const codex: UnifiedModel = {
      ...claude,
      runtime: { family: 'codex', provider: 'shared' },
      config: { weworkModelKind: 'codex-provider' },
    }
    const input = {
      state: { devices: [{ device_id: status.deviceId, device_type: 'local', status: 'online' }] },
      services: {
        runtimeWorkApi: createRuntimeWorkApiFromIpc(request, async () => status.deviceId),
        modelApi: { listModels: async () => ({ data: [codex, claude] }) },
      },
    } as unknown as ProjectControlInput
    const binding = {
      taskId: 'task',
      runtime: 'codex',
      threadId: 'thread',
      sessionId: 'thread',
      workspacePath: 'workspace',
    }
    const expiresAt = Date.now() + 60_000
    const configure = (model: string) =>
      controlSupervisor(
        {
          target: binding.taskId,
          patch: {
            binding,
            runNow: false,
            mode: 'suggest',
            model,
            instructions: null,
            intervalSeconds: 60,
          },
        },
        () => input,
        async () => {},
        expiresAt
      )
    await expect(configure(claude.name)).rejects.toThrow('Select one available supervisor model')
    await expect(configure('["runtime","review","shared"]')).rejects.toThrow(
      'Select one available supervisor model'
    )
    expect(request).not.toHaveBeenCalled()
    await configure(modelSelectionKey(claude))
    expect(request).toHaveBeenCalledExactlyOnceWith(
      'runtime.tasks.supervisor.set',
      expect.objectContaining({
        mode: 'suggest',
        expectedSupervisorTarget: { ...binding, expiresAt },
        modelConfig: expect.objectContaining({ runtime: 'claude_code', model_id: claude.name }),
      }),
      status.deviceId
    )
  })

  test.each(['antigravity', 'antigravity_app'])(
    'sends reply prediction for native %s sessions without preparing Codex',
    async providerInstanceId => {
      const ensure = vi.fn().mockRejectedValue(new Error('Codex executable is unavailable'))
      const request = vi.fn().mockResolvedValue({ suggestion: '继续检查' })
      const services = createLocalAppServices({
        available: async () => status,
        ensure,
        request,
        subscribe: vi.fn(),
      })

      await expect(
        services.replyPredictionApi!.predict({
          address: {
            deviceId: status.deviceId,
            taskId: `${providerInstanceId}-task`,
            runtime: 'acp',
            runtimeHandle: { providerInstanceId, providerRevision: 'native-rev' },
          },
          latestTurnId: 'turn-1',
          modelSelection: {
            modelType: 'runtime',
            modelName: `acp:["${providerInstanceId}","gemini-4-neon"]`,
            options: { providerInstanceId, nativeModelId: 'gemini-4-neon' },
          },
        })
      ).resolves.toEqual({ suggestion: '继续检查' })

      expect(ensure).not.toHaveBeenCalled()
      expect(request).toHaveBeenCalledExactlyOnceWith(
        'runtime.text.predict_reply',
        expect.objectContaining({
          deviceId: status.deviceId,
          taskId: `${providerInstanceId}-task`,
          latestTurnId: 'turn-1',
          requestId: expect.stringMatching(/^reply-prediction-/),
        })
      )
      expect(request.mock.calls[0]?.[1]).not.toHaveProperty('modelConfig')
    }
  )

  test('configures a supervisor with a local API model without preparing Codex', async () => {
    const config = saveLocalModelConfig({
      id: 'supervisor-api',
      modelId: 'review',
      displayName: 'Review',
      apiFormat: 'anthropic-messages',
      baseUrl: 'https://review.example.test',
      enabled: true,
    })
    expect(config.catalogReady).toBe(false)
    const ensure = vi.fn().mockRejectedValue(new Error('Codex executable is unavailable'))
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const api = createLocalAppServices({
      available: async () => status,
      ensure,
      request,
      subscribe: vi.fn(),
    }).runtimeWorkApi!
    const input = {
      address: { deviceId: status.deviceId, taskId: 'native-task', runtime: 'acp' },
      mode: 'suggest' as const,
      triggerMode: 'manual' as const,
      modelSelection: { modelName: 'local-model:supervisor-api', modelType: 'runtime' as const },
      intervalSeconds: 30,
    }

    await api.setRuntimeSupervisor(input)
    expect(request).toHaveBeenCalledExactlyOnceWith(
      'runtime.tasks.supervisor.set',
      expect.objectContaining({
        mode: 'v2_suggest',
        triggerMode: 'manual',
        modelConfig: expect.objectContaining({
          model_id: 'review',
          wework_model_kind: 'model-interface',
          upstream_api_format: 'anthropic-messages',
        }),
      })
    )
    await expect(
      api.setRuntimeSupervisor({
        ...input,
        modelSelection: {
          modelName: 'acp:["agent","review"]',
          modelType: 'runtime',
          options: { providerInstanceId: 'agent' },
        },
      })
    ).rejects.toThrow()
    expect(ensure).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)

    request.mockClear()
    await api.createRuntimeTask({
      runtime: 'acp',
      deviceId: status.deviceId,
      taskId: 'new-native-task',
      workspacePath: '/tmp/native-workspace',
      message: 'Start with supervision',
      modelId: 'acp:["agent","review"]',
      modelType: 'runtime',
      providerInstanceId: 'agent',
      modelOptions: { providerInstanceId: 'agent', nativeModelId: 'review' },
      initialSupervisor: {
        mode: 'auto',
        triggerMode: input.triggerMode,
        modelSelection: input.modelSelection,
        intervalSeconds: input.intervalSeconds,
      },
    })
    expect(request).toHaveBeenCalledExactlyOnceWith(
      'runtime.tasks.create',
      expect.objectContaining({
        runtime: 'acp',
        providerInstanceId: 'agent',
        initialSupervisor: expect.objectContaining({
          mode: 'v2_auto',
          triggerMode: 'manual',
          modelSelection: input.modelSelection,
          modelConfig: expect.objectContaining({
            model_id: 'review',
            upstream_api_format: 'anthropic-messages',
          }),
        }),
      })
    )
    expect(ensure).not.toHaveBeenCalled()
  })

  test('sends native history actions to Executor without preparing a Codex model', async () => {
    const response = { accepted: false, code: 'unsupported_runtime' }
    const request = vi.fn().mockResolvedValue(response)
    const ensure = vi.fn().mockRejectedValue(new Error('Codex executable is unavailable'))
    const services = createLocalAppServices({
      available: async () => status,
      ensure,
      request,
      subscribe: vi.fn(),
    })
    const api = services.runtimeWorkApi!
    const address = { deviceId: status.deviceId, taskId: 'native-task', runtime: 'acp' }
    const modelSelection = { modelType: 'runtime', modelName: 'native-model' }

    await expect(api.compactRuntimeTask({ address, modelSelection })).resolves.toBe(response)
    await expect(
      api.rollbackRuntimeTask({
        address,
        message: 'Edit',
        messageId: 'old',
        modelId: 'native-model',
      })
    ).resolves.toBe(response)
    await expect(
      api.forkRuntimeTask({
        source: address,
        target: { deviceId: status.deviceId, workspacePath: '/workspace/branch' },
        lastTurnId: 'completed-turn',
        modelSelection,
      })
    ).resolves.toBe(response)

    expect(ensure).not.toHaveBeenCalled()
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      'runtime.tasks.compact',
      'runtime.tasks.rollback',
      'runtime.tasks.fork_at_turn',
    ])
    for (const [, payload] of request.mock.calls) {
      expect(payload).toMatchObject({ taskId: address.taskId })
      expect(payload).not.toHaveProperty('modelConfig')
      expect(payload).not.toHaveProperty('executionRequest')
    }
  })

  test('loads the native model catalog without requesting Codex when its binary is unavailable', async () => {
    const request = vi.fn().mockResolvedValue({
      models: [
        {
          runtime: 'acp',
          provider: 'agent',
          model_id: 'native',
          local_model_id: 'native',
          label: 'Native model',
          account_label: 'Agent',
          is_default: false,
        },
      ],
    })
    const services = createLocalAppServices({
      available: async () => ({
        ...status,
        runtimeFeatures: { schemaVersion: 4, codexAvailable: false },
      }),
      request,
      subscribe: vi.fn(),
    })
    expect((await services.modelApi.listModels()).data).toEqual([
      expect.objectContaining({
        displayName: 'Native model',
        runtime: { family: 'acp', provider: 'agent' },
      }),
    ])
    expect(request).toHaveBeenCalledExactlyOnceWith('runtime.runner.catalog', {
      includeCodex: false,
    })
  })

  test('uses real runner inventory and preserves authoritative live runtime changes', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ models: [], runtimes: ['acp'] })
      .mockResolvedValueOnce({ models: [], runtimes: [] })
      .mockResolvedValueOnce({ runtimes: ['acp'] })
      .mockResolvedValueOnce({ runtimes: [] })
    const services = createLocalAppServices({
      available: async () => status,
      ensure: async () => status,
      request,
      subscribe: vi.fn(),
    })
    const agents = services.localProjectChatAgentApi!
    const [environment] = await agents.listEnvironments()
    expect(environment).toMatchObject({ id: status.deviceId, models: [], runtimes: ['acp'] })
    await expect(agents.listNativeModels(environment)).resolves.toEqual({
      models: [],
      runtimes: [],
      catalog_error: null,
    })
    await expect(agents.listAvailableRuntimes()).resolves.toEqual(['acp'])
    await expect(agents.listAvailableRuntimes()).resolves.toEqual([])
    expect(request.mock.calls).toEqual([
      ['runtime.runner.catalog', { inventoryOnly: true }],
      ['runtime.runner.catalog', undefined],
      ['runtime.runner.catalog', { runtimesOnly: true }],
      ['runtime.runner.catalog', { runtimesOnly: true }],
    ])
  })

  test('cancelling a group selection cancels every pending policy but not a new assignment', async () => {
    const request: RunnerSelectionRequest = {
      runtime: 'codex',
      execution_policy: { mode: 'user_select' },
      model_policy: { mode: 'user_select' },
      cloud_only: false,
      environments: [],
      cloud_models: [],
    }
    const cancelled = new Error('Cancelled')
    const choose = vi.fn().mockRejectedValueOnce(cancelled).mockResolvedValue({})
    const unregister = registerRunnerSelectionHandler(choose)
    try {
      const group = createAssignmentRouting(async () => [])
      const pending = await Promise.allSettled([
        group.select(request),
        group.select({ ...request }),
        group.select({ ...request, runtime: 'claude_code' }),
      ])
      expect(pending).toEqual(Array(3).fill({ status: 'rejected', reason: cancelled }))
      expect(choose).toHaveBeenCalledOnce()
      const next = createAssignmentRouting(async () => [])
      await expect(next.select(request)).resolves.toEqual({})
    } finally {
      unregister()
    }
  })

  test('recognizes only local project runners before the first directory preparation', async () => {
    const request = vi.fn(async (method: string, input?: { project_id: string }) => {
      if (method === 'runtime.runner.catalog') return { models: [], runtimes: ['codex'] }
      if (method === 'projects.get' && input?.project_id === 'local-project')
        return { id: input.project_id, metadata: {} }
      if (method === 'projects.get' && input?.project_id === 'cloud-project')
        return { id: input.project_id, metadata: { project_store: 'backend' } }
      throw new Error('Project was not found')
    })
    const agents = createLocalAppServices({
      available: async () => status,
      request,
      subscribe: vi.fn(),
    }).localProjectChatAgentApi!

    await expect(agents.listRunnerEnvironments('local-project')).resolves.toMatchObject([
      { id: status.deviceId, project_authorized: true },
    ])
    await expect(agents.listEnvironments()).resolves.toMatchObject([{ project_authorized: false }])
    await expect(agents.listRunnerEnvironments('cloud-project')).rejects.toThrow(
      'Project was not found'
    )
    await expect(agents.listRunnerEnvironments('missing')).rejects.toThrow('Project was not found')
  })

  test('uses the stateless gateway for cloud text without starting Codex', async () => {
    const ensure = vi.fn().mockRejectedValue(new Error('Codex executable is unavailable'))
    const request = vi.fn().mockResolvedValue({ content: 'feature/device-routing' })
    const services = createLocalAppServices({
      available: async () => status,
      ensure,
      request,
      subscribe: vi.fn(),
      cloudModelGateway: {
        baseUrl: 'https://gateway.example.test/api/runtime-work/llm-responses-proxy',
        apiKey: 'test-token',
      },
    })

    await expect(
      services.branchNameApi!.generateBranchName({
        sourceText: 'Update device routing',
        modelId: 'shared-model',
        modelType: 'public',
        modelOptions: {
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
        },
      })
    ).resolves.toBe('feature/device-routing')
    expect(ensure).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledExactlyOnceWith(
      'runtime.text.generate',
      expect.objectContaining({
        executionRequest: expect.objectContaining({
          enable_tools: false,
          model_config: expect.objectContaining({ model_id: 'shared-model' }),
        }),
      })
    )
  })

  test.each(['openai-chat-completions', 'anthropic-messages'])(
    'passes a cloud %s JSON schema through without preparing Codex',
    async apiFormat => {
      const ensure = vi.fn().mockRejectedValue(new Error('Codex executable is unavailable'))
      const request = vi.fn().mockResolvedValue({ content: '{"name":"Workspace"}' })
      const services = createLocalAppServices({
        available: async () => status,
        ensure,
        request,
        subscribe: vi.fn(),
        cloudModelGateway: {
          baseUrl: 'https://gateway.example.test/api/runtime-work/llm-responses-proxy',
          apiKey: 'test-token',
        },
      })
      const outputSchema = {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
      }

      await expect(
        services.textGenerationApi!.generateText({
          prompt: 'Generate a workspace name',
          modelId: 'shared-model',
          modelType: 'group',
          modelOptions: {
            weworkCloudModelNamespace: 'workspace',
            weworkCloudModelResourceUserId: '10',
            weworkCloudModelUpstreamApiFormat: apiFormat,
          },
          outputSchema,
        })
      ).resolves.toBe('{"name":"Workspace"}')
      expect(ensure).not.toHaveBeenCalled()
      expect(request).toHaveBeenCalledExactlyOnceWith(
        'runtime.text.generate',
        expect.objectContaining({
          executionRequest: expect.objectContaining({
            output_schema: outputSchema,
            enable_tools: false,
            model_config: expect.objectContaining({
              model_id: 'shared-model',
              upstream_api_format: apiFormat,
            }),
          }),
        })
      )
    }
  )

  test('rejects a Claude native model before preparing the Codex catalog', async () => {
    const ensure = vi.fn()
    const request = vi.fn()
    const services = createLocalAppServices({
      available: async () => status,
      ensure,
      request,
      subscribe: vi.fn(),
    })
    // A configured native alias can also be the name of a Codex model.
    const selection = selectedModelExecutionFields(
      {
        name: 'gpt-5.6-sol',
        type: 'runtime',
        runtime: { family: 'claude_code', provider: 'anthropic' },
      },
      {}
    )

    await expect(
      services.textGenerationApi!.generateText({ prompt: 'Generate a title', ...selection })
    ).rejects.toThrow()
    expect(ensure).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  test('preserves advertised event support when adding worktree capabilities', async () => {
    const runtimeFeatures = { schemaVersion: 4, connectionEvents: { protocolVersion: 1 } }
    const ready = { ...status, runtimeFeatures }
    const services = createLocalAppServices({
      subscribe: vi.fn().mockResolvedValue(vi.fn()),
      available: async () => ready,
      ensure: async () => ready,
      request: vi.fn().mockResolvedValue({ runtimeWorktrees: { version: 1, managed: true } }),
    })
    const devices = await services.deviceApi!.listDevices()
    expect(devices[0].runtime_features).toMatchObject({
      ...runtimeFeatures,
      worktrees: { version: 1, managed: true },
    })
  })

  beforeEach(() => {
    localStorage.clear()
    clearLocalModelConfigs()
    resetLocalRuntimeChatStreamsForTests()
  })

  test('logs transcript identities and lifecycle only when debugging is enabled', async () => {
    const response = {
      threadId: 'thread',
      running: true,
      messages: [{ content: 'PRIVATE_MESSAGE' }],
      turns: [
        {
          id: 'turn',
          status: 'cancelled',
          clientUserMessageId: 'user',
          error: 'PRIVATE_ERROR',
          items: [
            {
              id: 'item',
              type: 'assistant_text',
              content: 'PRIVATE_CONTENT',
              credentials: 'PRIVATE_CREDENTIALS',
            },
          ],
        },
      ],
    }
    const services = createLocalAppServices({
      subscribe: vi.fn().mockResolvedValue(vi.fn()),
      available: async () => status,
      ensure: async () => status,
      request: vi.fn().mockResolvedValue(response),
    })
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const address = { deviceId: status.deviceId, taskId: 'persisted-task', runtime: 'codex' }
    try {
      await services.runtimeWorkApi!.getRuntimeTranscript(address)
      expect(debug).not.toHaveBeenCalled()
      localStorage.setItem('wework:debug-runtime', '1')

      await services.runtimeWorkApi!.getRuntimeTranscript(address)

      expect(debug).toHaveBeenCalledWith(
        '[Wework] Local runtime IPC transcript response',
        expect.objectContaining({
          threadId: 'thread',
          running: true,
          messageCount: 1,
          turns: [
            {
              id: 'turn',
              status: 'cancelled',
              clientUserMessageId: 'user',
              items: [{ id: 'item', type: 'assistant_text', blockType: null }],
            },
          ],
        })
      )
      expect(JSON.stringify(debug.mock.calls)).not.toContain('PRIVATE_')
    } finally {
      debug.mockRestore()
    }
  })

  test.each(['read', 'search'] as const)(
    '%s waits for executor availability without preparing model execution',
    async operation => {
      const startup = deferred<typeof status>()
      const available = vi.fn(() => startup.promise)
      const ensure = vi.fn()
      const request = vi.fn().mockResolvedValue({ messages: [] })
      const services = createLocalAppServices({
        subscribe: vi.fn().mockResolvedValue(vi.fn()),
        available,
        ensure,
        request,
      })
      const address = { deviceId: status.deviceId, taskId: 'persisted-task', runtime: 'codex' }
      const pending =
        operation === 'read'
          ? services.runtimeWorkApi!.getRuntimeTranscript(address)
          : services.runtimeWorkApi!.searchRuntimeTranscript({ ...address, query: 'persisted' })

      await vi.waitFor(() => expect(available).toHaveBeenCalledOnce())
      expect(ensure).not.toHaveBeenCalled()
      expect(request).not.toHaveBeenCalled()
      startup.resolve(status)
      await pending
      expect(request).toHaveBeenCalledWith(
        operation === 'read' ? 'runtime.tasks.transcript' : 'runtime.tasks.transcript.search',
        expect.objectContaining(address)
      )
    }
  )

  test.each([
    {
      runtime: 'acp' as const,
      modelId: 'acp:["antigravity","gemini-4-hydrogen"]',
      nativeModelId: 'gemini-4-hydrogen',
      modelOptions: { providerInstanceId: 'antigravity', nativeModelId: 'gemini-4-hydrogen' },
    },
    {
      runtime: 'claude_code' as const,
      modelId: 'claude-sonnet-4-6',
      nativeModelId: 'claude-sonnet-4-6',
      modelOptions: {} as Record<string, string>,
    },
  ])('$runtime task creation and continuation work without Codex', async row => {
    const ensure = vi.fn().mockRejectedValue(new Error('Codex executable is unavailable'))
    const request = vi.fn().mockResolvedValue({ accepted: true, taskId: 'local-task' })
    const services = createLocalAppServices({
      subscribe: vi.fn().mockResolvedValue(vi.fn()),
      available: async () => status,
      ensure,
      request,
    })
    const model = {
      modelId: row.modelId,
      modelType: 'runtime' as const,
      modelOptions: row.modelOptions,
    }

    await expect(
      services.runtimeWorkApi!.createRuntimeTask({
        ...model,
        deviceId: status.deviceId,
        taskId: 'local-task',
        workspacePath: '/test/workspace',
        runtime: row.runtime,
        message: 'Start a task',
      })
    ).resolves.toMatchObject({ accepted: true })
    expect(request).toHaveBeenCalledWith(
      'runtime.tasks.create',
      expect.objectContaining({
        executionRequest: expect.objectContaining({
          model_config: expect.objectContaining({ model_id: row.nativeModelId }),
        }),
      })
    )
    await expect(
      services.runtimeWorkApi!.sendRuntimeMessage({
        ...model,
        address: {
          deviceId: status.deviceId,
          taskId: 'local-task',
          workspacePath: '/test/workspace',
          runtime: row.runtime,
        },
        message: 'Continue the task',
      })
    ).resolves.toMatchObject({ accepted: true })
    expect(request).toHaveBeenCalledWith(
      'runtime.tasks.send',
      expect.objectContaining({
        executionRequest: expect.objectContaining({
          model_config: expect.objectContaining({ model_id: row.nativeModelId }),
        }),
      })
    )
    expect(ensure).not.toHaveBeenCalled()
  })

  test('ACP continuation infers ACP runtime when an issue task address omits runtime', async () => {
    const ensure = vi.fn().mockRejectedValue(new Error('Codex executable is unavailable'))
    const request = vi.fn().mockResolvedValue({ accepted: true, taskId: 'issue-acp-task' })
    const services = createLocalAppServices({
      subscribe: vi.fn().mockResolvedValue(vi.fn()),
      available: async () => status,
      ensure,
      request,
    })
    const modelSelection = {
      modelName: 'acp:["antigravity","gemini-4-hydrogen"]',
      modelType: 'runtime' as const,
      options: {
        providerInstanceId: 'antigravity',
        nativeModelId: 'gemini-4-hydrogen',
        reasoning: 'high',
      },
    }

    await expect(
      services.runtimeWorkApi!.sendRuntimeMessage({
        address: {
          deviceId: status.deviceId,
          taskId: 'issue-acp-task',
          workspacePath: '/test/workspace',
          runtimeHandle: { modelSelection },
        },
        message: 'Continue the issue task',
        modelId: modelSelection.modelName,
        modelType: modelSelection.modelType,
        modelOptions: modelSelection.options,
      })
    ).resolves.toMatchObject({ accepted: true })
    expect(request).toHaveBeenCalledWith(
      'runtime.tasks.send',
      expect.objectContaining({
        executionRequest: expect.objectContaining({
          bot: [expect.objectContaining({ shell_type: 'Acp' })],
          model_config: expect.objectContaining({ model_id: 'gemini-4-hydrogen' }),
        }),
      })
    )
    expect(ensure).not.toHaveBeenCalled()
  })

  test('ACP continuation infers ACP runtime solely from runtimeHandle.modelSelection when request model fields are omitted', async () => {
    const ensure = vi.fn().mockRejectedValue(new Error('Codex executable is unavailable'))
    const request = vi.fn().mockResolvedValue({ accepted: true, taskId: 'issue-acp-handle-only' })
    const services = createLocalAppServices({
      subscribe: vi.fn().mockResolvedValue(vi.fn()),
      available: async () => status,
      ensure,
      request,
    })

    await expect(
      services.runtimeWorkApi!.sendRuntimeMessage({
        address: {
          deviceId: status.deviceId,
          taskId: 'issue-acp-handle-only',
          workspacePath: '/test/workspace',
          runtimeHandle: {
            modelSelection: {
              modelName: 'gemini-4-hydrogen',
              modelType: 'runtime',
              options: { providerInstanceId: 'antigravity' },
            },
          },
        },
        message: 'Continue using saved runtimeHandle modelSelection only',
      })
    ).resolves.toMatchObject({ accepted: true })
    expect(request).toHaveBeenCalledWith(
      'runtime.tasks.send',
      expect.objectContaining({
        executionRequest: expect.objectContaining({
          bot: [expect.objectContaining({ shell_type: 'Acp' })],
        }),
      })
    )
    expect(ensure).not.toHaveBeenCalled()
  })

  test('persisted transcript reads do not prepare or restart a pending model catalog', async () => {
    saveLocalModelConfig({
      id: 'restored-model',
      displayName: 'Restored model',
      baseUrl: 'https://models.example.com/v1',
      apiKey: 'test-key',
      modelId: 'restored-model',
      catalogEntry: createDefaultLocalModelCatalogEntry({
        id: 'restored-model',
        displayName: 'Restored model',
        toolProfile: 'custom',
      }),
      catalogReady: false,
    })
    const ensure = vi.fn(() => new Promise<typeof status>(() => {}))
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.codex.app_server.restart') return new Promise(() => {})
      return { messages: [] }
    })
    const services = createLocalAppServices({
      subscribe: vi.fn().mockResolvedValue(vi.fn()),
      available: async () => status,
      ensure,
      request,
    })
    const pending = services.runtimeWorkApi!.getRuntimeTranscript({
      deviceId: status.deviceId,
      taskId: 'persisted-task',
    })
    await pending
    expect(ensure).not.toHaveBeenCalled()
    expect(request.mock.calls.map(([method]) => method)).toEqual(['runtime.tasks.transcript'])
  })

  test('unavailable executor errors are returned before any transcript is dispatched', async () => {
    const request = vi.fn()
    const services = createLocalAppServices({
      subscribe: vi.fn().mockResolvedValue(vi.fn()),
      available: async () => {
        throw new Error('Executor unavailable')
      },
      ensure: vi.fn(),
      request,
    })
    await expect(
      services.runtimeWorkApi!.getRuntimeTranscript({
        deviceId: status.deviceId,
        taskId: 'persisted-task',
      })
    ).rejects.toThrow('Executor unavailable')
    expect(request).not.toHaveBeenCalled()
  })
})

test('model picker reads do not wait for runtime preparation or restart the app server', async () => {
  localStorage.clear()
  clearLocalModelConfigs()
  resetLocalRuntimeChatStreamsForTests()
  saveLocalModelConfig({
    id: 'startup-read',
    displayName: 'Startup read',
    modelId: 'startup-read',
    baseUrl: 'https://models.example.com/v1',
    catalogEntry: createDefaultLocalModelCatalogEntry({
      id: 'startup-read',
      displayName: 'Startup read',
      toolProfile: 'custom',
    }),
    catalogReady: false,
  })
  const ensure = vi.fn(() => new Promise<typeof status>(() => {}))
  const request = vi.fn().mockResolvedValue({ data: [], models: [] })
  const services = createLocalAppServices({
    available: async () => status,
    ensure,
    request,
    subscribe: vi.fn(),
  })
  const models = await services.modelApi.listModels()
  expect(models.data).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'local-model:startup-read' })])
  )
  expect(ensure).not.toHaveBeenCalled()
  expect(request.mock.calls.map(([method]) => method)).not.toContain(
    'runtime.codex.catalog.custom.write'
  )
  expect(request.mock.calls.map(([method]) => method)).not.toContain(
    'runtime.codex.app_server.restart'
  )
})

test.each([false, true])('pending catalog already loaded: %s', async alreadyLoaded => {
  localStorage.clear()
  clearLocalModelConfigs()
  resetLocalRuntimeChatStreamsForTests()
  saveLocalModelConfig({
    id: 'execution-pending',
    displayName: 'Execution pending',
    modelId: 'execution-pending',
    baseUrl: 'https://models.example.com/v1',
    catalogEntry: createDefaultLocalModelCatalogEntry({
      id: 'execution-pending',
      displayName: 'Execution pending',
      toolProfile: 'custom',
    }),
    catalogReady: false,
  })
  const ensure = vi.fn(async () => status)
  const request = vi.fn().mockImplementation(async (method: string) => {
    if (method === 'runtime.codex.catalog.custom.write') return { alreadyLoaded }
    if (method === 'runtime.codex.app_server.restart') return { restarted: true }
    return { data: [], models: [] }
  })
  const services = createLocalAppServices({
    available: async () => status,
    ensure,
    request,
    subscribe: vi.fn(),
  })
  await services.modelApi.listModels()
  expect(ensure).not.toHaveBeenCalled()
  expect(
    request.mock.calls.some(([method]) => method === 'runtime.codex.catalog.custom.write')
  ).toBe(false)
  request.mockClear()

  await services.runtimeWorkApi!.prepareRuntimeModel({
    deviceId: status.deviceId,
    modelId: 'local-model:execution-pending',
  })

  expect(ensure).toHaveBeenCalled()
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    'runtime.codex.catalog.custom.write',
    ...(alreadyLoaded ? [] : ['runtime.codex.app_server.restart']),
    'runtime.models.sync_creation_profiles',
  ])
  expect(request).toHaveBeenCalledWith('runtime.models.sync_creation_profiles', {
    deviceId: status.deviceId,
    profiles: expect.arrayContaining([
      expect.objectContaining({ runtime: 'codex', modelName: 'local-model:execution-pending' }),
    ]),
  })
})

test('does not resolve a legacy vision binding through a later duplicate', async () => {
  localStorage.clear()
  const vision = saveLocalModelConfig({
    id: 'legacy-vision',
    modelId: 'legacy-vision',
    catalogReady: true,
    catalogEntry: {
      ...createDefaultLocalModelCatalogEntry({
        id: 'legacy-vision',
        displayName: 'Vision',
        toolProfile: 'function',
      }),
      input_modalities: ['text', 'image'],
    },
    baseUrl: 'https://models.example.com/v1',
  })
  const main = saveLocalModelConfig({
    id: 'legacy-main',
    modelId: 'legacy-main',
    catalogReady: true,
    baseUrl: 'https://models.example.com/v1',
    visionModelConfigId: vision.id,
  })
  localStorage.setItem(
    LOCAL_MODEL_SETTINGS_STORAGE_KEY,
    JSON.stringify([{ ...vision, enabled: false }, vision, main])
  )
  const request = vi.fn().mockResolvedValue({})
  const api = createRuntimeWorkApiFromIpc(request, async () => status.deviceId)
  try {
    await expect(
      api.prepareRuntimeModel({ runtime: 'claude_code', deviceId: status.deviceId })
    ).rejects.toThrow('Vision proxy model is missing or disabled')
    expect(request).not.toHaveBeenCalled()
  } finally {
    clearLocalModelConfigs()
  }
})

test('work reads use their proven owner without a default-device lookup and reject owner replacement', async () => {
  for (const replaced of [false, true]) {
    const identity = {
      deviceId: 'native-device',
      runtimeInstanceId: 'native-instance',
      provenance: 'local-ipc' as const,
    }
    const readIdentity = vi
      .fn()
      .mockResolvedValueOnce(identity)
      .mockResolvedValueOnce(
        replaced ? { ...identity, runtimeInstanceId: 'replacement-instance' } : identity
      )
    const api = createRuntimeWorkApiFromIpc(
      vi.fn().mockResolvedValue({ projects: [], chats: [], totalTasks: 0 }),
      () => new Promise<string>(() => {}),
      {
        getLocalRuntimeSidebarIdentity: readIdentity,
      }
    )
    if (replaced) {
      await expect(api.listRuntimeWork()).rejects.toThrow('local-sidebar-runtime-changed')
    } else {
      const work = await api.listRuntimeWork()
      expect(work).toMatchObject({
        projects: [],
        chats: [],
        totalTasks: 0,
      })
      expect(getLocalRuntimeSourceIdentity(work)).toEqual(identity)
      expect(getLocalRuntimeSourceIdentity({ ...work })).toBeUndefined()
      expect(JSON.stringify(work)).not.toContain(identity.runtimeInstanceId)
    }
    expect(readIdentity).toHaveBeenCalledTimes(2)
  }
})
