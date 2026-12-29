import { cloudRunnerModels, type RunnerSelection } from '@wegent/collaboration'
import {
  registerRunnerSelectionHandler,
  type RunnerSelectionRequest,
} from '@wegent/collaboration/runner-selection'
import { toInstalledPlugin } from '@wegent/chat-core/codex-installed-plugins'
import { createRuntimeComposerPluginSource } from '@wegent/chat-core/runtime-composer-plugin-source'
import '@/i18n'
import { DEFAULT_WORK_ITEM_PROJECT_ID } from '@/api/deliveries'
import { updateAppPreferences } from '@/desktop/appPreferences'
import type { LocalExecutorStatus } from '@/desktop/localExecutor'
import { createDefaultLocalModelCatalogEntry } from '@/features/model-settings/localModelCatalog'
import {
  clearLocalModelConfigs,
  findLocalModelConfigByModelName,
  listLocalModelConfigs,
  saveLocalModelConfig,
} from '@/features/model-settings/localModelSettings'
import { saveLocalProxyUrl } from '@/features/model-settings/localProxySettings'
import {
  readCachedRemoteRuntimeWork,
  writeCachedRemoteRuntimeWork,
  workbenchCacheScope,
} from '@/features/workbench/remoteRuntimeWorkCache'
import { mergeRuntimeWorkLists } from '@/features/workbench/runtimeWorkMerge'
import {
  getLocalRuntimeSourceIdentity,
  qualifyLocalRuntimeWork,
} from '@/lib/local-runtime-sidebar-identity'
import type { TurnFileChangesSummary, User } from '@/types/api'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import * as coreDshPlugins from '@/features/dsh-plugins/coreDshPlugins'
import * as dshExtensions from '@/features/dsh-runtime/dshExtensions'
import { resolveRuntimeProviderExtension } from '@/providers'
import {
  assignmentCloudExecutionFields,
  createAutomationApiFromIpc,
  createLocalAppServices,
  createRuntimeWorkApiFromIpc,
  resetLocalRuntimeChatStreamsForTests,
  resolveAssignmentCloudModel,
} from './localServices'
import { getLocalUser, LOCAL_USER } from './localSession'

const OFFICIAL_CODEX_MODEL_DEFINITIONS: Array<[string, string, string, string[]]> = [
  ['gpt-6-astra', 'GPT-6-Astra', 'low', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']],
  ['gpt-6-sol', 'GPT-6-Sol', 'low', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']],
  ['gpt-6-luna', 'GPT-6-Luna', 'medium', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']],
  ['gpt-5.6-sol', 'GPT-5.6-Sol', 'low', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']],
  ['gpt-5.6-terra', 'GPT-5.6-Terra', 'medium', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']],
  ['gpt-5.6-luna', 'GPT-5.6-Luna', 'medium', ['low', 'medium', 'high', 'xhigh', 'max']],
  ['gpt-5.5', 'GPT-5.5', 'medium', ['low', 'medium', 'high', 'xhigh']],
  ['gpt-5.4', 'GPT-5.4', 'medium', ['low', 'medium', 'high', 'xhigh']],
  ['gpt-5.4-mini', 'GPT-5.4-Mini', 'medium', ['low', 'medium', 'high', 'xhigh']],
  ['gpt-5.3-codex-spark', 'GPT-5.3-Codex-Spark', 'high', ['low', 'medium', 'high', 'xhigh']],
]

const OFFICIAL_CODEX_MODELS = OFFICIAL_CODEX_MODEL_DEFINITIONS.map(
  ([model, displayName, defaultReasoningEffort, efforts]) => ({
    id: model,
    model,
    displayName,
    hidden: model === 'gpt-6-astra',
    isDefault: model === 'gpt-5.6-sol',
    defaultReasoningEffort,
    supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })),
  })
)

const AUTHENTICATED_CLOUD_USER: User = {
  id: 9,
  user_name: 'hongyu9',
  email: 'hongyu9@example.com',
}

describe('createLocalAppServices', () => {
  beforeEach(() => {
    localStorage.clear()
    delete window.weworkElectronNetwork
    clearLocalModelConfigs()
    resetLocalRuntimeChatStreamsForTests()
  })

  test('requires a Wework cloud connection for default-market dependency installation', async () => {
    const request = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'connection/dingtalk',
          dependencies: [
            {
              alias: 'dingtalk',
              status: 'missing',
              source: { marketplaceId: 'wework', pluginId: 'dingtalk@wework' },
              version: '*',
            },
          ],
        },
      ],
    })
    const services = createLocalAppServices({
      request,
      subscribe: vi.fn().mockResolvedValue(vi.fn()),
    })
    await expect(
      services.standInApi!.installConnectionDependencies('device', 'connection/dingtalk', [
        'dingtalk',
      ])
    ).rejects.toMatchObject({ code: 'dependency_cloud_required' })
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('runtime.connections.catalog', {
      providerId: 'connection/dingtalk',
      catalogSource: 'device',
      checkAccounts: false,
    })
  })

  test('rolls back local connection plugin enablement when hot activation fails', async () => {
    const setEnabled = vi.spyOn(coreDshPlugins, 'setCoreDshPluginEnabled').mockResolvedValue([])
    const hostRequest = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('load failed'), { code: 'connection_unavailable' })
      )
    const getHost = vi.spyOn(dshExtensions, 'getDshExtensionHost').mockReturnValue({
      backend: {
        scope: () => ({ request: hostRequest }),
      },
    } as unknown as ReturnType<typeof dshExtensions.getDshExtensionHost>)
    try {
      const services = createLocalAppServices({
        request: vi.fn(),
        subscribe: vi.fn().mockResolvedValue(vi.fn()),
      })
      await expect(
        services.standInApi!.enableConnectionPlugin!(
          'local',
          '@wegent/dsh-connection-dingtalk/dingtalk',
          '@wegent/dsh-connection-dingtalk'
        )
      ).rejects.toMatchObject({ code: 'connection_unavailable' })
      expect(setEnabled.mock.calls).toEqual([
        ['@wegent/dsh-connection-dingtalk', true],
        ['@wegent/dsh-connection-dingtalk', false],
      ])
    } finally {
      setEnabled.mockRestore()
      getHost.mockRestore()
    }
  })

  test('preserves rollback failure details when disabling after failed hot activation fails', async () => {
    const rollbackFailure = new Error('manifest write failed')
    const setEnabled = vi
      .spyOn(coreDshPlugins, 'setCoreDshPluginEnabled')
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(rollbackFailure)
    const hostRequest = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('load failed'), { code: 'connection_unavailable' })
      )
    const getHost = vi.spyOn(dshExtensions, 'getDshExtensionHost').mockReturnValue({
      backend: {
        scope: () => ({ request: hostRequest }),
      },
    } as unknown as ReturnType<typeof dshExtensions.getDshExtensionHost>)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const services = createLocalAppServices({
        request: vi.fn(),
        subscribe: vi.fn().mockResolvedValue(vi.fn()),
      })
      await expect(
        services.standInApi!.enableConnectionPlugin!(
          'local',
          '@wegent/dsh-connection-dingtalk/dingtalk',
          '@wegent/dsh-connection-dingtalk'
        )
      ).rejects.toMatchObject({
        code: 'connection_unavailable',
        rollbackError: rollbackFailure,
      })
      expect(warn).toHaveBeenCalledWith(
        '[Stand-in] Failed to roll back connection plugin enablement',
        expect.objectContaining({
          packageName: '@wegent/dsh-connection-dingtalk',
          error: rollbackFailure,
        })
      )
    } finally {
      warn.mockRestore()
      setEnabled.mockRestore()
      getHost.mockRestore()
    }
  })

  test('keeps the selected DingTalk profile on readiness and resource requests', async () => {
    const request = vi.fn()
    const services = createLocalAppServices({
      request,
      subscribe: vi.fn().mockResolvedValue(vi.fn()),
    })
    const providerId = 'connection/dingtalk'
    const profile = 'team:alice'
    const sources = [{ id: 'room', kind: 'group' as const }]
    await services.standInApi!.connectionReadiness('device', providerId, profile, sources)
    await services.standInApi!.searchConnectionResources(
      'device',
      providerId,
      'group',
      'Team',
      undefined,
      undefined,
      profile
    )
    expect(request).toHaveBeenNthCalledWith(1, 'runtime.connections.readiness', {
      providerId,
      profile,
      sources,
    })
    expect(request).toHaveBeenNthCalledWith(2, 'runtime.connections.resources', {
      providerId,
      profile,
      kind: 'group',
      query: 'Team',
      cursor: undefined,
    })
  })

  test('loads project plugins from disk without either online Codex catalog', async () => {
    const pluginService = resolveRuntimeProviderExtension('plugins')
    const listFromDisk = vi
      .spyOn(pluginService, 'listLocalInstalledPluginsFromDisk')
      .mockResolvedValue([])
    try {
      const services = createLocalAppServices({ subscribe: vi.fn().mockResolvedValue(vi.fn()) })
      await expect(services.pluginApi!.listPlugins('local')).resolves.toEqual([])
      await expect(services.pluginApi!.listPlugins('')).resolves.toEqual([])
      expect(listFromDisk).toHaveBeenCalledTimes(2)
      expect(listFromDisk).toHaveBeenNthCalledWith(1)
      expect(listFromDisk).toHaveBeenNthCalledWith(2)
      listFromDisk.mockRejectedValue(new Error('Installed inventory unavailable'))
      await expect(services.pluginApi!.listPlugins('local')).rejects.toThrow(
        'Installed inventory unavailable'
      )
    } finally {
      listFromDisk.mockRestore()
    }
  })

  test.each([
    { prepared: true, source: undefined, pendingModel: false },
    { prepared: false, source: 'native', pendingModel: false },
    { prepared: false, source: undefined, pendingModel: false },
    { prepared: true, source: undefined, pendingModel: true },
  ])('snapshots local assignment runtimes with %j', async ({ prepared, source, pendingModel }) => {
    const removed = {
      source: 'native',
      runtime: 'codex',
      provider: 'openai',
      model_id: 'removed',
    } as const
    let previousRuntime: 'codex' | 'claude_code' = removed.runtime
    const assignmentModelName = pendingModel ? 'local-model:assignment-pending' : 'gpt-5.6-sol'
    if (pendingModel) {
      saveLocalModelConfig({
        id: 'assignment-pending',
        displayName: 'Assignment pending',
        modelId: 'upstream-model',
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'fixture-key',
        catalogEntry: createDefaultLocalModelCatalogEntry({
          id: 'assignment-pending',
          displayName: 'Assignment pending',
          toolProfile: 'custom',
        }),
        catalogReady: false,
      })
    }
    const group = {
      id: 'group-1',
      workspace_id: 'local',
      owner_type: 'workspace' as const,
      owner_id: 'wework-local-workspace',
      name: 'Diagnostics',
      description: 'Coordinate independent diagnostics.',
      instructions: 'Dispatch verifiable work and evaluate every completed round.',
      leader: { kind: 'agent' as const, id: 'leader', responsibility: 'Coordinate' },
      members: [{ kind: 'agent' as const, id: 'worker', responsibility: 'Collect evidence' }],
      coordination_mode: 'manager' as const,
      stages: [],
      version: 1,
      created_by_user_id: 0,
      created_at: '2026-09-26T00:00:00Z',
      updated_at: '2026-09-26T00:00:00Z',
    }
    const humanLedGroup = {
      ...group,
      id: 'human-group-1',
      name: 'Human coordinated diagnostics',
      leader: {
        kind: 'human' as const,
        id: String(AUTHENTICATED_CLOUD_USER.id),
        responsibility: 'Coordinate and accept the work',
      },
    }
    const project = {
      id: 'project-1',
      resource_type: 'project',
      cloud_project_id: null,
      parent_id: null,
      public_id: 'project-1',
      project_key: 'LOCAL',
      name: 'Local diagnostics',
      title: null,
      description: '',
      created_by_user_id: 0,
      sequence_number: null,
      status: 'active',
      priority: null,
      sort_order: 0,
      current_delivery_id: null,
      metadata: {
        task_provider: 'local',
        tags: [],
        collaboration_groups: [group, humanLedGroup],
        workflow_definition: { stages: [{ id: 'verify', name: 'Verify' }] },
        execution_environment: {
          repositories: [],
          setup_steps: [],
          fingerprint: 'diagnostics-v1',
          devices: {
            'local-device': {
              status: prepared ? 'ready' : 'authorized',
              workspace_path: '/workspace/diagnostics',
              prepared_at: '2026-09-26T00:00:00Z',
              error: '',
            },
          },
        },
      },
      version: 1,
      created_at: '2026-09-26T00:00:00Z',
      updated_at: '2026-09-26T00:00:00Z',
      completed_at: null,
    }
    const task = {
      ...project,
      id: 'LOCAL-1',
      resource_type: 'task',
      cloud_project_id: 'project-1',
      public_id: null,
      project_key: null,
      name: null,
      title: 'Inspect CPU',
      description: 'Collect two independent read-only samples.',
      sequence_number: 1,
      status: 'inbox',
      priority: 'none',
      metadata: { tags: [] },
    }
    const agent = (
      id: string,
      name: string,
      mcpCommand: string,
      projectId = 'project-1',
      allowedModels?: Array<{ name: string; type: string; namespace: string }>
    ) => ({
      id,
      project_id: projectId,
      name,
      display_name: name,
      runtime: 'codex',
      model: assignmentModelName,
      model_type: 'runtime',
      model_namespace: 'default',
      allowed_models: prepared ? allowedModels : allowedModels?.slice(0, 1),
      system_prompt: `${name} developer instructions`,
      additional_skills: [
        { name: `${id}-skill`, namespace: 'default', isPublic: false, skillId: 1 },
      ],
      mcp_servers: { evidence: { command: mcpCommand } },
      status: 'active',
      execution_environment: 'local',
      execution_mode: 'auto',
      workspace_policy: 'project',
      plugins: [],
      ...(!prepared && id === 'worker'
        ? {
            execution_policy: { mode: 'fixed', environment_id: 'local-device' },
            model_policy: {
              mode: 'fixed',
              model: {
                runtime: 'codex',
                provider: 'openai',
                model_id: assignmentModelName,
                ...(source ? { source } : {}),
              },
            },
          }
        : {}),
      version: 1,
    })
    const updates: Array<Record<string, unknown>> = []
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'runtime.codex.catalog.custom.write') return {}
      if (method === 'runtime.codex.app_server.restart') return { restarted: true }
      if (method === 'projects.get') return project
      if (method === 'todos.get')
        return params?.comment_agent_id
          ? { ...task, comment_model: { ...removed, runtime: previousRuntime } }
          : task
      if (method === 'todos.comment.list')
        return params?.after_sequence === 0
          ? [
              {
                message_id: 'trigger',
                sequence_number: 1,
                content: 'Review',
                metadata: { mentions: [{ type: 'agent', id: 'reviewer' }] },
              },
            ]
          : []
      if (method === 'executions.enqueue') return {}
      if (method === 'runtime.runner.catalog') {
        return {
          runtimes: ['codex'],
          models: [
            {
              runtime: 'codex',
              provider: 'openai',
              model_id: assignmentModelName,
              local_model_id: assignmentModelName,
              account_label: 'Local account',
            },
          ],
        }
      }
      if (method === 'chat_agents.list') {
        return params?.project_id === 'project-1'
          ? [
              {
                ...agent('reviewer', 'Reviewer', 'reviewer-mcp'),
                execution_policy: { mode: 'fixed', environment_id: 'local-device' },
                model_policy: { mode: 'user_select' },
              },
              agent('worker', 'Worker', 'worker-mcp', 'project-1', [
                { name: assignmentModelName, type: 'runtime', namespace: 'default' },
                { name: 'gpt-5.6-luna', type: 'runtime', namespace: 'default' },
              ]),
            ]
          : [agent('leader', 'Manager', 'manager-mcp', 'wework-project-space')]
      }
      if (method === 'todos.update') {
        updates.push(params?.todo as Record<string, unknown>)
        return task
      }
      throw new Error(`Unexpected method: ${method}`)
    })
    const localStatus = {
      running: true,
      ready: true,
      deviceId: 'local-device',
    }
    const listCloudModels = vi.fn().mockRejectedValue(new Error('Cloud unavailable'))
    const services = createLocalAppServices({
      available: vi.fn().mockResolvedValue(localStatus),
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
      }),
      request,
      subscribe: vi.fn().mockResolvedValue(vi.fn()),
      user: AUTHENTICATED_CLOUD_USER,
      listCloudModels,
      cloudModelGateway: {
        baseUrl: 'https://cloud.example/api/runtime-work/llm-responses-proxy',
        apiKey: 'test-token',
      },
    })

    await services.deliveryApi!.assignLoopItem('project-1', 'LOCAL-1', {
      version: 1,
      assigneeType: 'agent',
      assigneeId: 'worker',
    })
    await services.deliveryApi!.assignLoopItem('project-1', 'LOCAL-1', {
      version: 1,
      assigneeType: 'group',
      assigneeId: 'group-1',
    })
    await services.deliveryApi!.assignLoopItem('project-1', 'LOCAL-1', {
      version: 1,
      assigneeType: 'group',
      assigneeId: 'human-group-1',
      runnerSelection: { recovery_from_environment_id: 'local-device' },
    })

    expect(request.mock.calls.filter(([method]) => method === 'chat_agents.list')).toEqual([
      ['chat_agents.list', { project_id: 'project-1' }],
      ['chat_agents.list', { project_id: DEFAULT_WORK_ITEM_PROJECT_ID }],
      ['chat_agents.list', { project_id: 'project-1' }],
      ['chat_agents.list', { project_id: DEFAULT_WORK_ITEM_PROJECT_ID }],
      ['chat_agents.list', { project_id: 'project-1' }],
      ['chat_agents.list', { project_id: DEFAULT_WORK_ITEM_PROJECT_ID }],
    ])
    expect(updates[0]).toMatchObject({
      assignee_agent_id: 'worker',
      execution_payload: {
        title: 'Inspect CPU',
        executionRequest: {
          task_title: 'Inspect CPU',
          system_prompt: 'Worker developer instructions',
          ...(prepared
            ? {
                project_workspace_path: '/workspace/diagnostics',
                runtime_workspace_roots: ['/workspace/diagnostics'],
              }
            : {}),
          bot: [{ id: 'worker', mcp_servers: { evidence: { command: 'worker-mcp' } } }],
          skill_names: ['worker-skill'],
        },
      },
    })
    expect(listCloudModels).not.toHaveBeenCalled()
    if (pendingModel) {
      expect(findLocalModelConfigByModelName(assignmentModelName)?.catalogReady).toBe(true)
      const methods = request.mock.calls.map(([method]) => method)
      expect(methods.indexOf('runtime.codex.catalog.custom.write')).toBeLessThan(
        methods.indexOf('todos.update')
      )
    }
    if (!prepared) {
      expect(updates[0]).toMatchObject({
        execution_payload: {
          standaloneChatWorkspace: true,
          runnerRouting: {
            environment_id: 'local-device',
            model: { ...(source ? { source } : {}), model_id: assignmentModelName },
          },
        },
      })
    }
    expect(updates[1]).toMatchObject({
      assignee_group_id: 'group-1',
      execution_payload: {
        dispatchKind: 'collaboration_group',
        dispatchTaskId: 'LOCAL-1',
        managerRuntimeRequest: {
          executionRequest: {
            system_prompt: 'Manager developer instructions',
            prompt: expect.stringContaining(
              '协作规则：Dispatch verifiable work and evaluate every completed round.'
            ),
          },
        },
      },
    })
    const groupPayload = updates[1].execution_payload as {
      memberRuntimeProfiles: Array<{
        memberIds: string[]
        agentId: string
        runtimePayload: { executionRequest: Record<string, unknown> }
        modelRuntimeProfiles: Array<{
          modelId: string
          runtimePayload: { executionRequest: { model_config: { model_id: string } } }
        }>
      }>
    }
    expect(groupPayload.memberRuntimeProfiles.map(profile => profile.agentId)).toEqual([
      'leader',
      'worker',
    ])
    expect(groupPayload.memberRuntimeProfiles[0]).toMatchObject({
      memberIds: ['leader'],
      runtimePayload: {
        executionRequest: {
          system_prompt: 'Manager developer instructions',
          bot: [
            expect.objectContaining({
              id: 'leader',
              mcp_servers: { evidence: { command: 'manager-mcp' } },
            }),
          ],
        },
      },
    })
    expect(groupPayload.memberRuntimeProfiles[1]).toMatchObject({
      memberIds: ['worker'],
      runtimePayload: {
        executionRequest: {
          system_prompt: 'Worker developer instructions',
          bot: [
            expect.objectContaining({
              id: 'worker',
              mcp_servers: { evidence: { command: 'worker-mcp' } },
            }),
          ],
        },
      },
      modelRuntimeProfiles: [
        {
          modelId: assignmentModelName,
          runtimePayload: {
            executionRequest: {
              model_config: { model_id: pendingModel ? 'upstream-model' : assignmentModelName },
            },
          },
        },
        ...(prepared
          ? [
              {
                modelId: 'gpt-5.6-luna',
                runtimePayload: {
                  executionRequest: { model_config: { model_id: 'gpt-5.6-luna' } },
                },
              },
            ]
          : []),
      ],
    })
    expect(updates[2]).toEqual({
      version: 1,
      assignee_group_id: 'human-group-1',
      execution_payload: {
        runnerSelection: { recovery_from_environment_id: 'local-device' },
      },
    })
    if (source === 'native') {
      const choose = vi.fn(
        async ({ cloud_models }: RunnerSelectionRequest): Promise<RunnerSelection> => {
          if (typeof cloud_models !== 'function') throw new Error('Expected a live catalog')
          await expect(cloud_models()).rejects.toThrow('Cloud unavailable')
          return { model: { ...removed, model_id: assignmentModelName } }
        }
      )
      const unregister = registerRunnerSelectionHandler(choose)
      try {
        const input = {
          projectId: 'project-1',
          taskId: 'LOCAL-1',
          triggerMessageId: 'trigger',
          attachmentIds: [],
        }
        const execute = services.localProjectChatClient!.executeTaskComment!
        await expect(execute({ ...input, runnerSelection: { model: removed } })).rejects.toThrow(
          'RUNNER_MODEL_UNAVAILABLE'
        )
        expect(choose).not.toHaveBeenCalled()
        await execute(input)
        expect(choose).toHaveBeenCalledOnce()
        expect(request).toHaveBeenCalledWith(
          'executions.enqueue',
          expect.objectContaining({
            payload: expect.objectContaining({
              executionRequest: expect.objectContaining({
                model_config: expect.objectContaining({ model_id: assignmentModelName }),
              }),
            }),
          })
        )
        expect(listCloudModels).toHaveBeenCalledOnce()
        const cloud = {
          name: 'replacement',
          type: 'public',
          namespace: 'default',
          resourceUserId: 0,
          config: { protocol: 'openai', apiFormat: 'chat/completions' },
        } as const
        const [replacement] = cloudRunnerModels([cloud])
        previousRuntime = 'claude_code'
        const mismatch = { ...removed, runtime: 'claude_code' } as const
        await expect(execute({ ...input, runnerSelection: { model: mismatch } })).rejects.toThrow(
          'RUNNER_RUNTIME_MISMATCH'
        )
        expect(choose).toHaveBeenCalledOnce()
        listCloudModels.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce([cloud])
        choose.mockImplementationOnce(async ({ cloud_models }) => {
          if (typeof cloud_models !== 'function') throw new Error('Expected a live catalog')
          await expect(cloud_models()).rejects.toThrow('Offline')
          await expect(cloud_models()).resolves.toEqual([cloud])
          return { model: replacement }
        })
        await execute(input)
        expect(choose).toHaveBeenCalledTimes(2)
        expect(listCloudModels).toHaveBeenCalledTimes(3)
        expect(request).toHaveBeenCalledWith(
          'executions.enqueue',
          expect.objectContaining({
            payload: expect.objectContaining({
              executionRequest: expect.objectContaining({
                model_config: expect.objectContaining({
                  wework_model_kind: 'cloud',
                  model_id: cloud.name,
                }),
              }),
            }),
          })
        )
      } finally {
        unregister()
      }
    }
  })

  test('resolves a hidden cloud assignment model for its execution fields', async () => {
    const project = {
      id: 'project-1',
      resource_type: 'project',
      cloud_project_id: null,
      parent_id: null,
      public_id: 'project-1',
      project_key: 'LOCAL',
      name: 'Local diagnostics',
      title: null,
      description: '',
      created_by_user_id: 0,
      sequence_number: null,
      status: 'active',
      priority: null,
      sort_order: 0,
      current_delivery_id: null,
      metadata: {
        task_provider: 'local',
        tags: [],
        collaboration_groups: [],
        execution_environment: { devices: {} },
      },
      version: 1,
      created_at: '2026-09-26T00:00:00Z',
      updated_at: '2026-09-26T00:00:00Z',
      completed_at: null,
    }
    const task = {
      ...project,
      id: 'LOCAL-1',
      resource_type: 'task',
      cloud_project_id: 'project-1',
      public_id: null,
      project_key: null,
      name: null,
      title: 'Inspect CPU',
      description: 'Continue with the saved model.',
      sequence_number: 1,
      status: 'inbox',
      priority: 'none',
      metadata: { tags: [] },
    }
    const agent = {
      id: 'worker',
      project_id: 'project-1',
      name: 'Worker',
      display_name: 'Worker',
      runtime: 'codex',
      model: 'hidden-cloud-model',
      model_type: 'public',
      model_namespace: 'default',
      allowed_models: [{ name: 'hidden-cloud-model', type: 'public', namespace: 'default' }],
      system_prompt: 'Worker instructions',
      additional_skills: [],
      mcp_servers: {},
      status: 'active',
      execution_environment: 'local',
      execution_mode: 'auto',
      workspace_policy: 'project',
      plugins: [],
      execution_policy: { mode: 'fixed', environment_id: 'local-device' },
      model_policy: {
        mode: 'fixed',
        model: {
          runtime: 'codex',
          provider: 'openai-responses',
          model_id: 'hidden-cloud-model',
          source: 'cloud',
          cloud_model: {
            name: 'hidden-cloud-model',
            type: 'public',
            namespace: 'default',
            resource_user_id: 0,
          },
        },
      },
      version: 1,
    }
    const updates: Array<Record<string, unknown>> = []
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'projects.get') return project
      if (method === 'todos.get') return task
      if (method === 'runtime.runner.catalog') {
        return { runtimes: ['codex'], models: [] }
      }
      if (method === 'chat_agents.list') {
        return params?.project_id === 'project-1' ? [agent] : []
      }
      if (method === 'todos.update') {
        updates.push(params?.todo as Record<string, unknown>)
        return task
      }
      throw new Error(`Unexpected method: ${method}`)
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
      }),
      request,
      subscribe: vi.fn().mockResolvedValue(vi.fn()),
      user: AUTHENTICATED_CLOUD_USER,
      listCloudModels: vi.fn().mockResolvedValue([]),
      resolveCloudModel: vi.fn().mockResolvedValue({
        name: 'hidden-cloud-model',
        type: 'public',
        namespace: 'default',
        resourceUserId: 0,
        config: { protocol: 'openai', apiFormat: 'chat/completions' },
      }),
      cloudModelGateway: {
        baseUrl: 'https://cloud.example/api/runtime-work/llm-responses-proxy',
        apiKey: 'test-token',
      },
    })

    await services.deliveryApi!.assignLoopItem('project-1', 'LOCAL-1', {
      version: 1,
      assigneeType: 'agent',
      assigneeId: 'worker',
    })

    expect(updates[0]).toMatchObject({
      execution_payload: {
        executionRequest: {
          model_config: expect.objectContaining({
            model_id: 'hidden-cloud-model',
            wework_model_kind: 'cloud',
            upstream_api_format: 'openai-chat-completions',
          }),
        },
      },
    })
  })

  test('reads the composer catalog from the exact local task and includes scoped cloud membership', async () => {
    const wire = {
      taskId: 'side-task',
      workspacePath: '/side',
      projectPluginIds: [],
      apps: [],
      skills: [],
      marketplaces: [],
      store: { storePath: '/store', plugins: [] },
    }
    const request = vi.fn().mockResolvedValue(wire)
    const cloud = vi.fn().mockResolvedValue([])
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'local-one' }),
      request,
      subscribe: vi.fn().mockResolvedValue(vi.fn()),
      listCloudInstalledPlugins: cloud,
    })
    await expect(
      services.composerCatalogApi!.readCatalog({ deviceId: 'local-one', taskId: 'side-task' }, true)
    ).resolves.toMatchObject({
      taskId: 'side-task',
      workspacePath: '/side',
      cloudInstalledPlugins: [],
    })
    expect(request).toHaveBeenCalledWith('runtime.composer.catalog.read', {
      taskId: 'side-task',
      forceRefresh: true,
    })
    expect(cloud).toHaveBeenCalledWith('local-one')
    request.mockResolvedValueOnce({
      ...wire,
      taskId: null,
      scope: 'workspace',
      runtime: 'codex',
      projectPluginIds: ['search'],
    })
    const translate = (key: string) => key
    const plugin = toInstalledPlugin(
      { name: 'tools', plugins: [] },
      { id: 'search', name: 'search', enabled: true, installed: true },
      null,
      translate
    )
    Object.assign(plugin.spec, {
      pluginId: 7,
      releaseId: 2,
      installState: 'not_installed',
      sourcePayload: { ...plugin.spec.sourcePayload, localPresent: true },
    })
    plugin.status.devices = [
      {
        deviceId: 'local-one',
        desiredReleaseId: 2,
        actualReleaseId: 1,
        state: 'installed',
        attemptCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ]
    cloud.mockResolvedValueOnce([plugin])
    const source = createRuntimeComposerPluginSource(
      services.composerCatalogApi!.readCatalog,
      { deviceId: 'local-device', scope: 'workspace', workspacePath: '/side', runtime: 'codex' },
      translate,
      async path => path
    )
    expect((await source.listApps()).map(app => app.id)).toEqual(['plugin:search'])
    expect(cloud).toHaveBeenLastCalledWith('local-one')
    request.mockClear()
    await expect(
      services.composerCatalogApi!.readCatalog({ deviceId: 'remote', taskId: 'side-task' })
    ).rejects.toThrow('executor-not-local:remote')
    expect(request).not.toHaveBeenCalled()

    request.mockResolvedValueOnce({ mimeType: 'image/png', bytesBase64: 'AA==' })
    await expect(
      services.composerCatalogApi!.readPluginImage!('local-one', '/plugins/search/icon.png')
    ).resolves.toEqual({ mimeType: 'image/png', bytesBase64: 'AA==' })
    expect(request).toHaveBeenCalledWith('runtime.composer.plugin_image.read', {
      path: '/plugins/search/icon.png',
    })
    request.mockResolvedValueOnce({ mimeType: 'image/svg+xml', bytesBase64: 'PHN2Zy8+' })
    await expect(
      services.composerCatalogApi!.readPluginImage!('local-device', '/plugins/search/icon.svg')
    ).resolves.toEqual({ mimeType: 'image/svg+xml', bytesBase64: 'PHN2Zy8+' })
    request.mockClear()
    await expect(
      services.composerCatalogApi!.readPluginImage!('remote', '/plugins/search/icon.png')
    ).rejects.toThrow('executor-not-local:remote')
    expect(request).not.toHaveBeenCalled()
  })

  test('rejects cloud runtime construction without authenticated user identity', () => {
    expect(() =>
      createRuntimeWorkApiFromIpc(vi.fn(), async () => 'cloud-device', {
        transportLabel: 'Cloud',
      })
    ).toThrow('Cloud runtime user identity is required')
  })

  test('coalesces concurrent archive calls and only sends the task identity and cleanup intent', async () => {
    const started = Promise.withResolvers<void>()
    const response = Promise.withResolvers<{ accepted: boolean }>()
    const request = vi.fn(() => {
      started.resolve()
      return response.promise
    })
    const api = createRuntimeWorkApiFromIpc(request, async () => 'device-1')
    const address = {
      deviceId: 'device-1',
      taskId: 'runtime-1',
      workspacePath: '/project',
      runtimeHandle: { messages: [{ content: 'x'.repeat(1024 * 1024) }] },
      cleanupWorktree: true,
    }
    const first = api.archiveConversation(address)
    await started.promise
    const duplicate = api.archiveConversation(address)
    response.resolve({ accepted: true })
    await expect(Promise.all([first, duplicate])).resolves.toEqual([
      { accepted: true },
      { accepted: true },
    ])
    expect(request).toHaveBeenCalledExactlyOnceWith(
      'runtime.tasks.archive',
      {
        deviceId: 'device-1',
        taskId: 'runtime-1',
        workspacePath: '/project',
        cleanupWorktree: true,
      },
      'device-1'
    )
  })

  test.each([undefined, 'completed-turn'])(
    'sends fork IPC with the selected model at %s',
    async lastTurnId => {
      const response = { accepted: true }
      const request = vi.fn().mockResolvedValue(response)
      const api = createRuntimeWorkApiFromIpc(request, async () => 'device-1')
      const modelSelection = {
        modelName: 'gpt-5.6-sol',
        modelType: 'runtime' as const,
        options: { reasoning_effort: 'high' },
      }
      const source = { deviceId: 'device-1', taskId: 'source-task' }
      const target = { deviceId: 'device-1', workspacePath: '/workspace/fork-test' }

      await expect(
        api.forkRuntimeTask({ source, target, lastTurnId, modelSelection })
      ).resolves.toBe(response)

      expect(request).toHaveBeenCalledWith(
        lastTurnId ? 'runtime.tasks.fork_at_turn' : 'runtime.tasks.import_fork',
        expect.objectContaining({
          source,
          target,
          ...(lastTurnId ? { taskId: source.taskId, lastTurnId } : {}),
          modelSelection,
          ...(lastTurnId
            ? { modelConfig: expect.objectContaining({ model_id: 'gpt-5.6-sol' }) }
            : {}),
        }),
        'device-1'
      )
      if (!lastTurnId) expect(request.mock.calls[0][1]).not.toHaveProperty('modelConfig')
    }
  )

  test('forks with the configured cloud model gateway', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const api = createRuntimeWorkApiFromIpc(request, async () => 'device-1', {
      cloudModelGateway: { baseUrl: 'https://cloud.example.com/responses', apiKey: 'test-token' },
    })
    await api.forkRuntimeTask({
      source: { deviceId: 'device-1', taskId: 'source-task' },
      target: { deviceId: 'device-1', workspacePath: '/workspace/fork-test' },
      lastTurnId: 'completed-turn',
      modelSelection: {
        modelName: 'shared-model',
        modelType: 'user',
        options: { weworkCloudModelNamespace: 'default', weworkCloudModelResourceUserId: '42' },
      },
    })
    expect(request).toHaveBeenCalledWith(
      'runtime.tasks.fork_at_turn',
      expect.objectContaining({
        modelConfig: expect.objectContaining({
          model_id: 'shared-model',
          base_url: 'https://cloud.example.com/responses',
          api_key: 'test-token',
        }),
      }),
      'device-1'
    )
  })

  test('reuses the runtime event stream for the same local transport', () => {
    const request = vi.fn().mockResolvedValue({})
    const subscribe = vi.fn().mockResolvedValue(vi.fn())

    const firstServices = createLocalAppServices({ request, subscribe })
    const secondServices = createLocalAppServices({ request, subscribe })

    expect(firstServices.chatStream).toBe(secondServices.chatStream)
    expect(subscribe).toHaveBeenCalledTimes(1)
  })

  test('returns local bootstrap data without backend', async () => {
    saveLocalModelConfig({
      id: 'ollama',
      displayName: 'Ollama GPT',
      group: '本地推理',
      modelId: 'gpt-oss:20b',
      baseUrl: 'http://localhost:11434/v1',
      contextWindow: 128000,
      maxOutputTokens: 16000,
      catalogReady: true,
    })
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'device.execute_command') {
        return {
          success: true,
          stdout: { exists: true },
          stderr: '',
          error: null,
        }
      }
      if (method === 'runtime.codex.models.list') {
        return {
          providers: [
            {
              id: 'openai',
              displayName: 'CodeX',
              type: 'official',
              current: true,
              available: true,
              error: null,
              data: OFFICIAL_CODEX_MODELS,
            },
          ],
          data: OFFICIAL_CODEX_MODELS,
        }
      }
      return { projects: [], chats: [], totalTasks: 0 }
    })
    const ensure = vi.fn().mockResolvedValue({
      running: true,
      ready: true,
      deviceId: 'local-device',
      runtimeInstanceId: 'test-runtime',
      version: '1.9.0',
    })
    const services = createLocalAppServices({
      ensure,
      request,
      subscribe: vi.fn(),
    })

    await expect(services.teamApi.listTeams()).resolves.toEqual([])
    const models = await services.modelApi.listModels()

    expect(request).toHaveBeenCalledWith('runtime.codex.models.list', {
      includeHidden: false,
    })
    expect(models).toEqual({
      data: expect.arrayContaining([
        expect.objectContaining({
          name: 'gpt-6-sol',
          type: 'runtime',
          modelId: 'gpt-6-sol',
          runtime: { family: 'openai.openai-responses', provider: 'local' },
        }),
        expect.objectContaining({
          name: 'gpt-5.6-sol',
          type: 'runtime',
          modelId: 'gpt-5.6-sol',
          runtime: { family: 'openai.openai-responses', provider: 'local' },
        }),
        expect.objectContaining({
          name: 'local-model:ollama',
          type: 'runtime',
          displayName: 'Ollama GPT',
          modelId: 'gpt-oss:20b',
          config: expect.objectContaining({
            model_context_window: 128000,
            max_output_tokens: 16000,
            ui: expect.objectContaining({
              family: 'model-interface:%E6%9C%AC%E5%9C%B0%E6%8E%A8%E7%90%86',
              familyLabel: '本地推理',
              reasoningEfforts: [],
            }),
          }),
          runtime: { family: 'openai.openai-responses', provider: 'local' },
        }),
      ]),
    })
    const modelIds = models.data.map(model => model.modelId)
    expect(modelIds).toEqual(
      expect.arrayContaining([
        'gpt-6-sol',
        'gpt-6-luna',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
        'gpt-5.5',
        'gpt-5.4',
        'gpt-5.4-mini',
        'gpt-5.3-codex-spark',
      ])
    )
    expect(modelIds).not.toContain('gpt-5.2')
    await expect(services.deviceApi.listDevices()).resolves.toEqual([
      expect.objectContaining({
        device_id: 'local-device',
        name: 'Local Executor',
        status: 'online',
        device_type: 'local',
        executor_version: '1.9.0',
        bind_shell: 'claudecode',
      }),
    ])
    const preferences = {
      wework_new_chat_model_selection: {
        modelName: 'gpt-5.4',
        modelType: 'runtime' as const,
        options: { collaborationMode: 'plan' },
      },
      wework_project_work_preferences: {
        'project:7': {
          executionMode: 'git_worktree' as const,
          worktreeBranch: 'feature/alpha',
        },
      },
    }
    await expect(services.userApi?.updateCurrentUser({ preferences })).resolves.toEqual({
      ...LOCAL_USER,
      preferences,
    })
    expect(getLocalUser().preferences).toEqual(preferences)
    await expect(services.runtimeWorkApi?.listRuntimeWork()).resolves.toEqual({
      projects: [],
      chats: [],
      totalTasks: 0,
    })
    expect(request).toHaveBeenCalledWith('runtime.tasks.list', {})
  })

  test.each([undefined, 'app-record-42'])('materializes a local Team via %s', async route => {
    const materializeRuntimeTask = vi.fn().mockImplementation(async input => ({
      payload: {
        schemaVersion: 2,
        runtime: input.runtime,
        message: input.message,
        title: input.title ?? input.taskId,
        taskId: input.taskId,
        workspacePath: input.workspacePath,
        executionRequest: {
          task_id: input.taskId,
          team_id: 7,
          team_name: 'review-team',
          team_namespace: 'engineering',
          collaboration_model: 'pipeline',
          model_config: { model_id: 'team-model', api_format: 'responses' },
          system_prompt: 'You are a reviewer.\n\nReview the implementation.',
          prompt: input.message,
          skill_names: ['review', 'implementation'],
          skill_configs: [{ name: 'review' }, { name: 'implementation' }],
          preload_skills: ['review'],
          bot: [
            { id: 11, name: 'reviewer' },
            { id: 12, name: 'implementer' },
          ],
          new_session: input.newSession,
        },
      },
      runtimeHandle: { wegentTeam: { id: 7 } },
    }))
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.tasks.create') {
        return {
          accepted: true,
          deviceId: 'device-uuid',
          taskId: 'team-task',
          workspacePath: '/Users/me/project',
          runtime: 'codex',
        }
      }
      return { accepted: true }
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      user: AUTHENTICATED_CLOUD_USER,
      materializeRuntimeTask,
    })

    const initialSupervisor = {
      mode: 'auto',
      triggerMode: 'manual',
      intervalSeconds: 60,
      modelSelection: { modelName: 'review', modelType: 'public' },
    } as const
    const createResponse = await services.runtimeWorkApi?.createRuntimeTask({
      wegentTeamId: 7,
      initialSupervisor,
      deviceId: 'local-device',
      executionDeviceId: route,
      standaloneChatWorkspace: Boolean(route),
      workspacePath: '/Users/me/project',
      taskId: 'team-task',
      runtime: 'codex',
      message: 'Review this change',
      title: 'Review change',
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(payload).not.toHaveProperty('wegentTeamId')
    expect(payload.initialSupervisor).toEqual({ ...initialSupervisor, mode: 'v2_auto' })
    expect(initialSupervisor.mode).toBe('auto')
    expect(materializeRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        schemaVersion: 3,
        wegentTeamId: 7,
        deviceId: route ?? 'device-uuid',
        workspacePath: '/Users/me/project',
      })
    )
    expect(payload.runtimeHandle).toEqual({
      wegentTeam: { id: 7 },
      ...(route && { executionDeviceId: route }),
    })
    expect(createResponse?.runtimeHandle).toEqual(payload.runtimeHandle)
    expect(createResponse?.deviceId).toBe('device-uuid')
    expect(payload.executionRequest).toMatchObject({
      team_id: 7,
      team_name: 'review-team',
      team_namespace: 'engineering',
      collaboration_model: 'pipeline',
      model_config: { model_id: 'team-model', api_format: 'responses' },
      system_prompt: 'You are a reviewer.\n\nReview the implementation.',
      skill_names: ['review', 'implementation'],
      preload_skills: ['review'],
      skill_configs: [{ name: 'review' }, { name: 'implementation' }],
      bot: [
        expect.objectContaining({ id: 11, name: 'reviewer' }),
        expect.objectContaining({ id: 12, name: 'implementer' }),
      ],
    })

    await services.runtimeWorkApi?.sendRuntimeMessage({
      address: {
        deviceId: 'local-device',
        taskId: 'team-task',
        workspacePath: '/Users/me/project',
        runtimeHandle: payload.runtimeHandle,
      },
      message: 'Continue the review',
    })

    const sendPayload = request.mock.calls.find(([method]) => method === 'runtime.tasks.send')?.[1]
    expect(sendPayload.executionRequest).toMatchObject({
      team_id: 7,
      team_name: 'review-team',
      model_config: { model_id: 'team-model', api_format: 'responses' },
      prompt: 'Continue the review',
      new_session: false,
    })

    const restartedMaterializeRuntimeTask = vi.fn(materializeRuntimeTask)
    const restartedServices = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      user: AUTHENTICATED_CLOUD_USER,
      materializeRuntimeTask: restartedMaterializeRuntimeTask,
    })

    await restartedServices.runtimeWorkApi?.interruptAndSendRuntimeMessage({
      address: {
        deviceId: 'local-device',
        taskId: 'team-task',
        workspacePath: '/Users/me/project',
        runtimeHandle: payload.runtimeHandle,
      },
      message: 'Stop and re-check the implementation',
    })

    expect(restartedMaterializeRuntimeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        wegentTeamId: 7,
        deviceId: route ?? 'device-uuid',
        newSession: false,
        taskId: 'team-task',
      })
    )
    const interruptPayload = request.mock.calls.find(
      ([method]) => method === 'runtime.tasks.interrupt_and_send'
    )?.[1]
    expect(interruptPayload.executionRequest).toMatchObject({
      team_id: 7,
      team_name: 'review-team',
      model_config: { model_id: 'team-model', api_format: 'responses' },
      prompt: 'Stop and re-check the implementation',
      new_session: false,
    })
  })

  test('applies local proxy resolution to top-level materialized executionRequest.model_config', async () => {
    const resolveProxy = vi.fn().mockResolvedValue('http://127.0.0.1:7890')
    const previousNetwork = window.weworkElectronNetwork
    window.weworkElectronNetwork = { resolveProxy }
    try {
      const request = vi.fn().mockResolvedValue({
        accepted: true,
        deviceId: 'device-uuid',
        taskId: 'team-proxy-task',
        workspacePath: '/Users/me/project',
        runtime: 'codex',
      })
      const services = createLocalAppServices({
        ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
        request,
        subscribe: vi.fn(),
        user: AUTHENTICATED_CLOUD_USER,
        materializeRuntimeTask: vi.fn(async input => ({
          schemaVersion: 2,
          taskId: input.taskId,
          runtime: input.runtime,
          payload: {
            schemaVersion: 2,
            runtime: input.runtime,
            message: input.message,
            taskId: input.taskId,
            workspacePath: input.workspacePath,
            executionRequest: {
              task_id: input.taskId,
              team_id: 7,
              model_config: {
                model_id: 'team-model',
                base_url: 'https://api.example.com/v1',
                vision_sidecar: {
                  enabled: true,
                  base_url: 'https://vision.example.com/v1',
                },
              },
              bot: [{ id: 11, name: 'reviewer' }],
            },
          },
          runtimeHandle: { wegentTeam: { id: 7 } },
        })),
      })

      await services.runtimeWorkApi?.createRuntimeTask({
        wegentTeamId: 7,
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'team-proxy-task',
        runtime: 'codex',
        message: 'Check proxy config',
      })

      const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
      expect(payload.executionRequest.model_config).toMatchObject({
        proxy: { url: 'http://127.0.0.1:7890' },
        runtime_config: {
          codex: { use_proxy: true, proxy_configured: true },
        },
        vision_sidecar: {
          proxy: { url: 'http://127.0.0.1:7890' },
        },
      })
    } finally {
      window.weworkElectronNetwork = previousNetwork
    }
  })

  test('generates a branch name with the title model in an isolated ephemeral request', async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.text.generate') {
        return { content: 'fix/login-redirect' }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      user: { id: 9, user_name: 'hongyu9', email: 'hongyu9@example.com' },
    })

    await expect(
      services.branchNameApi?.generateBranchName({
        sourceText: '修复登录回调',
        deviceId: 'local-device',
        modelId: 'gpt-5.6-sol',
        modelType: 'runtime',
        modelOptions: { reasoning: 'low' },
      })
    ).resolves.toBe('fix/login-redirect')

    const payload = request.mock.calls.find(([method]) => method === 'runtime.text.generate')?.[1]
    expect(payload.executionRequest).toMatchObject({
      ephemeral: true,
      enable_tools: false,
      enable_deep_thinking: false,
      model_config: expect.objectContaining({ reasoning: { effort: 'low' } }),
    })
    expect(payload.executionRequest).not.toHaveProperty('workspace_project')
    expect(payload.executionRequest.prompt).toContain('修复登录回调')
  })

  test('generates reusable structured text with tools disabled', async () => {
    let listener: ((event: { event: string; payload: Record<string, unknown> }) => void) | null =
      null
    const unsubscribe = vi.fn()
    const subscribe = vi.fn(async handler => {
      listener = handler
      return unsubscribe
    })
    const request = vi.fn().mockImplementation(async (method: string, payload) => {
      if (method === 'runtime.text.generate') {
        listener?.({
          event: 'response.output_text.delta',
          payload: {
            taskId: payload.executionRequest.task_id,
            data: { delta: '负责人：当前设备智能体' },
          },
        })
        return { content: '{"name":"协作小组"}' }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe,
    })
    const onProgress = vi.fn()
    const onDelta = vi.fn()

    await expect(
      services.textGenerationApi?.generateText({
        prompt: 'Return JSON only',
        title: 'Generate collaboration group',
        modelId: 'gpt-5.6-sol',
        outputSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
          additionalProperties: false,
        },
        onProgress,
        onDelta,
      })
    ).resolves.toBe('{"name":"协作小组"}')

    const payload = request.mock.calls.find(([method]) => method === 'runtime.text.generate')?.[1]
    expect(payload.executionRequest).toMatchObject({
      prompt: 'Return JSON only',
      ephemeral: true,
      enable_tools: false,
      enable_deep_thinking: false,
      output_schema: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
      },
    })
    expect(onProgress.mock.calls).toEqual([[`preparing`], [`generating`]])
    expect(onDelta).toHaveBeenCalledWith('负责人：当前设备智能体')
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  test('predicts on the owning session without preparing a model or sending a transcript', async () => {
    const request = vi.fn<(method: string, payload?: Record<string, unknown>) => Promise<object>>(
      async method => (method === 'runtime.text.predict_reply' ? { suggestion: '请继续' } : {})
    )
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(async () => vi.fn()),
    })
    await expect(
      services.replyPredictionApi!.predict({
        address: { deviceId: 'device-uuid', taskId: 'task-1' },
        latestTurnId: 'turn-1',
      })
    ).resolves.toEqual({ suggestion: '请继续' })
    const call = request.mock.calls.find(([method]) => method === 'runtime.text.predict_reply')
    expect(call).toEqual([
      'runtime.text.predict_reply',
      expect.objectContaining({
        deviceId: 'device-uuid',
        taskId: 'task-1',
        latestTurnId: 'turn-1',
        requestId: expect.stringMatching(/^reply-prediction-/),
      }),
    ])
    expect(call?.[1]).not.toHaveProperty('executionRequest')
    expect(call?.[1]).not.toHaveProperty('modelId')
    expect(request.mock.calls.some(([method]) => method === 'runtime.text.generate')).toBe(false)
  })

  test('materializes the session cloud model with current credentials for predictions', async () => {
    const request = vi.fn().mockResolvedValue({ suggestion: '请继续' })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(async () => vi.fn()),
      cloudModelGateway: { baseUrl: 'https://cloud.example.com/proxy', apiKey: 'current-token' },
    })
    await services.replyPredictionApi!.predict({
      address: { deviceId: 'device-uuid', taskId: 'task-1' },
      modelSelection: {
        modelName: 'shared-model',
        modelType: 'user',
        options: { weworkCloudModelNamespace: 'default', weworkCloudModelResourceUserId: '42' },
      },
    })
    expect(request).toHaveBeenCalledWith(
      'runtime.text.predict_reply',
      expect.objectContaining({
        modelConfig: expect.objectContaining({
          model_id: 'shared-model',
          api_key: 'current-token',
          default_headers: expect.objectContaining({ 'X-Wegent-Model-Namespace': 'default' }),
        }),
      })
    )
  })

  test('cancels a prediction using its request identity on the owning device', async () => {
    const controller = new AbortController()
    const request = vi.fn<(method: string, payload?: Record<string, unknown>) => Promise<object>>(
      async method => {
        if (method === 'runtime.text.predict_reply') return new Promise(() => {})
        return { success: true, cancelled: true }
      }
    )
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(async () => vi.fn()),
    })
    const prediction = services.replyPredictionApi!.predict({
      address: { deviceId: 'device-uuid', taskId: 'task-1' },
      signal: controller.signal,
    })
    const rejection = expect(prediction).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith('runtime.text.predict_reply', expect.any(Object))
    )
    const start = request.mock.calls.find(([method]) => method === 'runtime.text.predict_reply')!
    controller.abort()
    await rejection
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        'runtime.text.cancel',
        expect.objectContaining({ deviceId: 'device-uuid', taskId: start[1]!.requestId })
      )
    )
  })

  test('does not start a prediction cancelled while resolving the local device', async () => {
    let resolveStatus!: (status: { running: boolean; ready: boolean; deviceId: string }) => void
    const status = new Promise<{ running: boolean; ready: boolean; deviceId: string }>(resolve => {
      resolveStatus = resolve
    })
    const ensure = vi.fn(() => status)
    const request = vi.fn(async () => ({}))
    const services = createLocalAppServices({
      ensure,
      request,
      subscribe: vi.fn(async () => vi.fn()),
    })
    const controller = new AbortController()
    const prediction = services.replyPredictionApi!.predict({
      address: { deviceId: 'local-device', taskId: 'task-1' },
      signal: controller.signal,
    })
    const rejection = expect(prediction).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(ensure).toHaveBeenCalled())
    controller.abort()
    await rejection
    resolveStatus({ running: true, ready: true, deviceId: 'device-uuid' })
    await status
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith('runtime.text.cancel', expect.any(Object))
    )
    expect(request).not.toHaveBeenCalledWith('runtime.text.predict_reply', expect.any(Object))
  })

  test('streams the final content when an older executor does not emit deltas', async () => {
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'device-uuid',
      }),
      request: vi.fn(async method =>
        method === 'runtime.text.generate' ? { content: '分配原则：按能力分工' } : {}
      ),
      subscribe: vi.fn(async () => vi.fn()),
    })
    const onDelta = vi.fn()

    await services.textGenerationApi?.generateText({
      prompt: 'Generate responsibilities',
      modelId: 'gpt-5.6-sol',
      onDelta,
    })

    expect(onDelta).toHaveBeenCalledWith('分配原则：按能力分工')
  })

  test('registers harness models through the executor Messages proxy', async () => {
    const config = saveLocalModelConfig({
      id: 'harness-model',
      displayName: 'Harness Model',
      modelId: 'upstream-model',
      baseUrl: 'https://models.example.com/v1',
      apiFormat: 'openai-chat-completions',
      requestPath: '/chat/completions',
      apiKey: 'provider-secret',
      catalogReady: false,
    })
    saveLocalProxyUrl('socks5://127.0.0.1:7890')
    const request = vi.fn().mockImplementation(async method => {
      if (method === 'runtime.harness_proxy.register') {
        return {
          token: 'proxy-token',
          baseUrl: 'http://127.0.0.1:1234/v1/harness-router/proxy-token',
        }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
      }),
      request,
      subscribe: vi.fn(),
    })

    const launch = await services.localHarnessModelApi?.resolveLaunch('opencode', {
      key: 'local',
      label: 'Harness Model',
      source: 'local',
      model: {
        name: `local-model:${config.id}`,
        type: 'runtime',
        provider: 'local',
        displayName: 'Harness Model',
        modelId: 'upstream-model',
        config: { weworkModelKind: 'model-interface' },
      },
    })

    expect(request).toHaveBeenCalledWith(
      'runtime.harness_proxy.register',
      expect.objectContaining({
        scope: expect.stringMatching(/^harness:opencode:/),
        upstream: {
          wework_model_kind: 'model-interface',
          wework_local_model_id: 'local-model:harness-model',
          model_provider: 'local-harness-model',
          base_url: 'https://models.example.com/v1',
          request_url: 'https://models.example.com/v1/chat/completions',
          api_format: 'openai-chat-completions',
          convert_custom_tools: true,
          native_tool_search: false,
          native_namespace_tools: false,
          codex_request_mode: 'auto',
          api_key: 'provider-secret',
          default_headers: [],
          proxy_url: 'socks5://127.0.0.1:7890',
          model_id: 'upstream-model',
          routing_model_id: null,
          max_output_tokens: null,
        },
      })
    )
    expect(launch).toMatchObject({
      modelId: 'wework-messages/wework-selected',
      proxyToken: 'proxy-token',
    })
    expect(launch?.env.OPENCODE_CONFIG_CONTENT).not.toContain('provider-secret')
    expect(launch?.env.OPENCODE_CONFIG_CONTENT).not.toContain('socks5://')

    const secondConfig = saveLocalModelConfig({
      id: 'second-harness-model',
      displayName: 'Second Harness Model',
      modelId: 'second-upstream-model',
      baseUrl: 'https://second-model.example.com/v1',
      apiFormat: 'anthropic-messages',
      requestPath: '/messages',
      apiKey: 'second-provider-secret',
      catalogReady: false,
    })
    const secondLaunch = await services.localHarnessModelApi?.resolveLaunch(
      'claude_code',
      {
        key: 'second-local',
        label: 'Second Harness Model',
        source: 'local',
        model: {
          name: `local-model:${secondConfig.id}`,
          type: 'runtime',
          provider: 'local',
          displayName: 'Second Harness Model',
          modelId: 'second-upstream-model',
          config: { weworkModelKind: 'model-interface' },
        },
      },
      'core-dsh:model-a'
    )

    expect(request).toHaveBeenLastCalledWith(
      'runtime.harness_proxy.register',
      expect.objectContaining({
        scope: 'core-dsh:model-a',
        upstream: expect.objectContaining({
          request_url: 'https://second-model.example.com/v1/messages',
          api_format: 'anthropic-messages',
          api_key: 'second-provider-secret',
          model_id: 'second-upstream-model',
        }),
      })
    )
    expect(secondLaunch).toMatchObject({
      modelId: 'wework-selected',
      proxyToken: 'proxy-token',
    })
    expect(secondLaunch?.env).not.toEqual(
      expect.objectContaining({ ANTHROPIC_API_KEY: 'second-provider-secret' })
    )
  })

  test('registers user and model context for DeepSeek Harness launches', async () => {
    const config = saveLocalModelConfig({
      id: 'context-model',
      displayName: 'Context Model',
      modelId: 'context-upstream-model',
      baseUrl: 'https://models.example.com/v1',
      apiFormat: 'openai-chat-completions',
      requestPath: '/chat/completions',
      apiKey: 'provider-secret',
      catalogReady: false,
    })
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.harness_proxy.register') {
        return {
          token: 'proxy-token',
          baseUrl: 'http://127.0.0.1:1234/v1/harness-router/proxy-token',
        }
      }
      if (method === 'runtime.harness_context.register') {
        return {
          token: 'context-token',
          baseUrl: 'http://127.0.0.1:1234/v1/harness-context/context-token',
        }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
      }),
      request,
      subscribe: vi.fn(),
      user: {
        id: 7,
        user_name: 'cloud-user',
        email: 'cloud@example.com',
      },
      cloudModelGateway: {
        baseUrl: 'https://api.example.com/runtime-work/llm-responses-proxy',
        apiKey: 'cloud-token',
      },
    })

    const launch = await services.localHarnessModelApi?.resolveLaunch('opencode', {
      key: 'context-model',
      label: 'Context Model',
      source: 'local',
      model: {
        name: 'local-model:' + config.id,
        type: 'runtime',
        provider: 'local',
        displayName: 'Context Model',
        modelId: 'context-upstream-model',
        config: { weworkModelKind: 'model-interface' },
      },
    })

    expect(request).toHaveBeenCalledWith(
      'runtime.harness_context.register',
      expect.objectContaining({
        scope: expect.stringMatching(/^harness:opencode:/),
        user: {
          id: 7,
          userName: 'cloud-user',
          displayName: 'cloud-user',
          email: 'cloud@example.com',
          mode: 'cloud',
        },
        model: expect.objectContaining({
          runtimeModelId: 'context-upstream-model',
          displayName: 'Context Model',
          modelType: 'runtime',
        }),
      })
    )
    expect(launch).toMatchObject({
      context: {
        token: 'context-token',
        baseUrl: 'http://127.0.0.1:1234/v1/harness-context/context-token',
      },
    })
    const contextCall = request.mock.calls.find(
      ([method]) => method === 'runtime.harness_context.register'
    )
    expect(JSON.stringify(contextCall)).not.toContain('cloud-token')
    expect(JSON.stringify(contextCall)).not.toContain('provider-secret')

    request.mockClear()
    const extraLaunch = await services.localHarnessModelApi?.resolveLaunch(
      'opencode',
      {
        key: 'context-model',
        label: 'Context Model',
        source: 'local',
        model: {
          name: 'local-model:' + config.id,
          type: 'runtime',
          provider: 'local',
          displayName: 'Context Model',
          modelId: 'context-upstream-model',
          config: { weworkModelKind: 'model-interface' },
        },
      },
      undefined,
      false
    )
    expect(extraLaunch?.context).toBeUndefined()
    expect(request).not.toHaveBeenCalledWith('runtime.harness_context.register', expect.anything())
  })

  test('registers a decision route through the local Executor with the caller scope', async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.decision_proxy.register') {
        return {
          token: 'decision-route-token',
          baseUrl: 'http://127.0.0.1:1234/v1/decision-router/decision-route-token',
          protocolVersion: 1,
        }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
      }),
      request,
      subscribe: vi.fn(),
    })

    const launch = await services.localDecisionRouterApi?.resolveLaunch('smart-app:42')

    expect(request).toHaveBeenCalledWith('runtime.decision_proxy.register', {
      scope: 'smart-app:42',
    })
    expect(launch).toEqual({
      token: 'decision-route-token',
      baseUrl: 'http://127.0.0.1:1234/v1/decision-router/decision-route-token',
      protocolVersion: 1,
    })
    const registerCall = request.mock.calls.find(
      ([method]) => method === 'runtime.decision_proxy.register'
    )
    expect(Object.keys((registerCall?.[1] as Record<string, unknown>) ?? {})).toEqual(['scope'])
  })

  test('generates an isolated decision scope when the caller omits one', async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.decision_proxy.register') {
        return {
          token: 'decision-route-token',
          baseUrl: 'http://127.0.0.1:1234/v1/decision-router/decision-route-token',
          protocolVersion: 1,
        }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
      }),
      request,
      subscribe: vi.fn(),
    })

    await services.localDecisionRouterApi?.resolveLaunch()
    await services.localDecisionRouterApi?.resolveLaunch('   ')

    const scopes = request.mock.calls
      .filter(([method]) => method === 'runtime.decision_proxy.register')
      .map(([, params]) => (params as { scope: string }).scope)
    expect(scopes).toHaveLength(2)
    expect(scopes[0]).toMatch(/^decision:[0-9a-f-]{36}$/)
    expect(scopes[1]).toMatch(/^decision:[0-9a-f-]{36}$/)
    expect(scopes[0]).not.toBe(scopes[1])
  })

  test('rejects a decision route reply that is not a loopback v1 route', async () => {
    const makeServices = (registration: unknown) =>
      createLocalAppServices({
        ensure: vi.fn().mockResolvedValue({
          running: true,
          ready: true,
          deviceId: 'local-device',
        }),
        request: vi
          .fn()
          .mockImplementation(async (method: string) =>
            method === 'runtime.decision_proxy.register' ? registration : {}
          ),
        subscribe: vi.fn(),
      })

    const resolved = makeServices({
      token: 'decision-route-token',
      baseUrl: 'https://decision.example.com/v1/decision-router/decision-route-token',
      protocolVersion: 1,
    })
    await expect(resolved.localDecisionRouterApi?.resolveLaunch('s')).rejects.toThrow(
      /loopback address/
    )

    const linkLocal = makeServices({
      token: 'decision-route-token',
      baseUrl: 'http://169.254.169.254/v1/decision-router/decision-route-token',
      protocolVersion: 1,
    })
    await expect(linkLocal.localDecisionRouterApi?.resolveLaunch('s')).rejects.toThrow(
      /loopback address/
    )

    const withCredentials = makeServices({
      token: 'decision-route-token',
      baseUrl: 'http://user:secret@127.0.0.1:1234/v1/decision-router/decision-route-token',
      protocolVersion: 1,
    })
    await expect(withCredentials.localDecisionRouterApi?.resolveLaunch('s')).rejects.toThrow(
      /loopback address/
    )

    const unsupportedVersion = makeServices({
      token: 'decision-route-token',
      baseUrl: 'http://127.0.0.1:1234/v1/decision-router/decision-route-token',
      protocolVersion: 2,
    })
    await expect(unsupportedVersion.localDecisionRouterApi?.resolveLaunch('s')).rejects.toThrow(
      /protocol version/
    )

    const missingToken = makeServices({
      token: '',
      baseUrl: 'http://127.0.0.1:1234/v1/decision-router/decision-route-token',
      protocolVersion: 1,
    })
    await expect(missingToken.localDecisionRouterApi?.resolveLaunch('s')).rejects.toThrow(
      /route token/
    )
  })

  test('unregisters a decision route', async () => {
    const request = vi.fn().mockResolvedValue({})
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
      }),
      request,
      subscribe: vi.fn(),
    })

    await services.localDecisionRouterApi?.unregister('decision-route-token')

    expect(request).toHaveBeenCalledWith('runtime.decision_proxy.unregister', {
      token: 'decision-route-token',
    })
  })

  test('never forwards cloud credentials to the decision registration RPC', async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.decision_proxy.register') {
        return {
          token: 'decision-route-token',
          baseUrl: 'http://127.0.0.1:1234/v1/decision-router/decision-route-token',
          protocolVersion: 1,
        }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
      }),
      request,
      subscribe: vi.fn(),
      user: {
        id: 9,
        user_name: 'hongyu9',
        email: 'hongyu9@example.com',
      },
      cloudModelGateway: {
        baseUrl: 'https://api.example.com/runtime-work/llm-responses-proxy',
        apiKey: 'cloud-token',
      },
    })

    await services.localDecisionRouterApi?.resolveLaunch('smart-app:42')

    const registerCall = request.mock.calls.find(
      ([method]) => method === 'runtime.decision_proxy.register'
    )
    expect(registerCall?.[1]).toEqual({ scope: 'smart-app:42' })
    expect(JSON.stringify(registerCall)).not.toContain('cloud-token')
    expect(JSON.stringify(registerCall)).not.toContain('hongyu9')
  })

  test('isolates catalog reconciliation failures and throttles retries', async () => {
    const catalogEntry = createDefaultLocalModelCatalogEntry({
      id: 'pending-model',
      displayName: 'Pending model',
      toolProfile: 'native',
    })
    saveLocalModelConfig({
      id: 'pending-model',
      displayName: 'Pending model',
      modelId: 'pending-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogEntry,
      codexCatalogModelId: String(catalogEntry.slug),
      catalogReady: false,
    })
    const request = vi.fn(async (method: string) => {
      if (method === 'runtime.worktrees.capabilities') {
        return { success: true, runtimeWorktrees: null }
      }
      throw new Error('catalog unavailable')
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
        version: '1.9.0',
        runtimeInstanceId: 'runtime-1',
      }),
      request,
      subscribe: vi.fn(),
    })

    await expect(services.deviceApi.listDevices()).resolves.toHaveLength(1)
    await expect(services.deviceApi.listDevices()).resolves.toHaveLength(1)

    expect(
      request.mock.calls.filter(([method]) => method === 'runtime.codex.catalog.custom.write')
    ).toHaveLength(1)
    expect(request).toHaveBeenCalledWith('runtime.codex.catalog.custom.write', {
      checkLoaded: true,
      models: [expect.objectContaining({ slug: catalogEntry.slug })],
    })
  })

  test('loads devices and runtime work before Codex startup completes', async () => {
    const available = vi.fn().mockResolvedValue({
      running: true,
      ready: true,
      deviceId: 'local-device',
      version: '1.9.0',
      runtimeInstanceId: 'runtime-1',
    })
    const ensure = vi.fn(
      () =>
        new Promise<LocalExecutorStatus>(() => {
          // Keep Codex initialization pending to prove shell data does not depend on it.
        })
    )
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.tasks.list') {
        return { projects: [], chats: [], totalTasks: 0 }
      }
      return {}
    })
    const services = createLocalAppServices({
      available,
      ensure,
      request,
      subscribe: vi.fn(),
    })

    await expect(services.deviceApi.listDevices()).resolves.toHaveLength(1)
    await expect(services.runtimeWorkApi?.listRuntimeWork()).resolves.toMatchObject({
      totalTasks: 0,
    })

    expect(available).toHaveBeenCalled()
    expect(ensure).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledWith('runtime.tasks.list', {})
  })

  test('serializes catalog reconciliation while the runtime identity becomes available', async () => {
    const firstCatalogEntry = createDefaultLocalModelCatalogEntry({
      id: 'first-pending-model',
      displayName: 'First pending model',
      toolProfile: 'native',
    })
    saveLocalModelConfig({
      id: 'first-pending-model',
      displayName: 'First pending model',
      modelId: 'first-pending-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogEntry: firstCatalogEntry,
      codexCatalogModelId: String(firstCatalogEntry.slug),
      catalogReady: false,
    })
    const restartResolvers: Array<(value: { restarted: boolean }) => void> = []
    let activeRestarts = 0
    let maxActiveRestarts = 0
    const transport = vi.fn().mockImplementation(async (method: string) => {
      if (method !== 'runtime.codex.app_server.restart') return {}
      activeRestarts += 1
      maxActiveRestarts = Math.max(maxActiveRestarts, activeRestarts)
      return new Promise<{ restarted: boolean }>(resolve => {
        restartResolvers.push(value => {
          activeRestarts -= 1
          resolve(value)
        })
      })
    })
    const firstServices = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
        version: '1.9.0',
      }),
      request: transport,
      subscribe: vi.fn(),
    })
    const secondServices = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
        version: '1.9.0',
        runtimeInstanceId: 'runtime-1',
      }),
      request: transport,
      subscribe: vi.fn(),
    })

    const firstDevices = firstServices.deviceApi.listDevices()
    await vi.waitFor(() => expect(restartResolvers).toHaveLength(1))

    const secondCatalogEntry = createDefaultLocalModelCatalogEntry({
      id: 'second-pending-model',
      displayName: 'Second pending model',
      toolProfile: 'native',
    })
    saveLocalModelConfig({
      id: 'second-pending-model',
      displayName: 'Second pending model',
      modelId: 'second-pending-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogEntry: secondCatalogEntry,
      codexCatalogModelId: String(secondCatalogEntry.slug),
      catalogReady: false,
    })
    const secondDevices = secondServices.deviceApi.listDevices()
    await Promise.resolve()

    expect(restartResolvers).toHaveLength(1)
    restartResolvers[0]?.({ restarted: true })
    await vi.waitFor(() => expect(restartResolvers).toHaveLength(2))
    restartResolvers[1]?.({ restarted: true })
    await Promise.all([firstDevices, secondDevices])

    expect(maxActiveRestarts).toBe(1)
    expect(
      transport.mock.calls.filter(([method]) => method === 'runtime.codex.catalog.custom.write')
    ).toHaveLength(2)
  })

  test('accepts an already loaded catalog model when an idle restart is unavailable', async () => {
    const catalogEntry = createDefaultLocalModelCatalogEntry({
      id: 'loaded-model',
      displayName: 'Loaded model',
      toolProfile: 'native',
    })
    saveLocalModelConfig({
      id: 'loaded-model',
      displayName: 'Loaded model',
      modelId: 'loaded-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogEntry,
      codexCatalogModelId: String(catalogEntry.slug),
      catalogReady: false,
    })
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.codex.app_server.restart') return { restarted: false }
      if (method === 'runtime.codex.models.list') {
        return { data: [{ id: catalogEntry.slug }] }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
        version: '1.9.0',
        runtimeInstanceId: 'runtime-1',
      }),
      request,
      subscribe: vi.fn(),
    })

    await services.deviceApi.listDevices()

    expect(findLocalModelConfigByModelName(String(catalogEntry.slug))?.catalogReady).toBe(true)
    expect(request).toHaveBeenCalledWith('runtime.codex.models.list', { includeHidden: true })
  })

  test.each(['loaded', 'idle'])(
    'reconciles a deferred catalog immediately when the runtime becomes %s',
    async recovery => {
      const catalogEntry = createDefaultLocalModelCatalogEntry({
        id: 'busy-pending-model',
        displayName: 'Busy pending model',
        toolProfile: 'native',
      })
      saveLocalModelConfig({
        id: 'busy-pending-model',
        displayName: 'Busy pending model',
        modelId: 'busy-pending-model',
        baseUrl: 'http://localhost:11434/v1',
        catalogEntry,
        codexCatalogModelId: String(catalogEntry.slug),
        catalogReady: false,
      })
      let recovered = false
      const request = vi.fn().mockImplementation(async (method: string) => {
        if (method === 'runtime.codex.app_server.restart') {
          return { restarted: recovered && recovery === 'idle', activeTaskCount: 1 }
        }
        if (method === 'runtime.codex.models.list') {
          return { data: recovered ? [{ id: catalogEntry.slug }] : [] }
        }
        return {}
      })
      const services = createLocalAppServices({
        ensure: vi.fn().mockResolvedValue({
          running: true,
          ready: true,
          deviceId: 'local-device',
          runtimeInstanceId: 'runtime-1',
        }),
        request,
        subscribe: vi.fn(),
      })
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
      try {
        await services.deviceApi.listDevices()
        expect(findLocalModelConfigByModelName(String(catalogEntry.slug))?.catalogReady).toBe(false)
        recovered = true
        await services.deviceApi.listDevices()
        expect(findLocalModelConfigByModelName(String(catalogEntry.slug))?.catalogReady).toBe(true)
        expect(
          request.mock.calls.filter(([method]) => method === 'runtime.codex.app_server.restart')
        ).toHaveLength(2)
      } finally {
        clock.mockRestore()
      }
    }
  )

  test('retries an idle catalog restart after startup requests drain', async () => {
    const catalogEntry = createDefaultLocalModelCatalogEntry({
      id: 'startup-pending-model',
      displayName: 'Startup pending model',
      toolProfile: 'native',
    })
    saveLocalModelConfig({
      id: 'startup-pending-model',
      displayName: 'Startup pending model',
      modelId: 'startup-pending-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogEntry,
      codexCatalogModelId: String(catalogEntry.slug),
      catalogReady: false,
    })
    let restartCount = 0
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.codex.app_server.restart') {
        restartCount += 1
        return restartCount === 1
          ? { restarted: false, activeTaskCount: 0, pendingRequestCount: 1 }
          : { restarted: true, activeTaskCount: 0, pendingRequestCount: 0 }
      }
      if (method === 'runtime.codex.models.list') return { data: [] }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
        version: '1.9.0',
        runtimeInstanceId: 'runtime-1',
      }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi!.prepareRuntimeModel({ deviceId: 'local-device' })
    const models = await services.modelApi.listModels()

    expect(restartCount).toBe(2)
    expect(models.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'local-model:startup-pending-model' }),
      ])
    )
  })

  test('hides official Codex models without auth while keeping provider models', async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'device.execute_command') {
        return {
          success: true,
          stdout: { exists: false },
          stderr: '',
          error: null,
        }
      }
      if (method === 'runtime.codex.models.list') {
        return {
          providers: [
            {
              id: 'openai',
              displayName: 'CodeX',
              type: 'official',
              current: false,
              available: true,
              error: null,
              data: OFFICIAL_CODEX_MODELS,
            },
            {
              id: 'wecode-openai',
              displayName: 'wecode openai',
              type: 'provider',
              current: true,
              available: true,
              error: null,
              data: [
                {
                  id: 'Doubao-Seed-2.0-pro-260215',
                  model: 'Doubao-Seed-2.0-pro-260215',
                  displayName: 'Doubao Seed',
                  providerId: 'wecode-openai',
                  providerName: 'wecode openai',
                  providerType: 'provider',
                  providerCurrent: true,
                },
              ],
            },
          ],
          data: [
            {
              id: 'Doubao-Seed-2.0-pro-260215',
              model: 'Doubao-Seed-2.0-pro-260215',
              displayName: 'Doubao Seed',
              providerId: 'wecode-openai',
              providerName: 'wecode openai',
              providerType: 'provider',
              providerCurrent: true,
            },
          ],
        }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    const models = await services.modelApi.listModels()

    expect(models).toEqual({
      data: expect.arrayContaining([
        expect.objectContaining({
          name: 'Doubao-Seed-2.0-pro-260215',
          type: 'runtime',
          displayName: 'Doubao Seed',
          modelId: 'Doubao-Seed-2.0-pro-260215',
          config: expect.objectContaining({
            weworkModelKind: 'codex-provider',
            codexProviderId: 'wecode-openai',
            ui: expect.objectContaining({
              family: 'codex-provider:wecode-openai',
              familyLabel: 'wecode openai',
            }),
          }),
          runtime: { family: 'openai.openai-responses', provider: 'local' },
        }),
      ]),
    })
    expect(models.data.some(model => model.config?.weworkModelKind === 'codex-official')).toBe(
      false
    )
  })

  test('keeps the last successful local Codex catalog when refresh fails', async () => {
    let catalogRequestCount = 0
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'device.execute_command') {
        return {
          success: true,
          stdout: { exists: true },
          stderr: '',
          error: null,
        }
      }
      if (method === 'runtime.codex.models.list') {
        catalogRequestCount += 1
        if (catalogRequestCount > 1) {
          throw new Error('catalog temporarily unavailable')
        }
        return {
          providers: [
            {
              id: 'openai',
              displayName: 'CodeX',
              type: 'official',
              current: true,
              available: true,
              error: null,
              data: OFFICIAL_CODEX_MODELS,
            },
          ],
          data: OFFICIAL_CODEX_MODELS,
        }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'device-uuid',
      }),
      request,
      subscribe: vi.fn(),
    })

    await services.modelApi.listModels()
    const refreshed = await services.modelApi.listModels()

    expect(refreshed.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'gpt-5.6-sol',
          config: expect.objectContaining({ weworkModelKind: 'codex-official' }),
        }),
      ])
    )
    expect(refreshed.data.some(model => model.name === 'codex-official-unavailable')).toBe(false)
  })

  test('shows an unavailable official Codex entry when auth status cannot be verified', async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'device.execute_command') {
        throw new Error('auth status temporarily unavailable')
      }
      if (method === 'runtime.codex.models.list') {
        return {
          providers: [
            {
              id: 'openai',
              displayName: 'CodeX',
              type: 'official',
              current: true,
              available: true,
              error: null,
              data: OFFICIAL_CODEX_MODELS,
            },
          ],
          data: OFFICIAL_CODEX_MODELS,
        }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'device-uuid',
      }),
      request,
      subscribe: vi.fn(),
    })

    const models = await services.modelApi.listModels()

    expect(models.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'codex-official-unavailable',
          compatibilityDisabled: true,
          config: expect.objectContaining({
            unavailableReason: 'Unable to verify local Codex authentication',
          }),
        }),
      ])
    )
    expect(models.data.some(model => model.name === 'gpt-5.6-sol')).toBe(false)
  })

  test('omits codex models and skips the codex RPC when the subscription is off', async () => {
    await updateAppPreferences({ localCodexSubscriptionEnabled: false })
    const request = vi.fn().mockResolvedValue({})
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
        version: '1.9.0',
      }),
      request,
      subscribe: vi.fn(),
    })

    const models = await services.modelApi.listModels()

    expect(request).toHaveBeenCalledExactlyOnceWith('runtime.runner.catalog', {
      includeCodex: false,
    })
    expect(
      models.data.some(
        model =>
          (model.config as Record<string, unknown> | undefined)?.weworkModelKind ===
            'codex-official' ||
          (model.config as Record<string, unknown> | undefined)?.weworkModelKind ===
            'codex-provider'
      )
    ).toBe(false)
  })

  test('normalizes runtime handles returned by local executor task lists', async () => {
    const request = vi.fn().mockResolvedValue({
      workspaces: [
        {
          workspace_path: '/Users/me/project',
          tasks: [
            {
              taskId: 'local-visible-task',
              workspacePath: '/Users/me/project',
              title: 'Fix guidance',
              runtime: 'codex',
              runtimeHandle: {
                threadId: '019ee7f6-456a-78a1-96b1-66451afc310e',
                modelSelection: {
                  modelName: 'local-model:mimo',
                  modelType: 'runtime',
                  options: {
                    collaborationMode: 'plan',
                  },
                },
              },
            },
          ],
        },
      ],
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'device-uuid',
        runtimeInstanceId: 'test-runtime',
      }),
      request,
      subscribe: vi.fn(),
    })

    await expect(services.runtimeWorkApi?.listRuntimeWork()).resolves.toMatchObject({
      projects: [
        {
          deviceWorkspaces: [
            {
              tasks: [
                {
                  taskId: 'local-visible-task',
                  runtimeHandle: {
                    threadId: '019ee7f6-456a-78a1-96b1-66451afc310e',
                  },
                  modelSelection: {
                    modelName: 'local-model:mimo',
                    modelType: 'runtime',
                    options: {
                      collaborationMode: 'plan',
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
    })
  })

  test('preserves numeric runtime task timestamps from local executor lists', async () => {
    const request = vi.fn().mockResolvedValue({
      workspaces: [
        {
          workspace_path: '/Users/me/project',
          tasks: [
            {
              taskId: 'newer-task',
              workspacePath: '/Users/me/project',
              title: 'Newer task',
              runtime: 'codex',
              createdAt: 1780000100000,
              updatedAt: 1780000120000,
              recencyAt: 1780000110000,
            },
            {
              taskId: 'older-task',
              workspacePath: '/Users/me/project',
              title: 'Older task',
              runtime: 'codex',
              created_at: 1780000000000,
              updated_at: 1780000060000,
              recency_at: 1780000050000,
            },
          ],
        },
      ],
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'device-uuid',
        runtimeInstanceId: 'test-runtime',
      }),
      request,
      subscribe: vi.fn(),
    })

    const response = await services.runtimeWorkApi?.listRuntimeWork()
    const tasks = response?.projects[0].deviceWorkspaces[0].tasks

    expect(tasks?.map(task => task.taskId)).toEqual(['newer-task', 'older-task'])
    expect(tasks?.[0]).toMatchObject({
      createdAt: 1780000100000,
      updatedAt: 1780000120000,
      recencyAt: 1780000110000,
    })
    expect(tasks?.[1]).toMatchObject({
      createdAt: 1780000000000,
      updatedAt: 1780000060000,
      recencyAt: 1780000050000,
    })
  })

  test('qualifies native local device snapshots with their current IPC runtime identity', async () => {
    const available = vi.fn().mockResolvedValue({
      running: true,
      ready: true,
      deviceId: 'current-ipc',
      runtimeInstanceId: 'current-runtime',
    })
    const services = createLocalAppServices({
      available,
      request: vi.fn().mockResolvedValue({ runtimeWorktrees: {} }),
      subscribe: vi.fn(),
    })
    const [current] = await services.deviceApi.listDevices()
    expect(getLocalRuntimeSourceIdentity(current)).toEqual({
      deviceId: 'current-ipc',
      runtimeInstanceId: 'current-runtime',
      provenance: 'local-ipc',
    })
    expect(getLocalRuntimeSourceIdentity(JSON.parse(JSON.stringify(current)))).toBeUndefined()

    available.mockRejectedValueOnce(new Error('local IPC unavailable'))
    const [unavailable] = await services.deviceApi.listDevices()
    expect(unavailable).toMatchObject({
      device_id: 'current-ipc',
      runtime_instance_id: null,
      status: 'offline',
    })
    expect(unavailable.local_identity_unresolved).toBeUndefined()
    expect(getLocalRuntimeSourceIdentity(unavailable)).toBeUndefined()

    available.mockResolvedValue({
      running: true,
      ready: true,
      deviceId: 'replacement-ipc',
      runtimeInstanceId: 'replacement-runtime',
    })
    const [replacement] = await services.deviceApi.listDevices()
    expect(getLocalRuntimeSourceIdentity(replacement)).toEqual({
      deviceId: 'replacement-ipc',
      runtimeInstanceId: 'replacement-runtime',
      provenance: 'local-ipc',
    })
  })

  test('keeps local device visible when executor startup fails', async () => {
    const services = createLocalAppServices({
      ensure: vi.fn().mockRejectedValue(new Error('sidecar missing')),
      request: vi.fn(),
      subscribe: vi.fn(),
    })

    await expect(services.deviceApi.listDevices()).resolves.toEqual([
      expect.objectContaining({
        device_id: 'local-device',
        local_identity_unresolved: true,
        name: 'Local Executor',
        status: 'offline',
        device_type: 'local',
        executor_version: '1.8.5',
        bind_shell: 'claudecode',
        error: 'sidecar missing',
      }),
    ])
  })

  test('reports capability errors without changing known device connectivity', async () => {
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request: vi.fn().mockRejectedValue(new Error('Worktree capability discovery failed')),
      subscribe: vi.fn(),
    })
    const [device] = await services.deviceApi.listDevices()
    expect(device).toMatchObject({
      device_id: 'device-uuid',
      status: 'online',
      error: 'Worktree capability discovery failed',
    })
    expect(device.runtime_features).toBeUndefined()
  })

  test('routes runtime task creation and device commands through app ipc', async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.tasks.create') {
        return {
          accepted: true,
          deviceId: 'local-device',
          taskId: 'task-1',
          workspacePath: '/Users/me/project',
          runtime: 'codex',
        }
      }
      if (method === 'device.execute_command') {
        return { success: true, stdout: '/Users/me', stderr: '', exit_code: 0 }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      user: { id: 9, user_name: 'hongyu9', email: 'hongyu9@example.com' },
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      executionDeviceId: 'app-record-1839',
      workspacePath: '/Users/me/project',
      runtimeProjectKey: 'wegent-remote:device-uuid:product',
      runtimeProjectName: 'Product',
      runtimeWorkspaceRoots: ['/Users/me/project', '/Users/me/api'],
      projectInstructions: 'Run focused project tests.',
      projectPlugins: [
        {
          id: 'quality-gate@team-market',
          pluginName: 'quality-gate',
          marketplaceId: 'team-market',
          displayName: 'Quality Gate',
        },
      ],
      cloudProjectId: 'cloud-project-42',
      taskId: 'task-1',
      runtime: 'codex',
      message: 'hello',
      title: 'Hello',
      modelId: 'gpt-5',
      modelOptions: {
        reasoning: 'medium',
        collaborationMode: 'plan',
      },
      collaborationMode: 'plan',
      additionalSkills: [{ name: 'planner', namespace: 'default' }],
      attachments: [
        {
          id: -45,
          filename: 'clipboard.png',
          file_size: 1200,
          mime_type: 'image/png',
          status: 'ready',
          file_extension: '.png',
          created_at: '2026-06-29T00:00:00.000Z',
          local_path: '/Users/me/.wework/workspace/attachments/draft/-45/clipboard.png',
          local_preview_url: '/Users/me/.wework/workspace/attachments/draft/-45/clipboard.png',
        },
      ],
    })
    await services.deviceApi.executeCommand('local-device', {
      command_key: 'home_dir',
      timeout_seconds: 10,
    })

    expect(request).toHaveBeenCalledWith('runtime.tasks.create', {
      deviceId: 'device-uuid',
      executionDeviceId: 'app-record-1839',
      workspacePath: '/Users/me/project',
      runtimeProjectKey: 'product',
      runtimeProjectName: 'Product',
      runtimeWorkspaceRoots: ['/Users/me/project', '/Users/me/api'],
      projectInstructions: 'Run focused project tests.',
      projectPlugins: [
        {
          id: 'quality-gate@team-market',
          pluginName: 'quality-gate',
          marketplaceId: 'team-market',
          displayName: 'Quality Gate',
        },
      ],
      cloudProjectId: 'cloud-project-42',
      taskId: 'task-1',
      runtime: 'codex',
      message: 'hello',
      title: 'Hello',
      modelId: 'gpt-5',
      modelOptions: {
        reasoning: 'medium',
        collaborationMode: 'plan',
      },
      collaborationMode: 'plan',
      additionalSkills: [{ name: 'planner', namespace: 'default' }],
      attachments: [
        {
          id: -45,
          filename: 'clipboard.png',
          file_size: 1200,
          mime_type: 'image/png',
          status: 'ready',
          file_extension: '.png',
          created_at: '2026-06-29T00:00:00.000Z',
          local_path: '/Users/me/.wework/workspace/attachments/draft/-45/clipboard.png',
          local_preview_url: '/Users/me/.wework/workspace/attachments/draft/-45/clipboard.png',
        },
      ],
      runtimeHandle: {
        executionDeviceId: 'app-record-1839',
      },
      executionRequest: expect.objectContaining({
        system_prompt: 'Run focused project tests.',
        project_plugin_ids: ['quality-gate@team-market'],
        task_id: 'task-1',
        subtask_id: expect.any(String),
        team_id: 0,
        team_name: 'Wework',
        user_id: 9,
        user_name: 'hongyu9',
        user: {
          id: 9,
          name: 'hongyu9',
          user_name: 'hongyu9',
          email: 'hongyu9@example.com',
        },
        cloudProjectId: 'cloud-project-42',
        task_title: 'Hello',
        subtask_title: 'Hello - Assistant',
        prompt: 'hello',
        model_config: expect.objectContaining({
          model: 'openai',
          model_id: 'gpt-5',
          wework_model_kind: 'codex-official',
          api_format: 'responses',
          protocol: 'openai-responses',
          runtime_config: {
            codex: {
              use_user_config: true,
              configured: true,
            },
          },
          reasoning: {
            effort: 'medium',
          },
        }),
        workspace: {
          project: {
            source: 'local_path',
            path: '/Users/me/project',
          },
        },
        device_id: 'device-uuid',
        execution_device_id: 'app-record-1839',
        execution_target_type: 'local',
        workspace_source: 'local_path',
        project_workspace_path: '/Users/me/project',
        runtime_project_key: 'product',
        runtime_project_name: 'Product',
        runtime_workspace_roots: ['/Users/me/project', '/Users/me/api'],
        new_session: true,
        collaborationMode: 'plan',
        skill_names: ['planner'],
        preload_skills: [{ name: 'planner', namespace: 'default' }],
        user_selected_skills: [{ name: 'planner', namespace: 'default' }],
        additional_skills: [{ name: 'planner', namespace: 'default' }],
        attachments: [
          {
            id: -45,
            filename: 'clipboard.png',
            original_filename: 'clipboard.png',
            file_size: 1200,
            mime_type: 'image/png',
            status: 'ready',
            subtask_id: expect.any(String),
            file_extension: '.png',
            local_path: '/Users/me/.wework/workspace/attachments/draft/-45/clipboard.png',
            local_preview_url: '/Users/me/.wework/workspace/attachments/draft/-45/clipboard.png',
          },
        ],
      }),
    })
    const creation = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(creation.executionRequest).not.toHaveProperty('collaboration_model')
    expect(request).toHaveBeenCalledWith('device.execute_command', {
      deviceId: 'device-uuid',
      command_key: 'home_dir',
      timeout_seconds: 10,
    })
  })

  test('keeps backend attachment metadata in direct runtime execution requests', async () => {
    const request = vi.fn().mockResolvedValue({
      accepted: true,
      deviceId: 'cloud-device',
      taskId: 'task-cloud-attachment',
      workspacePath: '/workspace/project',
      runtime: 'codex',
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'cloud-device' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'cloud-device',
      workspacePath: '/workspace/project',
      taskId: 'task-cloud-attachment',
      runtime: 'codex',
      message: 'inspect the image',
      attachments: [
        {
          id: 42,
          filename: 'cloud-image.png',
          file_size: 1200,
          mime_type: 'image/png',
          status: 'ready',
          file_extension: '.png',
          created_at: '2026-08-11T00:00:00.000Z',
        },
      ],
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(payload.executionRequest.attachments).toEqual([
      {
        id: 42,
        filename: 'cloud-image.png',
        original_filename: 'cloud-image.png',
        file_size: 1200,
        mime_type: 'image/png',
        status: 'ready',
        subtask_id: expect.any(String),
        file_extension: '.png',
      },
    ])
  })

  test('runs Claude Code through the ordinary runtime task conversation API', async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.tasks.create') {
        return {
          accepted: true,
          deviceId: 'device-uuid',
          taskId: 'claude-task',
          workspacePath: '/Users/me/project',
          runtime: 'claude_code',
        }
      }
      return { accepted: true }
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'claude-task',
      runtime: 'claude_code',
      runtimeExecutablePath: '/Users/me/.local/bin/claude',
      message: 'hello',
      title: 'Claude',
    })
    await services.runtimeWorkApi?.sendRuntimeMessage({
      address: {
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'claude-task',
        runtime: 'claude_code',
      },
      message: 'continue',
    })

    const createPayload = request.mock.calls.find(
      ([method]) => method === 'runtime.tasks.create'
    )?.[1]
    const sendPayload = request.mock.calls.find(([method]) => method === 'runtime.tasks.send')?.[1]

    expect(createPayload.runtime).toBe('claude_code')
    expect(createPayload.executionRequest.bot).toEqual([{ id: 0, shell_type: 'ClaudeCode' }])
    expect(createPayload.executionRequest.runtime_executable_path).toBe(
      '/Users/me/.local/bin/claude'
    )
    expect(createPayload.executionRequest.model_config).toEqual({})
    expect(createPayload).not.toHaveProperty('friendlyTitleExecutionRequest')
    expect(sendPayload.address.runtime).toBe('claude_code')
    expect(sendPayload.executionRequest.bot).toEqual([{ id: 0, shell_type: 'ClaudeCode' }])
    expect(sendPayload.executionRequest.model_config).toEqual({})
  })

  test('keeps a prepared model_config and applies the selected runtime options', async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.tasks.create') {
        return {
          accepted: true,
          deviceId: 'local-device',
          taskId: 'task-1',
          workspacePath: '/Users/me/project',
          runtime: 'codex',
        }
      }
      return {}
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      user: { id: 9, user_name: 'hongyu9', email: 'hongyu9@example.com' },
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      cloudProjectId: 'cloud-project-42',
      taskId: 'task-1',
      runtime: 'codex',
      message: 'run the scan',
      title: 'Scan',
      modelId: 'wecode-kimi',
      modelConfig: {
        base_url: 'https://gateway.example/api/runtime-work/llm-responses-proxy',
        api_key: 'short-lived-token',
        codex_catalog_model_id: 'wework-kimi-k2-7',
        codex_responses_compat_proxy: true,
        reasoning: { effort: 'high' },
      },
      modelOptions: {
        reasoning: 'low',
        speed: 'fast',
      },
    })

    expect(request).toHaveBeenCalledWith(
      'runtime.tasks.create',
      expect.objectContaining({
        executionRequest: expect.objectContaining({
          model_config: expect.objectContaining({
            base_url: 'https://gateway.example/api/runtime-work/llm-responses-proxy',
            api_key: 'short-lived-token',
            codex_catalog_model_id: 'wework-kimi-k2-7',
            reasoning: { effort: 'low' },
            service_tier: 'fast',
          }),
        }),
      })
    )
  })

  test('rejects local runtime task creation without a workspace path', async () => {
    const request = vi.fn()
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await expect(
      services.runtimeWorkApi?.createRuntimeTask({
        deviceId: 'local-device',
        runtime: 'codex',
        message: 'hello',
      })
    ).rejects.toThrow('workspacePath is required')
    expect(request).not.toHaveBeenCalled()
  })

  test('resolves a remote sidebar project identity on its cloud executor', async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.tasks.list') {
        return {
          success: true,
          workspaces: [
            {
              workspacePath: '/srv/project',
              label: 'Remote project',
              workspaceSource: 'local',
              projectKey: '/srv/project',
              projectKind: 'local',
              projectSource: 'local_project',
              projectRoots: ['/srv/project'],
              tasks: [],
            },
          ],
        }
      }
      return {
        accepted: true,
        deviceId: 'cloud-device',
        taskId: 'task-1',
        workspacePath: '/srv/project',
        runtime: 'codex',
      }
    })
    const runtimeApi = createRuntimeWorkApiFromIpc(request, async () => 'cloud-device', {
      resolveDeviceId: async () => 'cloud-device',
      transportLabel: 'Cloud',
      user: AUTHENTICATED_CLOUD_USER,
    })

    await runtimeApi.createRuntimeTask({
      schemaVersion: 2,
      deviceId: 'cloud-device',
      runtimeProjectKey: 'wegent-remote:cloud-device:%2Fsrv%2Fproject',
      runtimeProjectName: 'Remote project',
      runtime: 'codex',
      message: 'hello',
    })

    expect(request).toHaveBeenCalledWith(
      'runtime.tasks.create',
      expect.objectContaining({
        schemaVersion: 2,
        deviceId: 'cloud-device',
        runtimeProjectKey: '/srv/project',
        runtimeProjectName: 'Remote project',
        workspacePath: '/srv/project',
        message: 'hello',
      }),
      'cloud-device'
    )
  })

  test('resolves a backend project binding inside the Local Compiler', async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.tasks.list') {
        return {
          projects: [
            {
              project: {
                key: 'local-project',
                id: 7,
                name: 'Local project',
                kind: 'local',
                source: 'local_project',
                roots: [{ path: '/Users/me/project' }],
              },
              deviceWorkspaces: [
                {
                  id: 9,
                  projectId: 7,
                  deviceId: 'device-uuid',
                  deviceName: 'Local Executor',
                  deviceStatus: 'online',
                  workspacePath: '/Users/me/project',
                  mapped: true,
                  available: true,
                  tasks: [],
                },
              ],
            },
          ],
          chats: [],
          totalTasks: 0,
        }
      }
      return {
        accepted: true,
        deviceId: 'device-uuid',
        taskId: 'task-1',
        workspacePath: '/Users/me/project',
        runtime: 'codex',
      }
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      schemaVersion: 2,
      taskId: 'task-1',
      deviceId: 'local-device',
      projectId: 7,
      runtime: 'codex',
      message: 'hello',
    })

    const createPayload = request.mock.calls.find(
      ([method]) => method === 'runtime.tasks.create'
    )?.[1]
    expect(createPayload).toEqual(
      expect.objectContaining({
        schemaVersion: 2,
        projectId: 7,
        workspacePath: '/Users/me/project',
      })
    )
  })

  test('resolves an inherited task workspace inside the Local Compiler', async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.tasks.list') {
        return {
          projects: [
            {
              project: {
                key: 'local-project',
                id: 7,
                name: 'Local project',
                kind: 'local',
                source: 'local_project',
                roots: [{ path: '/Users/me/project' }],
              },
              deviceWorkspaces: [
                {
                  id: 9,
                  projectId: 7,
                  deviceId: 'device-uuid',
                  deviceName: 'Local Executor',
                  deviceStatus: 'online',
                  workspacePath: '/Users/me/project',
                  mapped: true,
                  available: true,
                  tasks: [
                    {
                      taskId: 'source-task',
                      title: 'Source',
                      runtime: 'codex',
                      workspacePath: '/Users/me/project/.worktrees/source',
                    },
                  ],
                },
              ],
            },
          ],
          chats: [],
          totalTasks: 1,
        }
      }
      return {
        accepted: true,
        deviceId: 'device-uuid',
        taskId: 'task-2',
        workspacePath: '/Users/me/project/.worktrees/source',
        runtime: 'codex',
      }
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      schemaVersion: 2,
      taskId: 'task-2',
      deviceId: 'local-device',
      workspaceSourceTask: {
        deviceId: 'device-uuid',
        taskId: 'source-task',
      },
      runtimeProjectKey: 'wegent-remote:device-uuid:local-project',
      runtime: 'codex',
      message: 'continue',
    })

    const createPayload = request.mock.calls.find(
      ([method]) => method === 'runtime.tasks.create'
    )?.[1]
    expect(createPayload).toEqual(
      expect.objectContaining({
        workspacePath: '/Users/me/project/.worktrees/source',
        workspaceSourceTask: {
          deviceId: 'device-uuid',
          taskId: 'source-task',
        },
        runtimeProjectKey: 'local-project',
        executionRequest: expect.objectContaining({
          runtime_project_key: 'local-project',
        }),
      })
    )
  })

  test('creates a standalone conversation workspace inside the Local Compiler', async () => {
    const request = vi
      .fn()
      .mockImplementation(async (method: string, data: Record<string, unknown>) => {
        if (method === 'device.execute_command' && data.command_key === 'home_dir') {
          return { success: true, stdout: '/Users/me', stderr: '', exit_code: 0 }
        }
        if (method === 'device.execute_command' && data.command_key === 'mkdir_p') {
          return { success: true, stdout: '', stderr: '', exit_code: 0 }
        }
        if (method === 'runtime.tasks.create') {
          return {
            accepted: true,
            deviceId: 'device-uuid',
            taskId: 'task-standalone',
            workspacePath: data.workspacePath,
            runtime: 'codex',
          }
        }
        return {}
      })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    const response = await services.runtimeWorkApi?.createRuntimeTask({
      schemaVersion: 2,
      taskId: 'task-standalone',
      deviceId: 'local-device',
      standaloneChatWorkspace: true,
      runtime: 'codex',
      message: 'standalone task',
    })

    const createPayload = request.mock.calls.find(
      ([method]) => method === 'runtime.tasks.create'
    )?.[1]
    expect(createPayload.workspacePath).toContain('/Users/me/Documents/Codex/')
    expect(request).toHaveBeenCalledWith('device.execute_command', {
      deviceId: 'device-uuid',
      command_key: 'mkdir_p',
      args: [createPayload.workspacePath],
      timeout_seconds: 15,
      max_output_bytes: 4096,
    })
    expect(response?.workspacePath).toBe(createPayload.workspacePath)
  })

  test('persists projectless automations as standalone chat workspaces', async () => {
    const request = vi
      .fn()
      .mockImplementation(async (method: string, data: Record<string, unknown>) => {
        if (method === 'runtime.automations.create') {
          return { automation: data.automation }
        }
        return {}
      })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.automationApi?.createAutomation({
      source: 'local',
      name: 'Projectless automation',
      prompt: 'Say hello',
      schedule: { type: 'interval', value: 1, unit: 'hours' },
      timezone: 'Asia/Shanghai',
      enabled: true,
      conversationMode: 'independent',
      notificationPolicy: 'all_runs',
      taskRequest: {
        deviceId: 'local-device',
        standaloneChatWorkspace: true,
        runtime: 'codex',
        message: 'Say hello',
        initialGoal: {
          objective: 'Say hello',
          status: 'active',
          tokenBudget: null,
        },
      },
    })

    expect(request).toHaveBeenCalledWith(
      'runtime.automations.create',
      {
        automation: expect.objectContaining({
          taskPayload: expect.objectContaining({
            standaloneChatWorkspace: true,
            initialGoal: {
              objective: 'Say hello',
              status: 'active',
              tokenBudget: null,
            },
            executionRequest: expect.objectContaining({
              standalone_chat_workspace: true,
            }),
          }),
        }),
      },
      'local-device'
    )
    const automationPayload = request.mock.calls[0]?.[1]?.automation.taskPayload
    expect(automationPayload).not.toHaveProperty('workspacePath')
    expect(automationPayload.executionRequest).not.toHaveProperty('project_workspace_path')
  })

  test('persists stable automation intent and compiles its project binding', async () => {
    const request = vi
      .fn()
      .mockImplementation(async (method: string, data: Record<string, unknown>) => {
        if (method === 'runtime.tasks.list') {
          return {
            projects: [
              {
                project: {
                  key: 'product',
                  id: 7,
                  name: 'Product',
                  kind: 'local',
                  source: 'local_project',
                  roots: [{ path: '/Users/me/product' }],
                },
                deviceWorkspaces: [
                  {
                    id: 9,
                    projectId: null,
                    deviceId: 'device-uuid',
                    deviceName: 'Local Executor',
                    deviceStatus: 'online',
                    workspacePath: '/Users/me/product',
                    mapped: true,
                    available: true,
                    tasks: [],
                  },
                ],
              },
            ],
            chats: [],
            totalTasks: 0,
          }
        }
        if (method === 'runtime.automations.create') {
          return { automation: data.automation }
        }
        return {}
      })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.automationApi?.createAutomation({
      source: 'local',
      name: 'Bound automation',
      prompt: 'Inspect the project',
      schedule: { type: 'interval', value: 1, unit: 'hours' },
      timezone: 'Asia/Shanghai',
      enabled: true,
      conversationMode: 'independent',
      notificationPolicy: 'attention_only',
      taskRequest: {
        schemaVersion: 2,
        deviceId: 'local-device',
        runtimeProjectKey: 'product',
        runtimeProjectName: 'Product',
        runtimeWorkspaceRoots: ['/Users/me/product'],
        runtime: 'codex',
        message: 'Inspect the project',
      },
    })

    const automation = request.mock.calls.find(
      ([method]) => method === 'runtime.automations.create'
    )?.[1].automation
    expect(automation.notificationPolicy).toBe('attention_only')
    expect(automation.taskRequest).toEqual(
      expect.objectContaining({
        schemaVersion: 2,
        deviceId: 'local-device',
        runtimeProjectKey: 'product',
        runtimeProjectName: 'Product',
        runtimeWorkspaceRoots: ['/Users/me/product'],
      })
    )
    expect(automation.taskRequest).not.toHaveProperty('workspacePath')
    expect(automation.taskPayload).toEqual(
      expect.objectContaining({
        schemaVersion: 2,
        deviceId: 'local-device',
        runtimeProjectKey: 'product',
        workspacePath: '/Users/me/product',
      })
    )
  })

  test('defers git worktree creation to the local runtime scheduler', async () => {
    const worktreePath = '/Users/me/.wework/workspace/worktrees/task-1/project'
    const request = vi
      .fn()
      .mockImplementation(async (method: string, data: Record<string, unknown>) => {
        if (method === 'device.execute_command') {
          if (data.command_key === 'git_is_worktree') {
            return { success: true, stdout: 'true', stderr: '', exit_code: 0 }
          }
        }
        if (method === 'runtime.tasks.create') {
          return {
            accepted: true,
            taskId: 'task-1',
            workspacePath: worktreePath,
            runtime: 'codex',
            runtimeHandle: {
              modelSelection: {
                modelName: 'local-model:mimo',
                modelType: 'runtime',
              },
            },
          }
        }
        return {}
      })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    const response = await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-1',
      runtime: 'codex',
      message: 'hello',
      title: 'Hello',
      execution: {
        workspace: {
          source: 'git_worktree',
        },
      },
    })

    const createPayload = request.mock.calls.find(
      ([method]) => method === 'runtime.tasks.create'
    )?.[1]
    expect(response?.workspacePath).toBe(worktreePath)
    expect(response?.runtimeHandle).toEqual({
      modelSelection: {
        modelName: 'local-model:mimo',
        modelType: 'runtime',
      },
    })
    expect(request).toHaveBeenCalledWith(
      'device.execute_command',
      {
        deviceId: 'device-uuid',
        command_key: 'git_is_worktree',
        args: ['/Users/me/project'],
        timeout_seconds: 15,
      },
      undefined,
      { priority: 'foreground' }
    )
    expect(request).not.toHaveBeenCalledWith('runtime.worktrees.prepare', expect.anything())
    expect(createPayload).toEqual(
      expect.objectContaining({
        deviceId: 'device-uuid',
        workspacePath: '/Users/me/project',
        execution: {
          workspace: {
            source: 'git_worktree',
            path: '/Users/me/project',
          },
        },
        executionRequest: expect.objectContaining({
          workspace_source: 'git_worktree',
          project_workspace_path: '/Users/me/project',
          workspace: {
            project: {
              source: 'git_worktree',
              path: '/Users/me/project',
            },
          },
        }),
      })
    )
  })

  test('passes an explicit worktree branch when creating a local runtime task', async () => {
    const worktreePath = '/Users/me/.wework/workspace/worktrees/task-1/project'
    const request = vi
      .fn()
      .mockImplementation(async (method: string, data: Record<string, unknown>) => {
        if (method === 'device.execute_command') {
          if (data.command_key === 'git_is_worktree') {
            return { success: true, stdout: 'true', stderr: '', exit_code: 0 }
          }
        }
        if (method === 'runtime.tasks.create') {
          return {
            accepted: true,
            taskId: 'task-1',
            workspacePath: worktreePath,
            runtime: 'codex',
          }
        }
        return {}
      })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-1',
      runtime: 'codex',
      message: 'hello',
      title: 'Hello',
      execution: {
        workspace: {
          source: 'git_worktree',
          branch: 'develop',
        },
      },
    })

    const createPayload = request.mock.calls.find(
      ([method]) => method === 'runtime.tasks.create'
    )?.[1]
    expect(request).not.toHaveBeenCalledWith('runtime.worktrees.prepare', expect.anything())
    expect(createPayload).toEqual(
      expect.objectContaining({
        workspacePath: '/Users/me/project',
        execution: {
          workspace: {
            source: 'git_worktree',
            path: '/Users/me/project',
            branch: 'develop',
          },
        },
        executionRequest: expect.objectContaining({
          workspace: {
            project: {
              source: 'git_worktree',
              path: '/Users/me/project',
              branch: 'develop',
            },
          },
        }),
      })
    )
  })

  test('builds the shared execution request for local runtime sends', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      resolveCloudDeviceId: async () => 'app-record-42',
    })

    await services.runtimeWorkApi?.sendRuntimeMessage({
      address: {
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'task-1',
      },
      message: 'continue',
      clientUserMessageId: 'runtime-local-pane-1',
      cloudProjectId: 'cloud-project-42',
      origin: {
        type: 'board_task',
        cloudProjectId: 'cloud-project-42',
        loopItemId: 'ISSUE-42',
      },
      modelId: 'gpt-5.4',
      modelOptions: {
        collaborationMode: 'default',
        reasoning: 'extra_high',
        summary: 'concise',
        speed: 'fast',
      },
      attachments: [
        {
          id: -46,
          filename: 'follow-up.png',
          file_size: 640,
          mime_type: 'image/png',
          status: 'ready',
          file_extension: '.png',
          created_at: '2026-06-29T00:00:00.000Z',
          local_path: '/Users/me/.wework/workspace/attachments/draft/-46/follow-up.png',
          local_preview_url: '/Users/me/.wework/workspace/attachments/draft/-46/follow-up.png',
        },
      ],
    })

    const sendPayload = request.mock.calls.find(([method]) => method === 'runtime.tasks.send')?.[1]
    expect(sendPayload).toEqual(
      expect.objectContaining({
        taskId: 'task-1',
        address: {
          deviceId: 'device-uuid',
          workspacePath: '/Users/me/project',
          taskId: 'task-1',
        },
        message: 'continue',
        clientUserMessageId: 'runtime-local-pane-1',
        cloudProjectId: 'cloud-project-42',
        origin: {
          type: 'board_task',
          cloudProjectId: 'cloud-project-42',
          loopItemId: 'ISSUE-42',
        },
        collaborationMode: 'default',
        modelOptions: {
          collaborationMode: 'default',
          reasoning: 'xhigh',
          summary: 'concise',
          speed: 'fast',
        },
        attachments: [
          {
            id: -46,
            filename: 'follow-up.png',
            file_size: 640,
            mime_type: 'image/png',
            status: 'ready',
            file_extension: '.png',
            created_at: '2026-06-29T00:00:00.000Z',
            local_path: '/Users/me/.wework/workspace/attachments/draft/-46/follow-up.png',
            local_preview_url: '/Users/me/.wework/workspace/attachments/draft/-46/follow-up.png',
          },
        ],
        executionRequest: expect.objectContaining({
          task_id: 'task-1',
          subtask_id: expect.any(String),
          prompt: 'continue',
          client_user_message_id: 'runtime-local-pane-1',
          model_config: expect.objectContaining({
            model: 'openai',
            model_id: 'gpt-5.4',
            api_format: 'responses',
            protocol: 'openai-responses',
            runtime_config: {
              codex: {
                use_user_config: true,
                configured: true,
              },
            },
            reasoning: {
              effort: 'xhigh',
              summary: 'concise',
            },
            service_tier: 'fast',
          }),
          project_workspace_path: '/Users/me/project',
          workspace: {
            project: {
              source: 'local_path',
              path: '/Users/me/project',
            },
          },
          device_id: 'device-uuid',
          execution_device_id: 'app-record-42',
          execution_target_type: 'local',
          workspace_source: 'local_path',
          new_session: false,
          cloudProjectId: 'cloud-project-42',
          origin: {
            type: 'board_task',
            cloudProjectId: 'cloud-project-42',
            loopItemId: 'ISSUE-42',
          },
          collaborationMode: 'default',
          attachments: [
            {
              id: -46,
              filename: 'follow-up.png',
              original_filename: 'follow-up.png',
              file_size: 640,
              mime_type: 'image/png',
              status: 'ready',
              subtask_id: expect.any(String),
              file_extension: '.png',
              local_path: '/Users/me/.wework/workspace/attachments/draft/-46/follow-up.png',
              local_preview_url: '/Users/me/.wework/workspace/attachments/draft/-46/follow-up.png',
            },
          ],
        }),
      })
    )
    expect(sendPayload).not.toHaveProperty('message_id')
    expect(sendPayload).not.toHaveProperty('modelId')
  })

  test('builds the shared execution request for local interrupt-and-send', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      cloudModelGateway: {
        baseUrl: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
        apiKey: 'cloud-login-token',
      },
    })

    await services.runtimeWorkApi?.interruptAndSendRuntimeMessage({
      address: {
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'task-1',
      },
      message: 'stop and use this direction',
      clientUserMessageId: 'runtime-interrupt-1',
      modelId: 'shared-model',
      modelType: 'user',
      modelOptions: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
      },
    })

    const payload = request.mock.calls.find(
      ([method]) => method === 'runtime.tasks.interrupt_and_send'
    )?.[1]
    expect(payload).toEqual(
      expect.objectContaining({
        taskId: 'task-1',
        address: {
          deviceId: 'device-uuid',
          workspacePath: '/Users/me/project',
          taskId: 'task-1',
        },
        message: 'stop and use this direction',
        clientUserMessageId: 'runtime-interrupt-1',
        executionRequest: expect.objectContaining({
          prompt: 'stop and use this direction',
          client_user_message_id: 'runtime-interrupt-1',
          new_session: false,
          model_config: expect.objectContaining({
            model_id: 'shared-model',
            codex_catalog_model_id: 'wework-gpt-6.1-sol',
            base_url: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
            api_key: 'cloud-login-token',
            default_headers: {
              'X-Wegent-Model-Type': 'user',
              'X-Wegent-Model-Namespace': 'default',
              'X-Wegent-Model-User-Id': '42',
              'X-Wegent-Upstream-Header-wecode-executor': 'codex',
              'X-Wegent-Upstream-Header-wecode-source': 'wegent-local',
            },
          }),
        }),
      })
    )
    expect(payload).not.toHaveProperty('modelId')
  })

  test('routes last user message edits through the local runtime rollback method', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.rollbackRuntimeTask({
      address: {
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'task-1',
      },
      message: 'edited question',
      messageId: 'user-last',
      clientUserMessageId: 'user-edited',
      retrySourceTurnId: 'turn-last',
      modelId: 'gpt-5.4',
      modelOptions: {
        collaborationMode: 'default',
        reasoning: 'high',
      },
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.rollback')?.[1]
    expect(payload).toEqual(
      expect.objectContaining({
        taskId: 'task-1',
        address: {
          deviceId: 'device-uuid',
          workspacePath: '/Users/me/project',
          taskId: 'task-1',
        },
        message: 'edited question',
        messageId: 'user-last',
        clientUserMessageId: 'user-edited',
        retrySourceTurnId: 'turn-last',
        collaborationMode: 'default',
        modelOptions: {
          collaborationMode: 'default',
          reasoning: 'high',
        },
        executionRequest: expect.objectContaining({
          task_id: 'task-1',
          subtask_id: expect.any(String),
          prompt: 'edited question',
          client_user_message_id: 'user-edited',
          new_session: false,
          model_config: expect.objectContaining({
            model: 'openai',
            model_id: 'gpt-5.4',
            api_format: 'responses',
            protocol: 'openai-responses',
          }),
          project_workspace_path: '/Users/me/project',
        }),
      })
    )
    expect(payload).not.toHaveProperty('modelId')
  })

  test('uses local model settings for create and continue execution requests', async () => {
    const ollama = saveLocalModelConfig({
      id: 'ollama',
      displayName: 'Ollama GPT',
      modelId: 'gpt-oss:20b',
      baseUrl: 'http://localhost:11434/v1',
      contextWindow: 128000,
      maxOutputTokens: 16000,
      catalogReady: true,
    })
    const lmstudio = saveLocalModelConfig({
      id: 'lmstudio',
      displayName: 'LM Studio',
      modelId: 'qwen3-coder',
      baseUrl: 'http://localhost:1234/v1',
      apiKey: 'real-key',
      webSearchMode: 'cached',
      imageGenerationEnabled: true,
      catalogReady: true,
    })
    const custom = saveLocalModelConfig({
      id: 'custom',
      displayName: 'Custom Gateway',
      modelId: 'custom-model',
      baseUrl: 'http://localhost:9876/api',
      requestPath: '/respond',
      catalogReady: true,
    })
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-1',
      runtime: 'codex',
      message: 'hello',
      title: 'Hello',
      modelId: ollama.codexCatalogModelId,
    })
    await services.runtimeWorkApi?.sendRuntimeMessage({
      address: {
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'task-1',
      },
      message: 'continue',
      modelId: ollama.codexCatalogModelId,
    })
    await services.runtimeWorkApi?.sendRuntimeMessage({
      address: {
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'task-1',
      },
      message: 'secure continue',
      modelId: lmstudio.codexCatalogModelId,
    })
    await services.runtimeWorkApi?.sendRuntimeMessage({
      address: {
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'task-1',
      },
      message: 'custom continue',
      modelId: custom.codexCatalogModelId,
    })

    const createPayload = request.mock.calls.find(
      ([method]) => method === 'runtime.tasks.create'
    )?.[1]
    const sendPayloads = request.mock.calls
      .filter(([method]) => method === 'runtime.tasks.send')
      .map(([, payload]) => payload)
    const createModelConfig = createPayload.executionRequest.model_config
    const continueModelConfig = sendPayloads[0].executionRequest.model_config
    const keyedModelConfig = sendPayloads[1].executionRequest.model_config
    const customModelConfig = sendPayloads[2].executionRequest.model_config

    expect(continueModelConfig).toEqual(createModelConfig)
    expect(sendPayloads.map(payload => payload.modelSelection)).toEqual([
      { modelName: ollama.codexCatalogModelId, modelType: null, options: {} },
      { modelName: lmstudio.codexCatalogModelId, modelType: null, options: {} },
      { modelName: custom.codexCatalogModelId, modelType: null, options: {} },
    ])
    expect(createModelConfig).toEqual(
      expect.objectContaining({
        model: 'openai',
        model_id: 'gpt-oss:20b',
        api_format: 'responses',
        protocol: 'openai-responses',
        base_url: 'http://localhost:11434/v1',
        responses_url: 'http://localhost:11434/v1/responses',
        api_key: 'dummy',
        model_context_window: 128000,
        max_output_tokens: 16000,
        web_search: 'disabled',
        image_generation: false,
        codex_responses_compat_proxy: true,
        runtime_config: {
          codex: {
            use_user_config: false,
            configured: false,
          },
        },
      })
    )
    expect(keyedModelConfig).toEqual(
      expect.objectContaining({
        model_id: 'qwen3-coder',
        base_url: 'http://localhost:1234/v1',
        api_key: 'real-key',
        web_search: 'cached',
        image_generation: true,
        codex_responses_compat_proxy: true,
      })
    )
    expect(customModelConfig).toEqual(
      expect.objectContaining({
        model_id: 'custom-model',
        base_url: 'http://localhost:9876/api',
        responses_url: 'http://localhost:9876/api/respond',
        codex_responses_compat_proxy: true,
      })
    )
  })

  test('sends configured model settings without leaking local proxy to a cloud device', async () => {
    saveLocalProxyUrl('http://127.0.0.1:7890')
    saveLocalModelConfig({
      id: 'cloud-ollama',
      displayName: 'Cloud Ollama',
      modelId: 'qwen3-coder',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'cloud-device-key',
      catalogReady: false,
    })
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.codex.app_server.restart') return { restarted: true }
      if (method === 'runtime.codex.models.list') {
        return { data: [{ id: 'wework-custom-cloud-ollama' }] }
      }
      return { accepted: true }
    })
    const requestModelCatalogSync = vi.fn(async ({ sync }: { sync: () => Promise<void> }) => {
      await sync()
      return true
    })
    const runtimeApi = createRuntimeWorkApiFromIpc(request, async () => 'cloud-device', {
      resolveDeviceId: async () => 'cloud-device',
      transportLabel: 'Cloud',
      user: AUTHENTICATED_CLOUD_USER,
      syncConfiguredModelCatalog: true,
      requestModelCatalogSync,
      resolveDeviceName: () => 'Cloud Executor',
    })

    await runtimeApi.createRuntimeTask({
      deviceId: 'cloud-device',
      workspacePath: '/workspace/project',
      taskId: 'cloud-task',
      runtime: 'codex',
      message: 'hello from cloud',
      modelId: 'local-model:cloud-ollama',
    })
    await runtimeApi.sendRuntimeMessage({
      address: {
        deviceId: 'cloud-device',
        workspacePath: '/workspace/project',
        taskId: 'cloud-task',
      },
      message: 'continue from cloud',
      modelId: 'local-model:cloud-ollama',
    })
    await runtimeApi.setRuntimeSupervisor({
      address: {
        deviceId: 'cloud-device',
        workspacePath: '/workspace/project',
        taskId: 'cloud-task',
      },
      mode: 'auto',
      modelSelection: {
        modelName: 'local-model:cloud-ollama',
        modelType: 'runtime',
        options: {},
      },
      intervalSeconds: 30,
    })

    const createPayload = request.mock.calls.find(
      ([method]) => method === 'runtime.tasks.create'
    )?.[1]
    const sendPayload = request.mock.calls.find(([method]) => method === 'runtime.tasks.send')?.[1]
    const supervisorPayload = request.mock.calls.find(
      ([method]) => method === 'runtime.tasks.supervisor.set'
    )?.[1]
    const expectedModelConfig = expect.objectContaining({
      model_id: 'qwen3-coder',
      base_url: 'http://localhost:11434/v1',
      responses_url: 'http://localhost:11434/v1/responses',
      api_key: 'cloud-device-key',
      codex_responses_compat_proxy: true,
    })

    expect(createPayload.executionRequest.model_config).toEqual(expectedModelConfig)
    expect(sendPayload.executionRequest.model_config).toEqual(expectedModelConfig)
    expect(supervisorPayload.modelConfig).toEqual(expectedModelConfig)
    for (const modelConfig of [
      createPayload.executionRequest.model_config,
      sendPayload.executionRequest.model_config,
      supervisorPayload.modelConfig,
    ]) {
      expect(modelConfig).not.toHaveProperty('proxy')
      expect(modelConfig.runtime_config?.codex).not.toEqual(
        expect.objectContaining({
          use_proxy: true,
          proxy_configured: true,
        })
      )
    }
    expect(requestModelCatalogSync).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'cloud-device',
        deviceName: 'Cloud Executor',
        modelName: 'Cloud Ollama',
      })
    )
    expect(request).toHaveBeenCalledWith(
      'runtime.codex.catalog.custom.write',
      {
        models: [
          expect.objectContaining({
            slug: 'wework-custom-cloud-ollama',
          }),
        ],
      },
      'cloud-device'
    )
    expect(request).toHaveBeenCalledWith(
      'runtime.codex.app_server.restart',
      { ifIdle: true },
      'cloud-device'
    )
    expect(request).toHaveBeenCalledWith(
      'runtime.codex.models.list',
      { includeHidden: true },
      'cloud-device'
    )
    expect(request).toHaveBeenCalledWith('runtime.tasks.create', expect.any(Object), 'cloud-device')
    expect(request).toHaveBeenCalledWith('runtime.tasks.send', expect.any(Object), 'cloud-device')
    expect(requestModelCatalogSync).toHaveBeenCalledTimes(1)
    expect(listLocalModelConfigs()[0]).toMatchObject({
      id: 'cloud-ollama',
      catalogReady: false,
    })
  })

  test('stores stand-in schedules without eagerly resolving a workspace or model', async () => {
    const request = vi.fn().mockImplementation(async (method, payload) => {
      if (method === 'runtime.automations.create') return { automation: payload.automation }
      throw new Error(`Unexpected eager dependency: ${method}`)
    })
    const prepareRuntimeModel = vi.fn()
    const automationApi = createAutomationApiFromIpc(request, request, {
      resolveDeviceId: async () => 'local-device',
      prepareRuntimeModel,
    })
    await automationApi.createAutomation({
      source: 'local',
      name: 'Review tomorrow',
      prompt: 'Review progress',
      schedule: { type: 'interval', value: 1, unit: 'days' },
      timezone: 'UTC',
      enabled: true,
      conversationMode: 'continue_thread',
      notificationPolicy: 'attention_only',
      taskRequest: {
        deviceId: 'local-device',
        runtime: 'codex',
        message: 'Review progress',
        standInOwner: { userId: 7, roleId: '@primary' },
      },
      continuationPayload: {
        address: { deviceId: 'local-device', taskId: 'original-work' },
        message: 'Review progress',
      },
    })
    expect(prepareRuntimeModel).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith(
      'runtime.automations.create',
      {
        automation: expect.objectContaining({
          taskRequest: {
            schemaVersion: 2,
            deviceId: 'local-device',
            message: 'Review progress',
            standInOwner: { userId: 7, roleId: '@primary' },
          },
          taskPayload: {},
          continuationPayload: { taskId: 'original-work' },
        }),
      },
      'local-device'
    )
  })

  test('builds cloud automation payloads without leaking the local proxy', async () => {
    saveLocalProxyUrl('http://127.0.0.1:7890')
    saveLocalModelConfig({
      id: 'cloud-automation-task',
      displayName: 'Cloud Automation Task',
      modelId: 'qwen3-coder-task',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'cloud-device-key',
      catalogReady: false,
    })
    saveLocalModelConfig({
      id: 'cloud-automation-continuation',
      displayName: 'Cloud Automation Continuation',
      modelId: 'qwen3-coder-continuation',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'cloud-device-key',
      catalogReady: false,
    })
    const request = vi
      .fn()
      .mockImplementation(async (method: string, data: Record<string, unknown>) => {
        if (method === 'runtime.codex.app_server.restart') return { restarted: true }
        if (method === 'runtime.codex.models.list') {
          return {
            data: [
              { id: 'wework-custom-cloud-automation-task' },
              { id: 'wework-custom-cloud-automation-continuation' },
            ],
          }
        }
        if (method === 'runtime.automations.create') return { automation: data.automation }
        return { saved: true }
      })
    const runtimeApi = createRuntimeWorkApiFromIpc(request, async () => 'cloud-device', {
      resolveDeviceId: async () => 'cloud-device',
      syncConfiguredModelCatalog: true,
      requestModelCatalogSync: async ({ sync }) => {
        await sync()
        return true
      },
    })
    const prepareRuntimeModel = vi.fn(data => runtimeApi.prepareRuntimeModel(data))
    const automationApi = createAutomationApiFromIpc(
      request,
      (method, data) => request(method, data as Record<string, unknown>),
      {
        resolveDeviceId: async () => 'cloud-device',
        syncConfiguredModelCatalog: true,
        prepareRuntimeModel,
      },
      'cloud-device',
      'cloud'
    )

    await automationApi.createAutomation({
      source: 'cloud',
      name: 'Cloud automation',
      prompt: 'Run remotely',
      schedule: { type: 'interval', value: 1, unit: 'hours' },
      timezone: 'UTC',
      enabled: true,
      conversationMode: 'continue_thread',
      notificationPolicy: 'all_runs',
      taskRequest: {
        deviceId: 'cloud-device',
        workspacePath: '/workspace/project',
        runtime: 'codex',
        message: 'Run remotely',
        modelId: 'local-model:cloud-automation-task',
      },
      continuationPayload: {
        address: {
          deviceId: 'cloud-device',
          workspacePath: '/workspace/project',
          taskId: 'cloud-task',
        },
        message: 'Continue remotely',
        modelId: 'local-model:cloud-automation-continuation',
      },
    })

    const automation = request.mock.calls.find(
      ([method]) => method === 'runtime.automations.create'
    )?.[1].automation
    expect(automation.taskPayload.executionRequest.model_config).toMatchObject({
      model_id: 'qwen3-coder-task',
      api_key: 'cloud-device-key',
    })
    expect(automation.continuationPayload.executionRequest.model_config).toMatchObject({
      model_id: 'qwen3-coder-continuation',
      api_key: 'cloud-device-key',
    })
    expect(automation.taskPayload.executionRequest.model_config).not.toHaveProperty('proxy')
    expect(automation.continuationPayload.executionRequest.model_config).not.toHaveProperty('proxy')
    expect(prepareRuntimeModel).toHaveBeenCalledWith({
      deviceId: 'cloud-device',
      modelId: 'local-model:cloud-automation-task',
      runtime: 'codex',
    })
    expect(prepareRuntimeModel).toHaveBeenCalledWith({
      deviceId: 'cloud-device',
      modelId: 'local-model:cloud-automation-continuation',
      runtime: undefined,
    })
    const methods = request.mock.calls.map(([method]) => method)
    expect(methods.indexOf('runtime.codex.catalog.custom.write')).toBeLessThan(
      methods.indexOf('runtime.automations.create')
    )
    expect(methods.indexOf('runtime.codex.app_server.restart')).toBeLessThan(
      methods.indexOf('runtime.automations.create')
    )
    expect(methods.indexOf('runtime.codex.models.list')).toBeLessThan(
      methods.indexOf('runtime.automations.create')
    )
  })

  test('does not create a cloud automation when model catalog synchronization is cancelled', async () => {
    saveLocalModelConfig({
      id: 'cloud-automation-cancelled',
      displayName: 'Cloud Automation Cancelled',
      modelId: 'cancelled-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogReady: false,
    })
    const request = vi.fn()
    const runtimeApi = createRuntimeWorkApiFromIpc(request, async () => 'cloud-device', {
      resolveDeviceId: async () => 'cloud-device',
      syncConfiguredModelCatalog: true,
      requestModelCatalogSync: vi.fn().mockResolvedValue(false),
    })
    const automationApi = createAutomationApiFromIpc(
      request,
      (method, data) => request(method, data as Record<string, unknown>),
      {
        resolveDeviceId: async () => 'cloud-device',
        syncConfiguredModelCatalog: true,
        prepareRuntimeModel: data => runtimeApi.prepareRuntimeModel(data),
      },
      'cloud-device',
      'cloud'
    )

    await expect(
      automationApi.createAutomation({
        source: 'cloud',
        name: 'Cancelled automation',
        prompt: 'Do not save',
        schedule: { type: 'interval', value: 1, unit: 'hours' },
        timezone: 'UTC',
        enabled: true,
        conversationMode: 'independent',
        notificationPolicy: 'all_runs',
        taskRequest: {
          deviceId: 'cloud-device',
          workspacePath: '/workspace/project',
          runtime: 'codex',
          message: 'Do not save',
          modelId: 'local-model:cloud-automation-cancelled',
        },
      })
    ).rejects.toThrow()
    expect(request).not.toHaveBeenCalledWith(
      'runtime.automations.create',
      expect.anything(),
      'cloud-device'
    )
  })

  test('does not create a cloud automation when synchronized model verification fails', async () => {
    saveLocalModelConfig({
      id: 'cloud-automation-missing',
      displayName: 'Cloud Automation Missing',
      modelId: 'missing-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogReady: false,
    })
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.codex.app_server.restart') return { restarted: true }
      if (method === 'runtime.codex.models.list') return { data: [] }
      return { saved: true }
    })
    const runtimeApi = createRuntimeWorkApiFromIpc(request, async () => 'cloud-device', {
      resolveDeviceId: async () => 'cloud-device',
      syncConfiguredModelCatalog: true,
      requestModelCatalogSync: async ({ sync }) => {
        await sync()
        return true
      },
    })
    const automationApi = createAutomationApiFromIpc(
      request,
      (method, data) => request(method, data as Record<string, unknown>),
      {
        resolveDeviceId: async () => 'cloud-device',
        syncConfiguredModelCatalog: true,
        prepareRuntimeModel: data => runtimeApi.prepareRuntimeModel(data),
      },
      'cloud-device',
      'cloud'
    )

    await expect(
      automationApi.createAutomation({
        source: 'cloud',
        name: 'Missing automation',
        prompt: 'Do not save',
        schedule: { type: 'interval', value: 1, unit: 'hours' },
        timezone: 'UTC',
        enabled: true,
        conversationMode: 'independent',
        notificationPolicy: 'all_runs',
        taskRequest: {
          deviceId: 'cloud-device',
          workspacePath: '/workspace/project',
          runtime: 'codex',
          message: 'Do not save',
          modelId: 'local-model:cloud-automation-missing',
        },
      })
    ).rejects.toThrow()
    expect(request).not.toHaveBeenCalledWith(
      'runtime.automations.create',
      expect.anything(),
      'cloud-device'
    )
  })

  test('synchronizes the same configured catalog independently for each cloud device', async () => {
    saveLocalModelConfig({
      id: 'cloud-multi-device',
      displayName: 'Cloud multi-device',
      modelId: 'multi-device-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogReady: true,
    })
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.codex.app_server.restart') return { restarted: true }
      if (method === 'runtime.codex.models.list') {
        return { data: [{ id: 'wework-custom-cloud-multi-device' }] }
      }
      return { saved: true }
    })
    const requestModelCatalogSync = vi.fn(async ({ sync }: { sync: () => Promise<void> }) => {
      await sync()
      return true
    })
    const runtimeApi = createRuntimeWorkApiFromIpc(request, async () => 'device-a', {
      resolveDeviceId: async data => String(data.deviceId),
      transportLabel: 'Cloud',
      user: AUTHENTICATED_CLOUD_USER,
      syncConfiguredModelCatalog: true,
      requestModelCatalogSync,
    })

    await runtimeApi.prepareRuntimeModel({
      deviceId: 'device-a',
      modelId: 'local-model:cloud-multi-device',
    })
    await runtimeApi.prepareRuntimeModel({
      deviceId: 'device-b',
      modelId: 'local-model:cloud-multi-device',
    })

    expect(requestModelCatalogSync).toHaveBeenCalledTimes(2)
    expect(
      request.mock.calls.filter(([method]) => method === 'runtime.codex.catalog.custom.write')
    ).toEqual([
      expect.arrayContaining([
        'runtime.codex.catalog.custom.write',
        expect.any(Object),
        'device-a',
      ]),
      expect.arrayContaining([
        'runtime.codex.catalog.custom.write',
        expect.any(Object),
        'device-b',
      ]),
    ])
    expect(request.mock.calls.filter(([method]) => method === 'runtime.codex.models.list')).toEqual(
      [
        ['runtime.codex.models.list', { includeHidden: true }, 'device-a'],
        ['runtime.codex.models.list', { includeHidden: true }, 'device-b'],
      ]
    )
  })

  test('does not send when cloud model catalog synchronization is cancelled', async () => {
    saveLocalModelConfig({
      id: 'cloud-cancelled',
      displayName: 'Cloud Cancelled',
      modelId: 'cancelled-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogReady: true,
    })
    const request = vi.fn()
    const runtimeApi = createRuntimeWorkApiFromIpc(request, async () => 'cloud-device', {
      resolveDeviceId: async () => 'cloud-device',
      transportLabel: 'Cloud',
      user: AUTHENTICATED_CLOUD_USER,
      syncConfiguredModelCatalog: true,
      requestModelCatalogSync: vi.fn().mockResolvedValue(false),
    })

    await expect(
      runtimeApi.prepareRuntimeModel({
        deviceId: 'cloud-device',
        modelId: 'local-model:cloud-cancelled',
      })
    ).resolves.toBe(false)
    expect(request).not.toHaveBeenCalled()
  })

  test('does not reuse an in-flight catalog confirmation after the catalog changes', async () => {
    saveLocalModelConfig({
      id: 'cloud-changing',
      displayName: 'Cloud Changing',
      modelId: 'changing-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogReady: true,
    })
    const confirmations: Array<(confirmed: boolean) => void> = []
    const requestModelCatalogSync = vi.fn(
      () =>
        new Promise<boolean>(resolve => {
          confirmations.push(resolve)
        })
    )
    const runtimeApi = createRuntimeWorkApiFromIpc(vi.fn(), async () => 'cloud-device', {
      resolveDeviceId: async () => 'cloud-device',
      transportLabel: 'Cloud',
      user: AUTHENTICATED_CLOUD_USER,
      syncConfiguredModelCatalog: true,
      requestModelCatalogSync,
    })

    const firstPrepare = runtimeApi.prepareRuntimeModel({
      deviceId: 'cloud-device',
      modelId: 'local-model:cloud-changing',
    })
    await vi.waitFor(() => expect(requestModelCatalogSync).toHaveBeenCalledTimes(1))

    saveLocalModelConfig({
      id: 'cloud-changing',
      displayName: 'Cloud Changing v2',
      modelId: 'changing-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogReady: true,
    })
    const secondPrepare = runtimeApi.prepareRuntimeModel({
      deviceId: 'cloud-device',
      modelId: 'local-model:cloud-changing',
    })
    await vi.waitFor(() => expect(requestModelCatalogSync).toHaveBeenCalledTimes(2))

    confirmations[0](false)
    confirmations[1](false)
    await expect(firstPrepare).resolves.toBe(false)
    await expect(secondPrepare).resolves.toBe(false)
  })

  test('serializes catalog writes per device and applies only the latest configuration', async () => {
    const firstConfig = saveLocalModelConfig({
      id: 'cloud-serialized',
      displayName: 'Cloud Serialized v1',
      modelId: 'serialized-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogReady: true,
    })
    const syncRequests: Array<{
      sync: () => Promise<void>
      resolve: (confirmed: boolean) => void
    }> = []
    const requestModelCatalogSync = vi.fn(
      ({ sync }: { sync: () => Promise<void> }) =>
        new Promise<boolean>(resolve => {
          syncRequests.push({ sync, resolve })
        })
    )
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.codex.app_server.restart') return { restarted: true }
      if (method === 'runtime.codex.models.list') {
        return { data: [{ id: 'wework-custom-cloud-serialized' }] }
      }
      return { saved: true }
    })
    const runtimeApi = createRuntimeWorkApiFromIpc(request, async () => 'cloud-device', {
      resolveDeviceId: async () => 'cloud-device',
      transportLabel: 'Cloud',
      user: AUTHENTICATED_CLOUD_USER,
      syncConfiguredModelCatalog: true,
      requestModelCatalogSync,
    })

    const firstPrepare = runtimeApi.prepareRuntimeModel({
      deviceId: 'cloud-device',
      modelId: 'local-model:cloud-serialized',
    })
    await vi.waitFor(() => expect(syncRequests).toHaveLength(1))
    saveLocalModelConfig({
      id: 'cloud-serialized',
      displayName: 'Cloud Serialized v2',
      modelId: 'serialized-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogEntry: {
        ...firstConfig.catalogEntry,
        display_name: 'Cloud Serialized v2',
      },
      catalogReady: true,
    })
    const secondPrepare = runtimeApi.prepareRuntimeModel({
      deviceId: 'cloud-device',
      modelId: 'local-model:cloud-serialized',
    })
    await vi.waitFor(() => expect(syncRequests).toHaveLength(2))

    await syncRequests[1].sync()
    syncRequests[1].resolve(true)
    await expect(secondPrepare).resolves.toBe(true)
    await syncRequests[0].sync()
    syncRequests[0].resolve(true)
    await expect(firstPrepare).resolves.toBe(true)

    await expect(
      runtimeApi.prepareRuntimeModel({
        deviceId: 'cloud-device',
        modelId: 'local-model:cloud-serialized',
      })
    ).resolves.toBe(true)
    expect(requestModelCatalogSync).toHaveBeenCalledTimes(2)
    const catalogWrites = request.mock.calls.filter(
      ([method]) => method === 'runtime.codex.catalog.custom.write'
    )
    expect(catalogWrites).toHaveLength(1)
    expect(catalogWrites[0][1]).toEqual({
      models: [
        expect.objectContaining({
          slug: 'wework-custom-cloud-serialized',
          display_name: 'Cloud Serialized v2',
        }),
      ],
    })
  })

  test('reports a busy cloud Codex without forcing a restart', async () => {
    saveLocalModelConfig({
      id: 'cloud-busy',
      displayName: 'Cloud Busy',
      modelId: 'busy-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogReady: true,
    })
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.codex.app_server.restart') {
        return { restarted: false, requiresConfirmation: true }
      }
      return { saved: true }
    })
    const runtimeApi = createRuntimeWorkApiFromIpc(request, async () => 'cloud-device', {
      resolveDeviceId: async () => 'cloud-device',
      transportLabel: 'Cloud',
      user: AUTHENTICATED_CLOUD_USER,
      syncConfiguredModelCatalog: true,
      requestModelCatalogSync: async ({ sync }) => {
        await sync()
        return true
      },
    })

    await expect(
      runtimeApi.prepareRuntimeModel({
        deviceId: 'cloud-device',
        modelId: 'local-model:cloud-busy',
      })
    ).rejects.toThrow('正在运行')
    expect(request).toHaveBeenCalledWith(
      'runtime.codex.app_server.restart',
      { ifIdle: true },
      'cloud-device'
    )
  })

  test('rejects the send when the restarted cloud Codex does not list the selected model', async () => {
    saveLocalModelConfig({
      id: 'cloud-missing',
      displayName: 'Cloud Missing',
      modelId: 'missing-model',
      baseUrl: 'http://localhost:11434/v1',
      catalogReady: true,
    })
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === 'runtime.codex.app_server.restart') return { restarted: true }
      if (method === 'runtime.codex.models.list') return { data: [{ id: 'another-model' }] }
      return { saved: true }
    })
    const runtimeApi = createRuntimeWorkApiFromIpc(request, async () => 'cloud-device', {
      resolveDeviceId: async () => 'cloud-device',
      transportLabel: 'Cloud',
      user: AUTHENTICATED_CLOUD_USER,
      syncConfiguredModelCatalog: true,
      requestModelCatalogSync: async ({ sync }) => {
        await sync()
        return true
      },
    })

    await expect(
      runtimeApi.sendRuntimeMessage({
        address: {
          deviceId: 'cloud-device',
          workspacePath: '/workspace/project',
          taskId: 'cloud-task',
        },
        message: 'must not send',
        modelId: 'local-model:cloud-missing',
      })
    ).rejects.toThrow('重启后未加载目标模型')
    expect(request).not.toHaveBeenCalledWith(
      'runtime.tasks.send',
      expect.anything(),
      'cloud-device'
    )
  })

  test.each([
    ['deepseek-v4-flash', 'wework-deepseek-v4-flash'],
    ['deepseek-v4-pro', 'wework-deepseek-v4-pro'],
  ])(
    'uses compatible %s Responses tools by default with high reasoning',
    async (modelId, catalogModelId) => {
      saveLocalModelConfig({
        id: modelId,
        providerProfileId: 'deepseek',
        displayName: modelId,
        modelId,
        baseUrl: 'https://api.deepseek.com',
        apiFormat: 'openai-responses',
        requestPath: '/responses',
        apiKey: 'deepseek-key',
        contextWindow: 1_048_576,
        codexCatalogModelId: catalogModelId,
      })
      const request = vi.fn().mockResolvedValue({ accepted: true })
      const services = createLocalAppServices({
        ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
        request,
        subscribe: vi.fn(),
      })

      await services.runtimeWorkApi?.createRuntimeTask({
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: `task-${modelId}`,
        runtime: 'codex',
        message: 'hello',
        title: 'DeepSeek',
        modelId: `local-model:${modelId}`,
      })

      const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
      expect(payload.executionRequest.model_config).toEqual(
        expect.objectContaining({
          model_id: modelId,
          base_url: 'https://api.deepseek.com',
          responses_url: 'https://api.deepseek.com/responses',
          upstream_api_format: 'openai-responses',
          tool_profile: 'function',
          codex_catalog_model_id: catalogModelId,
          native_tool_search: false,
          native_namespace_tools: false,
          model_context_window: 1_048_576,
          reasoning: { effort: 'high' },
        })
      )
      expect(payload.executionRequest.model_config).not.toHaveProperty('vision_sidecar')
    }
  )

  test('bridges Codex tools for a standard Responses local model', async () => {
    saveLocalModelConfig({
      id: 'azure-standard-responses',
      providerProfileId: 'custom',
      displayName: 'Azure Responses',
      modelId: 'gpt-deployment',
      baseUrl: 'https://azure.example/openai/v1',
      apiFormat: 'openai-responses',
      codexToolCompatibility: 'standard',
      toolProfile: 'custom',
      requestPath: '/responses',
      apiKey: 'azure-key',
      catalogReady: true,
    })
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-azure-standard-responses',
      runtime: 'codex',
      message: 'hello',
      title: 'Azure Responses',
      modelId: 'local-model:azure-standard-responses',
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(payload.executionRequest.model_config).toEqual(
      expect.objectContaining({
        upstream_api_format: 'openai-responses',
        native_tool_search: false,
        native_namespace_tools: false,
      })
    )
  })

  test('routes DeepSeek images through a configured vision proxy model', async () => {
    const visionCatalog = createDefaultLocalModelCatalogEntry({
      id: 'vision',
      displayName: 'Vision',
      toolProfile: 'custom',
    })
    visionCatalog.input_modalities = ['text', 'image']
    saveLocalModelConfig({
      id: 'vision',
      providerProfileId: 'custom',
      displayName: 'Vision',
      modelId: 'vision-model',
      baseUrl: 'https://vision.example/v1',
      apiFormat: 'openai-responses',
      requestPath: '/responses',
      apiKey: 'vision-key',
      catalogEntry: visionCatalog,
    })
    saveLocalModelConfig({
      id: 'deepseek-vision',
      providerProfileId: 'deepseek',
      displayName: 'DeepSeek V4 Flash',
      modelId: 'deepseek-v4-flash',
      baseUrl: 'https://api.deepseek.com',
      apiFormat: 'openai-responses',
      requestPath: '/responses',
      apiKey: 'deepseek-key',
      codexCatalogModelId: 'wework-deepseek-v4-flash',
      visionModelConfigId: 'vision',
    })
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-deepseek-vision',
      runtime: 'codex',
      message: 'inspect the screenshot',
      title: 'DeepSeek Vision',
      modelId: 'local-model:deepseek-vision',
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(payload.executionRequest.model_config).toEqual(
      expect.objectContaining({
        codex_catalog_model_id: 'wework-deepseek-v4-flash',
        vision_sidecar: {
          proxy: { url: null },
          enabled: true,
          request_url: 'https://vision.example/v1/responses',
          api_format: 'openai-responses',
          api_key: 'vision-key',
          model_id: 'vision-model',
          max_descriptions_per_turn: 8,
          timeout_ms: 45_000,
        },
      })
    )
  })

  test('uses selected Codex provider for local runtime execution requests', async () => {
    const resolveProxy = vi.fn().mockResolvedValue(null)
    window.weworkElectronNetwork = { resolveProxy }
    const request = vi.fn().mockImplementation(async (method, params) => {
      if (method === 'codex.app_server_request' && params.method === 'config/read') {
        return {
          config: {
            model_providers: { 'wecode-openai': { base_url: 'https://provider.example/v1' } },
          },
        }
      }
      return { accepted: true }
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })
    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-1',
      runtime: 'codex',
      message: 'hello',
      title: 'Hello',
      modelId: 'Doubao-Seed-2.0-pro-260215',
      modelOptions: {
        codexProviderId: 'wecode-openai',
        codexProviderName: 'wecode openai',
        codexProviderType: 'provider',
      },
    })
    await services.runtimeWorkApi?.sendRuntimeMessage({
      address: {
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'task-1',
      },
      message: 'continue',
      modelId: 'Doubao-Seed-2.0-pro-260215',
      modelOptions: {
        codexProviderId: 'wecode-openai',
        codexProviderName: 'wecode openai',
        codexProviderType: 'provider',
      },
    })

    const createPayload = request.mock.calls.find(
      ([method]) => method === 'runtime.tasks.create'
    )?.[1]
    const sendPayload = request.mock.calls.find(([method]) => method === 'runtime.tasks.send')?.[1]

    expect(createPayload.executionRequest.model_config).toEqual(
      expect.objectContaining({
        model: 'openai',
        model_id: 'Doubao-Seed-2.0-pro-260215',
        wework_model_kind: 'codex-provider',
        api_format: 'responses',
        protocol: 'openai-responses',
        model_provider: 'wecode-openai',
        runtime_config: {
          codex: {
            use_user_config: true,
            configured: true,
          },
        },
      })
    )
    expect(resolveProxy).toHaveBeenCalledWith('https://provider.example/v1/responses')
    expect(createPayload.executionRequest.model_config).not.toHaveProperty('base_url')
    expect(createPayload.executionRequest.model_config).not.toHaveProperty('api_key')
    expect(sendPayload.executionRequest.model_config).toEqual(
      createPayload.executionRequest.model_config
    )
  })

  test.each([
    undefined,
    { startNewSession: true, expectedThreadId: 'previous-thread' },
    { startNewSession: false, expectedThreadId: 'previous-thread' },
  ])('preserves a session boundary in the final Runtime IPC payload: %j', async boundary => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi!.sendRuntimeMessage({
      address: { deviceId: 'local-device', taskId: 'stand-in-chat-9-primary' },
      message: 'Continue with the selected model',
      modelId: 'gpt-6.1-sol',
      modelType: 'runtime',
      modelOptions: { codexProviderId: 'openai', codexProviderType: 'official' },
      ...boundary,
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.send')?.[1]
    expect(payload).toMatchObject({
      taskId: 'stand-in-chat-9-primary',
      modelSelection: { modelName: 'gpt-6.1-sol', modelType: 'runtime' },
      executionRequest: {
        prompt: 'Continue with the selected model',
        model_config: { model_id: 'gpt-6.1-sol' },
      },
    })
    if (boundary) {
      expect(payload).toMatchObject(boundary)
    } else {
      expect(payload).not.toHaveProperty('startNewSession')
      expect(payload).not.toHaveProperty('expectedThreadId')
    }
  })

  test('keeps official Codex classification when OpenAI provider metadata is present', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })
    await services.runtimeWorkApi?.sendRuntimeMessage({
      address: {
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'task-1',
      },
      message: 'continue',
      modelId: 'gpt-5.5',
      modelOptions: {
        codexProviderId: 'openai',
        codexProviderName: 'OpenAI',
        codexProviderType: 'official',
        permissionMode: 'full-access',
      },
    })

    const sendPayload = request.mock.calls.find(([method]) => method === 'runtime.tasks.send')?.[1]

    expect(sendPayload.executionRequest.model_config).toEqual(
      expect.objectContaining({
        model: 'openai',
        model_id: 'gpt-5.5',
        wework_model_kind: 'codex-official',
        model_provider: 'openai',
        provider_name: 'OpenAI',
      })
    )
    expect(sendPayload.executionRequest.runtime_permission_profile).toBe(':danger-full-access')
  })

  test('builds execution fields from a saved cloud reference outside the catalog', () => {
    expect(
      assignmentCloudExecutionFields(null, {
        runtime: 'codex',
        source: 'cloud',
        provider: 'openai-responses',
        model_id: 'hidden-cloud-model',
        cloud_model: {
          name: 'hidden-cloud-model',
          type: 'group',
          namespace: 'team-a',
          resource_user_id: 7,
        },
      })
    ).toEqual({
      modelId: 'hidden-cloud-model',
      modelType: 'group',
      modelOptions: {
        weworkCloudModelNamespace: 'team-a',
        weworkCloudModelResourceUserId: '7',
      },
    })
    expect(
      assignmentCloudExecutionFields(null, {
        runtime: 'codex',
        source: 'native',
        provider: 'openai',
        model_id: 'native-model',
      })
    ).toBeNull()
  })

  test('validates the identity of a resolved hidden cloud model', async () => {
    const reference = {
      name: 'hidden-cloud-model',
      type: 'group' as const,
      namespace: 'team-a',
      resource_user_id: 7,
    }
    const resolved = {
      name: 'hidden-cloud-model',
      type: 'group' as const,
      namespace: 'team-a',
      resourceUserId: 7,
      config: { protocol: 'openai', apiFormat: 'chat/completions' },
    }
    await expect(
      resolveAssignmentCloudModel(null, reference, vi.fn().mockResolvedValue(resolved))
    ).resolves.toEqual(resolved)
    await expect(
      resolveAssignmentCloudModel(
        null,
        reference,
        vi.fn().mockResolvedValue({ ...resolved, namespace: 'team-b' })
      )
    ).rejects.toThrow('RUNNER_MODEL_UNAVAILABLE')
    await expect(
      resolveAssignmentCloudModel(null, reference, vi.fn().mockRejectedValue(new Error('offline')))
    ).rejects.toThrow('RUNNER_MODEL_UNAVAILABLE')
    await expect(resolveAssignmentCloudModel(null, null)).resolves.toBeNull()
    const catalogModel = { ...resolved, type: 'public' as const }
    await expect(
      resolveAssignmentCloudModel(
        catalogModel,
        null,
        vi.fn().mockRejectedValue(new Error('unused'))
      )
    ).resolves.toEqual(catalogModel)
  })

  test('prepares model identity before fencing and keeps transport failures after the fence', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      cloudModelGateway: {
        baseUrl: 'https://cloud.example/api/runtime-work/llm-responses-proxy',
        apiKey: 'test-token',
      },
    })
    const data = {
      deviceId: 'local-device',
      workspacePath: '/tmp/project',
      taskId: 'task-1',
      runtime: 'codex' as const,
      message: 'run',
      modelId: 'shared-model',
      modelType: 'public' as const,
    }
    const beforeDispatch = vi.fn(async () => {
      expect(request.mock.calls.some(([method]) => method === 'runtime.tasks.create')).toBe(false)
    })
    await expect(services.runtimeWorkApi!.createRuntimeTask(data, beforeDispatch)).rejects.toThrow(
      'Cloud model identity is incomplete'
    )
    expect(beforeDispatch).not.toHaveBeenCalled()
    expect(request.mock.calls.some(([method]) => method === 'runtime.tasks.create')).toBe(false)
    const valid = {
      ...data,
      modelOptions: { weworkCloudModelNamespace: 'default', weworkCloudModelResourceUserId: '0' },
    }
    const fenceError = new Error('Execution is no longer dispatchable')
    await expect(
      services.runtimeWorkApi!.createRuntimeTask(valid, async () => {
        throw fenceError
      })
    ).rejects.toBe(fenceError)
    expect(request.mock.calls.some(([method]) => method === 'runtime.tasks.create')).toBe(false)
    const transportError = new Error('Runtime connection closed')
    request.mockImplementation(async method => {
      if (method === 'runtime.tasks.create') throw transportError
      return { accepted: true }
    })
    await expect(services.runtimeWorkApi!.createRuntimeTask(valid, beforeDispatch)).rejects.toBe(
      transportError
    )
    expect(beforeDispatch).toHaveBeenCalledOnce()
    expect(request.mock.calls.some(([method]) => method === 'runtime.tasks.create')).toBe(true)
  })

  test('builds cloud model gateway config without resolving credentials', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      cloudModelGateway: {
        baseUrl: 'https://cloud.example.com/custom/api/runtime-work/llm-responses-proxy',
        apiKey: 'cloud-login-token',
        backendUrl: 'https://cloud.example.com/custom',
      },
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-1',
      runtime: 'codex',
      message: 'hello',
      title: 'Hello',
      modelId: 'shared-model',
      modelType: 'user',
      modelOptions: {
        weworkCloudModelCodexRequestMode: 'passthrough',
        reasoning: 'high',
        summary: 'detailed',
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelContextWindow: '1048576',
        weworkCloudModelMaxOutputTokens: '96000',
      },
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(payload.executionRequest.model_config).toEqual(
      expect.objectContaining({
        model: 'openai',
        model_id: 'shared-model',
        codex_request_mode: 'passthrough',
        reasoning: { effort: 'high', summary: 'detailed' },
        api_format: 'responses',
        tool_profile: 'function',
        protocol: 'openai-responses',
        base_url: 'https://cloud.example.com/custom/api/runtime-work/llm-responses-proxy',
        api_key: 'cloud-login-token',
        model_context_window: 1048576,
        max_output_tokens: 96000,
        codex_responses_compat_proxy: true,
        default_headers: {
          'X-Wegent-Model-Type': 'user',
          'X-Wegent-Model-Namespace': 'default',
          'X-Wegent-Model-User-Id': '42',
          'X-Wegent-Upstream-Header-wecode-executor': 'codex',
          'X-Wegent-Upstream-Header-wecode-source': 'wegent-local',
        },
        runtime_config: {
          codex: {
            use_user_config: false,
            configured: true,
          },
        },
      })
    )
    expect(payload.executionRequest.mcp_servers).toEqual([])
    expect(payload.executionRequest).toEqual(
      expect.objectContaining({
        backend_url: 'https://cloud.example.com/custom',
        auth_token: 'cloud-login-token',
      })
    )
    expect(request).not.toHaveBeenCalledWith('runtime.models.resolve', expect.anything())
  })

  test('routes cloud model images through the configured cloud vision sidecar', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      cloudModelGateway: {
        baseUrl: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
        apiKey: 'cloud-login-token',
      },
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-1',
      runtime: 'codex',
      message: 'describe the image',
      title: 'Vision',
      modelId: 'primary-cloud-model',
      modelType: 'user',
      modelOptions: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelCodexCatalogModelId: 'wework-deepseek-v4-pro',
        weworkCloudVisionSidecar:
          '{"modelName":"cloud-vision","modelType":"user","namespace":"default","resourceUserId":77,"apiFormat":"openai-responses"}',
      },
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(payload.executionRequest.model_config).toEqual(
      expect.objectContaining({
        codex_catalog_model_id: 'wework-deepseek-v4-pro',
        vision_sidecar: {
          proxy: { url: null },
          enabled: true,
          request_url: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy/responses',
          api_format: 'openai-responses',
          api_key: 'cloud-login-token',
          model_id: 'cloud-vision',
          default_headers: {
            'X-Wegent-Model-Type': 'user',
            'X-Wegent-Model-Namespace': 'default',
            'X-Wegent-Model-User-Id': '77',
            'X-Wegent-Upstream-Header-wecode-executor': 'codex',
            'X-Wegent-Upstream-Header-wecode-source': 'wegent-local',
          },
          max_descriptions_per_turn: 8,
          timeout_ms: 45000,
        },
      })
    )
  })

  test('drives a non-Responses cloud vision sidecar through the same gateway route', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      cloudModelGateway: {
        baseUrl: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
        apiKey: 'cloud-login-token',
      },
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      teamId: 0,
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-anthropic-sidecar',
      runtime: 'codex',
      message: 'describe the image',
      title: 'Text-only primary with Anthropic sidecar',
      modelId: 'text-only-primary',
      modelType: 'public',
      modelOptions: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '0',
        weworkCloudVisionSidecar:
          '{"modelName":"kimi-k2.5-vision","modelType":"public","namespace":"default","resourceUserId":0,"apiFormat":"anthropic-messages"}',
      },
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(payload.executionRequest.model_config.vision_sidecar).toEqual({
      proxy: { url: null },
      enabled: true,
      request_url: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy/responses',
      api_format: 'anthropic-messages',
      api_key: 'cloud-login-token',
      model_id: 'kimi-k2.5-vision',
      default_headers: {
        'X-Wegent-Model-Type': 'public',
        'X-Wegent-Model-Namespace': 'default',
        'X-Wegent-Model-User-Id': '0',
        'X-Wegent-Upstream-Header-wecode-executor': 'codex',
        'X-Wegent-Upstream-Header-wecode-source': 'wegent-local',
      },
      max_descriptions_per_turn: 8,
      timeout_ms: 45000,
    })
  })

  test('rejects a cloud vision sidecar reference that is not a supported protocol', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      cloudModelGateway: {
        baseUrl: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
        apiKey: 'cloud-login-token',
      },
    })

    await expect(
      services.runtimeWorkApi?.createRuntimeTask({
        teamId: 0,
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'task-bad-sidecar',
        runtime: 'codex',
        message: 'describe the image',
        title: 'Bad sidecar',
        modelId: 'text-only-primary',
        modelType: 'public',
        modelOptions: {
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
          weworkCloudVisionSidecar:
            '{"modelName":"vision","modelType":"public","namespace":"default","resourceUserId":0,"apiFormat":"gemini-generate-content"}',
        },
      })
    ).rejects.toThrow('Cloud vision sidecar reference is invalid')
  })

  test('does not configure cloud vision delegation without an explicit reference', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      cloudModelGateway: {
        baseUrl: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
        apiKey: 'cloud-login-token',
      },
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-text-only-deepseek',
      runtime: 'codex',
      message: 'text only',
      title: 'DeepSeek text only',
      modelId: 'deepseek-v4-pro-responses',
      modelType: 'public',
      modelOptions: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '0',
        weworkCloudModelCodexCatalogModelId: 'wework-deepseek-v4-pro',
      },
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(payload.executionRequest.model_config).toEqual(
      expect.objectContaining({
        codex_catalog_model_id: 'wework-deepseek-v4-pro',
      })
    )
    expect(payload.executionRequest.model_config).not.toHaveProperty('vision_sidecar')
  })

  test('builds cloud model gateway config with upstream_api_format for chat-completions protocol', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      cloudModelGateway: {
        baseUrl: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
        apiKey: 'cloud-login-token',
      },
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-1',
      runtime: 'codex',
      message: 'hello',
      title: 'Hello',
      modelId: 'shared-model',
      modelType: 'user',
      modelOptions: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelUpstreamApiFormat: 'openai-chat-completions',
        weworkCloudModelCodexCatalogModelId: 'wework-kimi-k3',
      },
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(payload.executionRequest.model_config).toEqual(
      expect.objectContaining({
        model: 'openai',
        model_id: 'shared-model',
        codex_catalog_model_id: 'wework-kimi-k3',
        api_format: 'responses',
        upstream_api_format: 'openai-chat-completions',
        native_tool_search: false,
        native_namespace_tools: false,
        tool_profile: 'function',
        protocol: 'openai-responses',
        base_url: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
        api_key: 'cloud-login-token',
        default_headers: {
          'X-Wegent-Model-Type': 'user',
          'X-Wegent-Model-Namespace': 'default',
          'X-Wegent-Model-User-Id': '42',
          'X-Wegent-Upstream-Header-wecode-executor': 'codex',
          'X-Wegent-Upstream-Header-wecode-source': 'wegent-local',
        },
        runtime_config: {
          codex: {
            use_user_config: false,
            configured: true,
          },
        },
      })
    )
  })

  test.each(['openai-responses', 'openai-chat-completions', 'anthropic-messages'])(
    'routes Claude cloud models through the protocol bridge for %s',
    async upstreamApiFormat => {
      const request = vi.fn().mockResolvedValue({ accepted: true })
      const services = createLocalAppServices({
        ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
        request,
        subscribe: vi.fn(),
        cloudModelGateway: {
          baseUrl: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
          apiKey: 'cloud-login-token',
        },
      })
      await services.runtimeWorkApi?.createRuntimeTask({
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'claude-cloud',
        runtime: 'claude_code',
        message: 'hello',
        modelId: 'shared-model',
        modelType: 'user',
        modelOptions: {
          weworkCloudModelNamespace: 'team',
          weworkCloudModelResourceUserId: '42',
          weworkCloudModelUpstreamApiFormat: upstreamApiFormat,
        },
      })
      const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
      expect(payload.executionRequest.model_config).toEqual(
        expect.objectContaining({
          model_id: 'shared-model',
          upstream_api_format: upstreamApiFormat,
          base_url: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
          api_key: 'cloud-login-token',
          default_headers: {
            'X-Wegent-Model-Type': 'user',
            'X-Wegent-Model-Namespace': 'team',
            'X-Wegent-Model-User-Id': '42',
            'X-Wegent-Upstream-Header-wecode-executor': 'claudecode',
            'X-Wegent-Upstream-Header-wecode-source': 'wegent-local',
          },
        })
      )
      expect(payload.executionRequest.model_config).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
    }
  )

  test('passes native Responses tool capabilities to the executor', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      cloudModelGateway: {
        baseUrl: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
        apiKey: 'cloud-login-token',
      },
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-native-responses',
      runtime: 'codex',
      message: 'build a site',
      title: 'Native Responses',
      modelId: 'gpt-5.6-sol',
      modelType: 'user',
      modelOptions: {
        weworkCloudModelNamespace: 'default',
        weworkCloudModelResourceUserId: '42',
        weworkCloudModelUpstreamApiFormat: 'openai-responses',
        weworkCloudModelNativeToolSearch: 'true',
        weworkCloudModelNativeNamespaceTools: 'true',
      },
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(payload.executionRequest.model_config).toEqual(
      expect.objectContaining({
        model_id: 'gpt-5.6-sol',
        upstream_api_format: 'openai-responses',
        native_tool_search: true,
        native_namespace_tools: true,
      })
    )
  })

  test('uses the managed project-space capability for a private Issue task', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      cloudModelGateway: {
        baseUrl: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
        apiKey: 'cloud-login-token',
        backendUrl: 'https://cloud.example.com',
      },
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-issue-context',
      runtime: 'codex',
      message: '[$WORK-806](wework-issue://default-work-items/WORK-806) 处理这个问题',
      cloudProjectId: 'default-work-items',
      origin: {
        type: 'board_task',
        cloudProjectId: 'default-work-items',
        loopItemId: 'WORK-806',
        projectStore: 'backend',
      },
      additionalContext: {
        projectSpaceIssue: {
          kind: 'application',
          value: 'Current space: default-work-items; current Issue: WORK-806.',
        },
      },
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(payload.executionRequest.mcp_servers).toEqual([])
  })

  test.each(['manager', 'executor', 'member'])(
    'uses managed project-space tools for the %s dispatch role',
    async dispatchRole => {
      const request = vi.fn().mockResolvedValue({ accepted: true })
      const services = createLocalAppServices({
        ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
        request,
        subscribe: vi.fn(),
        cloudModelGateway: {
          baseUrl: 'https://cloud.example.com/api/runtime-work/llm-responses-proxy',
          apiKey: 'cloud-login-token',
          backendUrl: 'https://cloud.example.com',
        },
      })

      await services.runtimeWorkApi?.createRuntimeTask({
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: `task-${dispatchRole}-context`,
        runtime: 'codex',
        message: '处理当前 Issue',
        cloudProjectId: 'default-work-items',
        origin: {
          type: 'board_task',
          cloudProjectId: 'default-work-items',
          loopItemId: 'WORK-806',
          dispatchRole,
        },
        additionalContext: {
          projectSpaceIssue: {
            kind: 'application',
            value: 'Current space: default-work-items; current Issue: WORK-806.',
          },
        },
      })

      const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
      expect(payload.executionRequest.mcp_servers).toEqual([])
    }
  )

  test('automatically deploys and emphasizes dws for a DingTalk AI Table project', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.createRuntimeTask({
      deviceId: 'local-device',
      workspacePath: '/Users/me/project',
      taskId: 'task-dingtalk',
      runtime: 'codex',
      message: '把任务状态改成进行中',
      additionalContext: {
        dingtalkAITableProject: {
          kind: 'application',
          value: 'Base ID: base-1\nTable ID: table-1',
        },
      },
    })

    const payload = request.mock.calls.find(([method]) => method === 'runtime.tasks.create')?.[1]
    expect(payload.executionRequest.skill_names).toEqual(['dws'])
    expect(payload.executionRequest.preload_skills).toEqual(['dws'])
    expect(payload.executionRequest.user_selected_skills).toEqual(['dws'])
  })

  test('rejects missing local model config instead of falling back to built-in Codex', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await expect(
      services.runtimeWorkApi?.createRuntimeTask({
        deviceId: 'local-device',
        workspacePath: '/Users/me/project',
        taskId: 'task-1',
        runtime: 'codex',
        message: 'hello',
        title: 'Hello',
        modelId: 'local-model:missing',
      })
    ).rejects.toThrow('Local model is no longer configured')
    expect(request).not.toHaveBeenCalledWith('runtime.tasks.create', expect.anything())
  })

  test.each(['requestUserInputResponse', 'request_user_input_response'] as const)(
    'sends %s to the live turn while model preparation is stalled',
    async responseField => {
      const request = vi.fn().mockResolvedValue({ accepted: true })
      const prepareLocalModelCatalog = vi.fn(() => new Promise<void>(() => {}))
      const api = createRuntimeWorkApiFromIpc(request, async () => 'device-uuid', {
        prepareLocalModelCatalog,
      })
      const requestUserInputResponse = {
        requestId: 42,
        itemId: 'item-1',
        interactionScope: 'turn-1',
        answers: { __codex_approval: { answers: ['allow_once'] } },
      }

      const result = api.sendRuntimeMessage({
        address: { deviceId: 'local-device', taskId: 'task-1' },
        clientUserMessageId: 'queued-answer',
        message: 'allow_once',
        [responseField]: requestUserInputResponse,
      })

      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledExactlyOnceWith(
          'runtime.tasks.send',
          {
            taskId: 'task-1',
            address: { deviceId: 'device-uuid', taskId: 'task-1' },
            clientUserMessageId: 'queued-answer',
            message: 'allow_once',
            requestUserInputResponse,
          },
          'device-uuid'
        )
      )
      expect(prepareLocalModelCatalog).not.toHaveBeenCalled()
      await expect(result).resolves.toEqual({ accepted: true })
    }
  )

  test('preserves question attachments and private delivery while model preparation is stalled', async () => {
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const prepareLocalModelCatalog = vi.fn(() => new Promise<void>(() => {}))
    const api = createRuntimeWorkApiFromIpc(request, async () => 'device-uuid', {
      prepareLocalModelCatalog,
    })
    const attachment = {
      id: -45,
      filename: 'brief.txt',
      file_size: 12,
      mime_type: 'text/plain',
      status: 'ready' as const,
      file_extension: '.txt',
      created_at: '2026-11-20T00:00:00.000Z',
      local_path: '/tmp/brief.txt',
    }
    const response = {
      delivery: 'async' as const,
      requestId: 42,
      itemId: 'item-1',
      interactionScope: 'turn-1',
      answers: { goal: { answers: ['Review the brief'], attachments: [attachment] } },
    }

    const result = api.sendRuntimeMessage({
      address: { deviceId: 'local-device', taskId: 'task-1' },
      message: 'Review the brief',
      requestUserInputResponse: response,
      conversationContext: 'private_discussion',
      queueIfBusy: true,
      attachmentIds: [81],
      attachments: [attachment],
    })

    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledExactlyOnceWith(
        'runtime.tasks.send',
        {
          taskId: 'task-1',
          address: { deviceId: 'device-uuid', taskId: 'task-1' },
          message: 'Review the brief',
          requestUserInputResponse: response,
          conversationContext: 'private_discussion',
          queueIfBusy: true,
          attachmentIds: [81],
          attachments: [attachment],
        },
        'device-uuid'
      )
    )
    expect(prepareLocalModelCatalog).not.toHaveBeenCalled()
    await expect(result).resolves.toEqual({ accepted: true })
  })

  test('normalizes local runtime goal requests before IPC', async () => {
    const request = vi.fn().mockResolvedValue({
      accepted: true,
      goal: {
        threadId: 'thread-1',
        objective: '实现 plan 里的功能',
        status: 'active',
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: 1780000000000,
        updatedAt: 1780000000000,
      },
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await expect(
      services.runtimeWorkApi?.setRuntimeGoal({
        address: { deviceId: 'local-device', taskId: 'task-1' },
        objective: '实现 plan 里的功能',
        status: 'active',
        tokenBudget: null,
      })
    ).resolves.toMatchObject({
      accepted: true,
      goal: {
        threadId: 'thread-1',
        objective: '实现 plan 里的功能',
        status: 'active',
      },
    })

    expect(request).toHaveBeenCalledWith('runtime.tasks.goal.set', {
      address: { deviceId: 'device-uuid', taskId: 'task-1' },
      objective: '实现 plan 里的功能',
      status: 'active',
      tokenBudget: null,
    })
  })

  test('supervisor configuration cannot follow a device change during model preparation', async () => {
    let device = 'device-1'
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const api = createRuntimeWorkApiFromIpc(request, async () => device, {
      prepareLocalModelCatalog: async () => {
        device = 'device-2'
      },
    })
    await expect(
      api.setRuntimeSupervisor(
        {
          address: { deviceId: 'device-1', taskId: 'task-1' },
          mode: 'suggest',
          intervalSeconds: 60,
          modelSelection: { modelName: 'gpt-5.6-sol', modelType: 'runtime' },
        },
        async () => {}
      )
    ).rejects.toThrow('Supervisor device changed')
    expect(request.mock.calls.some(([method]) => method === 'runtime.tasks.supervisor.set')).toBe(
      false
    )
  })

  test('rechecks project ownership after model preparation even on the same executor', async () => {
    let current = 'initial'
    const request = vi.fn().mockResolvedValue({ accepted: true })
    const api = createRuntimeWorkApiFromIpc(request, async () => 'device-1', {
      prepareLocalModelCatalog: async () => {
        current = 'changed'
      },
    })
    await expect(
      api.setRuntimeSupervisor(
        {
          address: { deviceId: 'device-1', taskId: 'task-1' },
          mode: 'suggest',
          intervalSeconds: 60,
          modelSelection: { modelName: 'gpt-5.6-sol', modelType: 'runtime' },
        },
        async () => {
          if (current !== 'initial') throw new Error('Project changed')
        }
      )
    ).rejects.toThrow('Project changed')
    expect(request.mock.calls.some(([method]) => method === 'runtime.tasks.supervisor.set')).toBe(
      false
    )
  })

  test('normalizes local task supervisor requests before IPC', async () => {
    const request = vi.fn().mockResolvedValue({
      accepted: true,
      taskId: 'task-1',
      supervisor: {
        mode: 'suggest',
        status: 'active',
        instructions: 'Keep scope focused',
        suggestions: [],
      },
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.setRuntimeSupervisor({
      address: { deviceId: 'local-device', taskId: 'task-1' },
      mode: 'suggest',
      instructions: 'Keep scope focused',
      modelSelection: {
        modelName: 'gpt-5.6-luna',
        modelType: 'public',
        options: {
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
        },
      },
      intervalSeconds: 60,
    })
    expect(request).toHaveBeenCalledWith('runtime.tasks.supervisor.set', {
      address: { deviceId: 'device-uuid', taskId: 'task-1' },
      mode: 'suggest',
      instructions: 'Keep scope focused',
      modelSelection: {
        modelName: 'gpt-5.6-luna',
        modelType: 'public',
        options: {
          weworkCloudModelNamespace: 'default',
          weworkCloudModelResourceUserId: '0',
        },
      },
      intervalSeconds: 60,
    })

    await services.runtimeWorkApi?.setRuntimeSupervisor({
      address: { deviceId: 'local-device', taskId: 'task-1' },
      mode: 'auto',
      instructions: 'Keep scope focused',
      modelSelection: {
        modelName: 'gpt-5.6-sol',
        modelType: 'runtime',
        options: {
          reasoning: 'high',
        },
      },
      intervalSeconds: 30,
    })
    expect(request).toHaveBeenLastCalledWith(
      'runtime.tasks.supervisor.set',
      expect.objectContaining({
        address: { deviceId: 'device-uuid', taskId: 'task-1' },
        modelSelection: {
          modelName: 'gpt-5.6-sol',
          modelType: 'runtime',
          options: {
            reasoning: 'high',
          },
        },
        modelConfig: expect.objectContaining({
          model_id: 'gpt-5.6-sol',
          wework_model_kind: 'codex-official',
          reasoning: {
            effort: 'high',
          },
        }),
      })
    )

    await services.runtimeWorkApi?.runRuntimeSupervisorNow({
      address: { deviceId: 'local-device', taskId: 'task-1' },
    })
    expect(request).toHaveBeenCalledWith('runtime.tasks.supervisor.run_now', {
      address: { deviceId: 'device-uuid', taskId: 'task-1' },
    })
  })

  test('adapts executor runtime workspace list to workbench shape', async () => {
    const request = vi.fn().mockResolvedValue({
      success: true,
      workspaces: [
        {
          workspacePath: '/Users/me/project',
          label: 'Project',
          workspaceSource: 'local',
          projectSource: 'local_project',
          projectSidebarOrder: 3,
          projectAiSettings: {
            instructions: 'Run focused project tests.',
            modelSelection: {
              modelName: 'gpt-5.5',
              modelType: 'runtime',
              options: { reasoning: 'high' },
            },
            quickPhrases: [
              {
                id: 'project-review',
                title: 'Review project constraints',
                content: 'Read the project constraints first.',
                mode: 'plan',
              },
            ],
          },
          tasks: [
            {
              taskId: 'task-1',
              workspace_path: '/Users/me/worktrees/42/project',
              title: 'Build',
              runtime: 'codex',
              goal_status: 'active',
              goal_execution_status: 'recovering',
              continuable: true,
              thread_status: 'idle',
              turn_status: 'completed',
              workspace_kind: 'worktree',
              worktree_id: '42',
            },
          ],
        },
        {
          workspacePath: '/Users/me/chat',
          tasks: [
            {
              taskId: 'chat-1',
              workspacePath: '/Users/me/chat',
              title: 'Chat',
              runtime: 'codex',
              goal_status: null,
              workspaceKind: 'chat',
            },
          ],
        },
      ],
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'device-uuid',
        runtimeInstanceId: 'test-runtime',
      }),
      request,
      subscribe: vi.fn(),
    })

    await expect(services.runtimeWorkApi?.listRuntimeWork()).resolves.toEqual(
      qualifyLocalRuntimeWork(
        {
          projects: [
            {
              project: {
                key: 'local:/Users/me/project',
                id: expect.any(Number),
                name: 'Project',
                kind: 'local',
                source: 'local_project',
                stateDeviceId: 'device-uuid',
                ownerDeviceId: 'device-uuid',
                ownerProjectKey: 'local:/Users/me/project',
                roots: [{ kind: 'local', path: '/Users/me/project' }],
                sidebarOrder: 3,
                pinned: false,
                pinnedOrder: null,
                active: false,
                appearance: null,
                aiSettings: {
                  instructions: 'Run focused project tests.',
                  modelSelection: {
                    modelName: 'gpt-5.5',
                    modelType: 'runtime',
                    options: { reasoning: 'high' },
                  },
                  quickPhrases: [
                    {
                      id: 'project-review',
                      title: 'Review project constraints',
                      content: 'Read the project constraints first.',
                      mode: 'plan',
                    },
                  ],
                },
              },
              deviceWorkspaces: [
                expect.objectContaining({
                  deviceId: 'device-uuid',
                  workspacePath: '/Users/me/project',
                  workspaceKind: 'workspace',
                  workspaceSource: 'local',
                  label: 'Project',
                  tasks: [
                    expect.objectContaining({
                      taskId: 'task-1',
                      workspacePath: '/Users/me/worktrees/42/project',
                      workspaceKind: 'worktree',
                      worktreeId: '42',
                      goalStatus: 'active',
                      goalExecutionStatus: 'recovering',
                      continuable: true,
                      threadStatus: 'idle',
                      turnStatus: 'completed',
                    }),
                  ],
                }),
              ],
              totalTasks: 1,
            },
          ],
          chats: [
            expect.objectContaining({
              deviceId: 'device-uuid',
              workspacePath: '/Users/me/chat',
              workspaceKind: 'chat',
              tasks: [
                expect.objectContaining({
                  taskId: 'chat-1',
                  goalStatus: null,
                }),
              ],
            }),
          ],
          totalTasks: 2,
        },
        { deviceId: 'device-uuid', runtimeInstanceId: 'test-runtime', provenance: 'local-ipc' }
      )
    )
  })

  test('uses the remote executor project identity for a local sidebar descriptor', async () => {
    const request = vi.fn().mockResolvedValue({
      success: true,
      workspaces: [
        {
          workspacePath: '/srv/project',
          label: 'Remote project',
          workspaceSource: 'remote',
          remoteHostId: 'remote-device',
          projectKey: 'wegent-remote:remote-device:%2Fsrv%2Fproject',
          projectKind: 'remote',
          projectSource: 'remote_project',
          tasks: [],
        },
      ],
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
        runtimeInstanceId: 'test-runtime',
      }),
      request,
      subscribe: vi.fn(),
    })

    const response = await services.runtimeWorkApi?.listRuntimeWork()
    const project = response?.projects[0]

    expect(project?.project.id).toBe(project?.deviceWorkspaces[0].id)
    expect(project?.project).toMatchObject({
      key: 'wegent-remote:remote-device:%2Fsrv%2Fproject',
      sidebarStateKey: 'wegent-remote:remote-device:%2Fsrv%2Fproject',
      stateDeviceId: 'local-device',
    })
    expect(project?.deviceWorkspaces[0]).toMatchObject({
      deviceId: 'remote-device',
      workspacePath: '/srv/project',
      workspaceSource: 'remote',
      remoteHostId: 'remote-device',
    })
  })

  test('keeps owner project identity through registration, primary switch, and offline cache', async () => {
    const workspace = {
      workspacePath: '/old',
      label: 'Project',
      projectKey: 'stable-owner',
      projectSource: 'local_project',
      projectRoots: ['/old', '/new'],
      tasks: [],
    }
    const live = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        ready: true,
        running: true,
        deviceId: 'remote-device',
        runtimeInstanceId: 'remote-runtime',
      }),
      request: vi.fn().mockResolvedValue({ success: true, workspaces: [workspace] }),
      subscribe: vi.fn(),
    })
    const liveWork = (await live.runtimeWorkApi!.listRuntimeWork())!
    const request = vi.fn().mockResolvedValue({
      success: true,
      workspaces: [
        {
          ...workspace,
          projectKey: 'wegent-remote:remote-device:stable-owner',
          ownerProjectKey: 'stable-owner',
          projectSource: 'remote_project',
          workspaceSource: 'remote',
          remoteHostId: 'remote-device',
        },
      ],
    })
    const mirror = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        ready: true,
        running: true,
        deviceId: 'local-device',
        runtimeInstanceId: 'local-runtime',
      }),
      request,
      subscribe: vi.fn(),
    })
    const mirrored = (await mirror.runtimeWorkApi!.listRuntimeWork())!
    expect(mirrored.projects[0].project.id).toBe(liveWork.projects[0].project.id)
    const merged = mergeRuntimeWorkLists(mirrored, liveWork, {
      devices: [
        {
          id: 2,
          device_id: 'local-device',
          runtime_instance_id: 'local-runtime',
          device_type: 'local',
          status: 'online',
          name: 'Local',
          is_default: true,
        },
        {
          id: 1,
          device_id: 'remote-device',
          runtime_instance_id: 'remote-runtime',
          device_type: 'remote',
          status: 'online',
          name: 'Remote',
          is_default: false,
        },
      ],
    })
    expect(merged.projects).toHaveLength(1)
    expect(merged.projects[0].project.id).toBe(liveWork.projects[0].project.id)
    request.mockResolvedValue({
      success: true,
      workspaces: [
        {
          ...workspace,
          workspacePath: '/new',
          projectRoots: ['/new', '/old'],
          projectKey: 'wegent-remote:remote-device:stable-owner',
          ownerProjectKey: 'stable-owner',
          projectSource: 'remote_project',
          workspaceSource: 'remote',
          remoteHostId: 'remote-device',
        },
      ],
    })
    const switched = (await mirror.runtimeWorkApi!.listRuntimeWork())!
    expect(switched.projects[0].project.id).toBe(liveWork.projects[0].project.id)
    writeCachedRemoteRuntimeWork(workbenchCacheScope('https://backend.example/api', 99), switched)
    expect(
      readCachedRemoteRuntimeWork(workbenchCacheScope('https://backend.example/api', 99))
        .projects[0].project.id
    ).toBe(liveWork.projects[0].project.id)
  })

  test('routes local project archive requests with decoded workspace path', async () => {
    const request = vi.fn().mockResolvedValue({
      accepted: true,
      requestedCount: 1,
      acceptedCount: 1,
      results: [],
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.archiveProjectConversations({
      runtimeProjectKey: 'local:/Users/me/project',
    })

    expect(request).toHaveBeenCalledWith('runtime.archived_conversations.archive_project', {
      runtimeProjectKey: 'local:/Users/me/project',
      workspacePath: '/Users/me/project',
    })
  })

  test('passes non-local runtime project keys through for executor resolution', async () => {
    const request = vi.fn().mockResolvedValue({
      accepted: true,
      requestedCount: 1,
      acceptedCount: 1,
      results: [],
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
    })

    await services.runtimeWorkApi?.archiveProjectConversations({
      runtimeProjectKey: 'remote-project-1',
    })

    expect(request).toHaveBeenCalledWith('runtime.archived_conversations.archive_project', {
      runtimeProjectKey: 'remote-project-1',
    })
  })

  test('normalizes app-shaped runtime task worktree fields', async () => {
    const request = vi.fn().mockResolvedValue({
      projects: [
        {
          project: { key: 'local:/Users/me/project', id: 7, name: 'Project' },
          deviceWorkspaces: [
            {
              deviceId: 'local-device',
              deviceName: 'Local Executor',
              deviceStatus: 'online',
              available: true,
              workspacePath: '/Users/me/project',
              tasks: [
                {
                  task_id: 'task-1',
                  workspace_path: '/Users/me/worktrees/42/project',
                  title: 'Build',
                  runtime: 'codex',
                  workspace_kind: 'worktree',
                  worktree_id: '42',
                },
              ],
            },
          ],
          totalTasks: 1,
        },
      ],
      chats: [],
      totalTasks: 1,
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'device-uuid',
        runtimeInstanceId: 'test-runtime',
      }),
      request,
      subscribe: vi.fn(),
    })

    const response = await services.runtimeWorkApi?.listRuntimeWork()
    const task = response?.projects[0].deviceWorkspaces[0].tasks[0]

    expect(task).toEqual(
      expect.objectContaining({
        taskId: 'task-1',
        workspacePath: '/Users/me/worktrees/42/project',
        workspaceKind: 'worktree',
        worktreeId: '42',
      })
    )
  })

  test('adapts map-shaped executor runtime workspace list', async () => {
    const request = vi.fn().mockResolvedValue({
      success: true,
      workspaces: {
        '/Users/me/project': {
          label: 'Project',
          tasks: [
            {
              taskId: 'task-1',
              projectWorkspacePath: '/Users/me/worktrees/99/project',
              title: 'Build',
              runtime: 'codex',
              workspaceKind: 'worktree',
              worktreeId: '99',
            },
          ],
        },
      },
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'device-uuid',
        runtimeInstanceId: 'test-runtime',
      }),
      request,
      subscribe: vi.fn(),
    })

    const response = await services.runtimeWorkApi?.listRuntimeWork()

    expect(response?.projects[0].deviceWorkspaces[0]).toEqual(
      expect.objectContaining({
        deviceId: 'device-uuid',
        workspacePath: '/Users/me/project',
        workspaceKind: 'workspace',
        tasks: [
          expect.objectContaining({
            taskId: 'task-1',
            workspacePath: '/Users/me/worktrees/99/project',
            workspaceKind: 'worktree',
            worktreeId: '99',
          }),
        ],
      })
    )
  })

  test('reads local workspace files through native commands', async () => {
    const request = vi
      .fn()
      .mockImplementation(async (method: string, data: Record<string, unknown>) => {
        if (method !== 'device.execute_command') return {}
        if (data.command_key === 'workspace_write_text_file') {
          return {
            success: true,
            stdout: {
              path: '/Users/me/.canonical/project/README.md',
              name: 'README.md',
              content: data.stdin,
              editable: true,
              revision: 'sha256:new',
              truncated: false,
              size: 7,
              modified_at: '2026-06-20T01:01:00Z',
            },
            stderr: '',
            exit_code: 0,
          }
        }
        return { success: false, error: 'unexpected command', stderr: '', exit_code: 1 }
      })
    const readWorkspaceTextFile = vi.fn().mockResolvedValue({
      path: '/Users/me/project/README.md',
      name: 'README.md',
      content: 'hello',
      editable: true,
      revision: 'sha256:old',
      truncated: false,
      size: 5,
      modifiedAt: '2026-06-20T01:00:00Z',
    })
    const listWorkspaceEntries = vi.fn().mockResolvedValue({
      path: '/Users/me/project',
      entries: [
        {
          name: 'src',
          path: '/Users/me/project/src',
          isDirectory: true,
          size: 0,
          modifiedAt: '2026-06-20T01:00:00Z',
        },
      ],
    })
    const readWorkspaceFileChunk = vi.fn().mockResolvedValue({
      path: '/Users/me/.alias/project/image.png',
      name: 'image.png',
      contentBase64: 'aW1hZ2U=',
      offset: 0,
      eof: true,
      size: 5,
      modifiedAt: '2026-06-20T01:02:00Z',
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({ running: true, ready: true, deviceId: 'device-uuid' }),
      request,
      subscribe: vi.fn(),
      readWorkspaceTextFile,
      readWorkspaceFileChunk,
      listWorkspaceEntries,
    })

    await expect(
      services.deviceApi.listWorkspaceEntries('local-device', '/Users/me/project')
    ).resolves.toEqual({
      path: '/Users/me/project',
      entries: [
        {
          name: 'src',
          path: '/Users/me/project/src',
          isDirectory: true,
          size: 0,
          modifiedAt: '2026-06-20T01:00:00Z',
        },
      ],
    })
    await expect(
      services.deviceApi.readWorkspaceTextFile(
        'local-device',
        '/Users/me/project/README.md',
        '/Users/me/project'
      )
    ).resolves.toEqual({
      path: '/Users/me/project/README.md',
      name: 'README.md',
      content: 'hello',
      editable: true,
      revision: 'sha256:old',
      truncated: false,
      size: 5,
      modifiedAt: '2026-06-20T01:00:00Z',
    })
    await expect(
      services.deviceApi.writeWorkspaceTextFile(
        'local-device',
        '/Users/me/project/README.md',
        'updated',
        'sha256:old'
      )
    ).resolves.toEqual({
      path: '/Users/me/project/README.md',
      name: 'README.md',
      content: 'updated',
      editable: true,
      revision: 'sha256:new',
      truncated: false,
      size: 7,
      modifiedAt: '2026-06-20T01:01:00Z',
    })
    await expect(
      services.deviceApi.readWorkspaceFileChunk?.(
        'local-device',
        '/Users/me/.alias/project/image.png',
        0,
        '/Users/me/.alias/project'
      )
    ).resolves.toEqual({
      path: '/Users/me/.alias/project/image.png',
      name: 'image.png',
      contentBase64: 'aW1hZ2U=',
      offset: 0,
      eof: true,
      size: 5,
      modifiedAt: '2026-06-20T01:02:00Z',
    })

    expect(listWorkspaceEntries).toHaveBeenCalledWith('/Users/me/project')
    expect(readWorkspaceTextFile).toHaveBeenCalledWith('/Users/me/project/README.md')
    expect(request).toHaveBeenCalledWith('device.execute_command', {
      deviceId: 'device-uuid',
      command_key: 'workspace_write_text_file',
      path: '/Users/me/project',
      args: ['README.md', 'sha256:old'],
      stdin: 'updated',
      timeout_seconds: 15,
      max_output_bytes: 1024 * 1024 * 2,
    })
    expect(readWorkspaceFileChunk).toHaveBeenCalledWith('/Users/me/.alias/project/image.png', 0)
    expect(request).not.toHaveBeenCalledWith(
      'device.execute_command',
      expect.objectContaining({
        command_key: expect.stringMatching(/^workspace_read_/),
      })
    )
  })

  test('reverts local runtime file changes through the owning device command', async () => {
    const request = vi.fn().mockResolvedValue({
      success: true,
      stdout: { success: true, status: 'reverted' },
      stderr: '',
      error: null,
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'device-uuid',
        version: '1.9.0',
      }),
      request,
      subscribe: vi.fn(),
    })
    const fileChanges: TurnFileChangesSummary = {
      version: 1,
      status: 'active',
      artifact_id: 'turn-file-changes/codex/turn-1',
      device_id: 'device-uuid',
      workspace_path: '/Users/me/project',
      file_count: 1,
      additions: 1,
      deletions: 0,
      files: [
        {
          path: 'README.md',
          change_type: 'modified',
          additions: 1,
          deletions: 0,
          binary: false,
        },
      ],
      revertible: true,
    }

    const response = await services.runtimeWorkApi?.revertRuntimeFileChanges({
      address: {
        deviceId: 'device-uuid',
        taskId: 'runtime-1',
        workspacePath: '/Users/me/project',
      },
      fileChanges,
    })

    expect(response?.fileChanges).toMatchObject({
      status: 'reverted',
      artifact_id: fileChanges.artifact_id,
    })
    expect(request).toHaveBeenCalledWith('device.execute_command', {
      deviceId: 'device-uuid',
      command_key: 'turn_file_changes_revert',
      path: '/Users/me/project',
      args: ['turn-file-changes/codex/turn-1'],
      timeout_seconds: 30,
      max_output_bytes: 5 * 1024 * 1024,
    })
  })

  test('routes Worktree capabilities and preflight through the selected IPC device', async () => {
    const request = vi.fn().mockImplementation(async method => {
      if (method === 'runtime.worktrees.capabilities') {
        return {
          success: true,
          deviceId: 'remote-device',
          runtimeWorktrees: {
            version: 1,
            managed: true,
            deferredPrepare: true,
            snapshots: true,
            restore: true,
            preflight: true,
          },
        }
      }
      return {
        success: true,
        deviceId: 'remote-device',
        supported: true,
        sourcePath: '/workspace/project',
        sourceExists: true,
        sourceDirectory: true,
        gitRepository: true,
        gitCommonDirValid: true,
        gitCommonDirWritable: true,
        writable: true,
        repoRoot: '/workspace/project',
        resolvedWorktreeRoot: '/runtime/worktrees',
      }
    })
    const runtimeApi = createRuntimeWorkApiFromIpc(request, async () => 'remote-device', {
      resolveDeviceId: async () => 'remote-device',
      transportLabel: 'Cloud',
      user: AUTHENTICATED_CLOUD_USER,
    })

    await runtimeApi.getWorktreeCapabilities({ deviceId: 'remote-device' })
    await runtimeApi.preflightWorktree({
      deviceId: 'remote-device',
      sourcePath: '/workspace/project',
    })

    expect(request).toHaveBeenCalledWith(
      'runtime.worktrees.capabilities',
      { deviceId: 'remote-device' },
      'remote-device'
    )
    expect(request).toHaveBeenCalledWith(
      'runtime.worktrees.preflight',
      {
        deviceId: 'remote-device',
        sourcePath: '/workspace/project',
      },
      'remote-device'
    )
  })
})

describe('runtime project response identities', () => {
  test('assigns separate project ids to remote references sharing one device and directory', async () => {
    const request = vi.fn().mockResolvedValue({
      success: true,
      workspaces: ['project-a', 'project-b'].map(key => ({
        projectKey: `wegent-remote:remote-device:${key}`,
        projectKind: 'remote',
        projectSource: 'remote_project',
        workspacePath: '/srv/shared',
        workspaceSource: 'remote',
        remoteHostId: 'remote-device',
        label: key,
        tasks: [],
      })),
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'local-device',
        runtimeInstanceId: 'test-runtime',
      }),
      request,
      subscribe: vi.fn(),
    })
    const result = await services.runtimeWorkApi!.listRuntimeWork()
    expect(result.projects).toHaveLength(2)
    expect(result.projects[0].project.id).not.toBe(result.projects[1].project.id)
    expect(result.projects[0].deviceWorkspaces[0].deviceName).toBeNull()
    expect(result.projects.map(item => item.project.stateDeviceId)).toEqual([
      'local-device',
      'local-device',
    ])
  })

  test('keeps the remote execution target when adapting an already grouped response', async () => {
    const request = vi.fn().mockResolvedValue({
      projects: [
        {
          project: { key: 'remote-entry', source: 'remote_project' },
          deviceWorkspaces: [
            {
              deviceId: 'remote-device',
              remoteHostId: 'remote-device',
              workspaceSource: 'remote',
              workspacePath: '/srv/work',
              available: false,
              tasks: [],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 0,
    })
    const services = createLocalAppServices({
      ensure: vi.fn().mockResolvedValue({
        running: true,
        ready: true,
        deviceId: 'viewer',
        runtimeInstanceId: 'test-runtime',
      }),
      request,
      subscribe: vi.fn(),
    })
    const result = await services.runtimeWorkApi!.listRuntimeWork()
    expect(result.projects[0].project.stateDeviceId).toBe('viewer')
    expect(result.projects[0].deviceWorkspaces[0]).toMatchObject({
      deviceId: 'remote-device',
      deviceName: null,
      remoteHostId: 'remote-device',
      available: false,
    })
  })
})
