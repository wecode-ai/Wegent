// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { registerRunnerSelectionHandler } from '@wegent/collaboration/runner-selection'
import {
  createWebSharedWorkspaceApi,
  WEB_SHARED_WORKSPACE_CAPABILITIES,
  type WebWorkspaceHttpClient,
} from '@/features/collaboration/shared-api/webSharedWorkspaceApi'

function createClient() {
  return {
    get: jest.fn(),
    post: jest.fn(),
    postForm: jest.fn(),
    put: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  } satisfies jest.Mocked<WebWorkspaceHttpClient>
}

describe('createWebSharedWorkspaceApi', () => {
  it('resubmits a challenged assignment once with the confirmed selection and original version', async () => {
    const client = createClient()
    const challenge = { detail: { runner_selection_request: { runtime: 'codex' } } }
    const selection = { execution_policy: { mode: 'fixed', environment_id: '42' } } as const
    const unregister = registerRunnerSelectionHandler(async () => selection)
    try {
      client.patch.mockRejectedValue(challenge)
      const api = createWebSharedWorkspaceApi(client)
      const input = { version: 3, assigneeAgentId: 'reviewer' }
      await expect(api.issues.update('issue-1', input)).rejects.toBe(challenge)
      expect(client.patch).toHaveBeenCalledTimes(2)
      expect(client.patch).toHaveBeenLastCalledWith('/v1/loop-items/issue-1', {
        version: 3,
        assignee_agent_id: 'reviewer',
        runner_selection: selection,
      })
    } finally {
      unregister()
    }
  })

  it.each(['challenge', 'confirmation'])('aborts on account change during %s', async phase => {
    let account = 'first'
    const client = { ...createClient(), getCacheScope: () => account }
    const select = jest.fn(async () => {
      account = 'second'
      return {}
    })
    const unregister = registerRunnerSelectionHandler(select)
    try {
      client.patch.mockImplementationOnce(async () => {
        if (phase === 'challenge') account = 'second'
        throw { detail: { runner_selection_request: { runtime: 'codex' } } }
      })
      const api = createWebSharedWorkspaceApi(client)
      await expect(
        api.issues.update('issue-1', { version: 3, assigneeAgentId: 'reviewer' })
      ).rejects.toMatchObject({ name: 'AbortError' })
      expect(select).toHaveBeenCalledTimes(phase === 'challenge' ? 0 : 1)
      expect(client.patch).toHaveBeenCalledTimes(1)
    } finally {
      unregister()
    }
  })

  it('exposes milestone capability and preserves versioned CRUD at the web boundary', async () => {
    const client = createClient()
    const api = createWebSharedWorkspaceApi(client, { getBlob: jest.fn() })
    const milestone = { title: 'Release', description: '', state: 'open' as const, due_on: null }
    client.get.mockResolvedValue([{ id: 'm/1', ...milestone, version: 2 }])
    await expect(api.milestones!.list('project/1')).resolves.toEqual([
      { id: 'm/1', ...milestone, version: 2 },
    ])
    await api.milestones!.create('project/1', milestone)
    await api.milestones!.update('project/1', 'm/1', { ...milestone, version: 2 })
    client.delete.mockRejectedValue(new Error('Version conflict'))
    await expect(api.milestones!.remove('project/1', 'm/1', 2)).rejects.toThrow('Version conflict')
    expect(client.get).toHaveBeenCalledWith('/v1/cloud-projects/project%2F1/milestones')
    expect(client.post).toHaveBeenCalledWith('/v1/cloud-projects/project%2F1/milestones', milestone)
    expect(client.patch).toHaveBeenCalledWith('/v1/cloud-projects/project%2F1/milestones/m%2F1', {
      ...milestone,
      version: 2,
    })
    expect(client.delete).toHaveBeenCalledWith('/v1/cloud-projects/project%2F1/milestones/m%2F1', {
      version: 2,
    })
  })
  it('bypasses browser caching so newer board snapshots can overtake pending reads', async () => {
    const client = createClient()
    client.get.mockResolvedValue({ items: [], members: [], agents: [], task_bindings: [] })
    const api = createWebSharedWorkspaceApi(client, { getBlob: jest.fn() })

    await expect(api.issues.getBoardSnapshot('project/1')).resolves.toEqual({
      items: [],
      members: [],
      agents: [],
      taskBindings: [],
    })
    expect(client.get).toHaveBeenCalledWith('/v1/cloud-projects/project%2F1/board-snapshot', {
      cache: 'no-store',
      headers: { 'X-Board-Revision': 'initial' },
    })
  })

  it('reuses unchanged board data only within the requesting account', async () => {
    const client = createClient()
    let account = 'first'
    const api = createWebSharedWorkspaceApi(
      { ...client, getCacheScope: () => account },
      { getBlob: jest.fn() }
    )
    const snapshot = { items: [], members: [], agents: [], task_bindings: [] }
    client.get
      .mockResolvedValueOnce({ revision: 'v1', snapshot })
      .mockResolvedValueOnce({ revision: 'v1' })
      .mockResolvedValueOnce({ revision: 'v2', snapshot: { ...snapshot, items: [{ id: 'new' }] } })
      .mockResolvedValueOnce({ revision: 'v2' })
    const original = await api.issues.getBoardSnapshot('one')
    await expect(api.issues.getBoardSnapshot('one')).resolves.toBe(original)
    expect(client.get).toHaveBeenLastCalledWith('/v1/cloud-projects/one/board-snapshot', {
      cache: 'no-store',
      headers: { 'X-Board-Revision': 'v1' },
    })
    await expect(api.issues.getBoardSnapshot('one')).resolves.toMatchObject({
      items: [{ id: 'new' }],
    })
    account = 'second'
    await expect(api.issues.getBoardSnapshot('one')).rejects.toThrow('Missing board snapshot')
  })

  it.each(['public', 'user', 'group'] as const)(
    'preserves %s model identity when creating and updating runtime profiles',
    async modelType => {
      const client = createClient()
      const api = createWebSharedWorkspaceApi(client, { getBlob: jest.fn() })
      const input = {
        name: 'Default configuration',
        executionEnvironment: 'cloud' as const,
        executionDeviceId: 'cloud-device',
        model: 'deepseek-v4-flash',
        modelType,
        modelOptions: {
          weworkCloudModelNamespace: modelType === 'group' ? 'team' : 'default',
          weworkCloudModelResourceUserId: modelType === 'public' ? '0' : '7',
          reasoning_effort: 'medium',
        },
        workspacePolicy: 'project',
      }

      await api.runtimeProfiles.create(input)
      await api.runtimeProfiles.update('profile/1', { ...input, version: 2 })

      expect(client.post).toHaveBeenCalledWith('/v1/runtime-profiles', input)
      expect(client.patch).toHaveBeenCalledWith('/v1/runtime-profiles/profile%2F1', {
        ...input,
        version: 2,
      })
    }
  )

  it('requests terminal execution history only when explicitly required', async () => {
    const client = createClient()
    client.get.mockResolvedValue({ items: [] })
    const api = createWebSharedWorkspaceApi(client, { getBlob: jest.fn() })

    await api.executions.list('project/1', { includeTerminal: true, issueId: 'issue/1' })

    expect(client.get).toHaveBeenCalledWith(
      '/v1/cloud-projects/project%2F1/executions?include_terminal=true&loop_item_id=issue%2F1'
    )
  })

  it('maps project and issue inputs to backend snake_case fields', async () => {
    const client = createClient()
    client.post.mockResolvedValue({ id: 'issue-1' })
    client.patch.mockResolvedValue({ id: 'project-1' })
    const api = createWebSharedWorkspaceApi(client, { getBlob: jest.fn() })

    await api.projects.create({
      name: 'GitLab board',
      description: 'Cloud project',
      taskProvider: 'gitlab',
      providerConfig: {
        repository: 'group/project',
        api_base: 'https://gitlab.example.com/api/v4',
      },
      visibility: 'public',
    })
    await api.projects.update('project/1', {
      version: 3,
      providerConfig: { repository: 'owner/repo' },
      pullRequestAutomation: { enabled: true },
    })
    await api.issues.create('project/1', {
      title: 'Ship it',
      dueAt: '2026-09-12T00:00:00Z',
      parentId: 'parent-1',
    })

    expect(client.patch).toHaveBeenCalledWith('/v1/cloud-projects/project%2F1', {
      version: 3,
      provider_config: { repository: 'owner/repo' },
      pull_request_automation: { enabled: true },
    })
    expect(client.post).toHaveBeenCalledWith('/v1/cloud-projects', {
      name: 'GitLab board',
      description: 'Cloud project',
      task_provider: 'gitlab',
      provider_config: {
        repository: 'group/project',
        api_base: 'https://gitlab.example.com/api/v4',
      },
      visibility: 'public',
    })
    expect(client.post).toHaveBeenCalledWith('/v1/loop-items', {
      project_id: 'project/1',
      issue: {
        title: 'Ship it',
        due_at: '2026-09-12T00:00:00Z',
        parent_id: 'parent-1',
      },
    })
  })

  it('maps paged task bindings at the adapter boundary', async () => {
    const client = createClient()
    client.get.mockResolvedValue({
      items: [],
      next_cursor: 'cursor-2',
      task_bindings: [
        {
          id: '42',
          cloud_project_id: '11',
          loop_item_id: 'issue-1',
          task_user_id: 7,
          device_id: 'device-1',
          task_id: 'task-1',
          task_title: 'Task',
          backend_task_id: 99,
          modelSelection: { model: 'gpt' },
          workflow_node_id: null,
          linked_at: '2026-09-10T00:00:00Z',
        },
      ],
    })
    const api = createWebSharedWorkspaceApi(client, { getBlob: jest.fn() })

    await expect(
      api.issues.listPage('11', { status: 'pending', parentId: null, limit: 20 })
    ).resolves.toEqual({
      items: [],
      nextCursor: 'cursor-2',
      taskBindings: [
        {
          assignmentId: null,
          id: '42',
          projectId: '11',
          issueId: 'issue-1',
          taskUserId: 7,
          deviceId: 'device-1',
          dispatchId: null,
          dispatchRoundId: null,
          humanAssignmentId: null,
          taskId: 'task-1',
          taskTitle: 'Task',
          backendTaskId: 99,
          modelSelection: { model: 'gpt' },
          executionContext: null,
          linkedAt: '2026-09-10T00:00:00Z',
        },
      ],
    })
  })

  it('uses multipart transport and the authenticated binary transport', async () => {
    const client = createClient()
    const blob = new Blob(['content'])
    const getBlob = jest.fn().mockResolvedValue(blob)
    client.postForm.mockResolvedValue({ id: 'attachment-1' })
    const api = createWebSharedWorkspaceApi(client, { getBlob })
    const file = new File(['hello'], 'hello.txt', { type: 'text/plain' })

    await api.attachments.upload('issue-1', file)
    await expect(api.attachments.read('attachment/1')).resolves.toBe(blob)

    expect(client.postForm).toHaveBeenCalledWith(
      '/v1/loop-items/issue-1/attachments',
      expect.any(FormData)
    )
    expect(getBlob).toHaveBeenCalledWith('/v1/loop-item-attachments/attachment%2F1/content')
  })

  it('maps project attachment APIs and team assignment to backend endpoints', async () => {
    const client = createClient()
    client.get.mockResolvedValue({ items: [{ id: 'attachment-1' }] })
    client.post.mockResolvedValue([{ id: 'attachment-2' }])
    client.patch.mockResolvedValue({ id: 'issue-1', assignee_team_id: 9 })
    const api = createWebSharedWorkspaceApi(client, { getBlob: jest.fn() })

    await expect(api.attachments.listProjectTaskAttachments('11')).resolves.toEqual([
      { id: 'attachment-1' },
    ])
    await expect(api.attachments.importContexts('issue-1', [1])).resolves.toEqual([
      { id: 'attachment-2' },
    ])
    expect(client.get).toHaveBeenCalledWith('/v1/cloud-projects/11/task-attachments')
    expect(client.post).toHaveBeenCalledWith('/v1/loop-items/issue-1/attachments/import-contexts', {
      context_ids: [1],
    })
    await api.issues.assign('11', 'issue-1', {
      version: 1,
      assigneeType: 'team',
      assigneeId: '9',
      notifyAssignee: false,
      position: { beforeItemId: null },
    })
    expect(client.patch).toHaveBeenCalledWith('/v1/loop-items/issue-1', {
      version: 1,
      assignee_team_id: 9,
      notify_assignee: false,
      position: { beforeItemId: null },
    })
    expect(() =>
      api.issues.assign('11', 'issue-1', {
        version: 1,
        assigneeType: 'team',
        assigneeId: 'not-a-number',
      })
    ).toThrow(TypeError)
  })

  it('builds the shared automation execution and plugin catalogs from Web APIs', async () => {
    const client = createClient()
    const responses: Record<string, unknown> = {
      '/v1/cloud-projects/project-1/execution-environments': {
        items: [
          {
            device_id: 21,
            device_key: 'device-cloud',
            name: 'Cloud Runner',
            status: 'online',
            kind: 'cloud_host',
          },
          {
            device_id: 22,
            device_key: 'device-offline',
            name: 'Offline Runner',
            status: 'offline',
            kind: 'cloud_host',
          },
        ],
      },
      '/models/unified?include_config=true&scope=all&model_category_type=llm&client_origin=wework':
        {
          data: [
            {
              name: 'gpt-web',
              displayName: 'GPT Web',
              type: 'public',
              namespace: 'default',
              resourceUserId: 0,
              config: { reasoning_effort: 'high', ignored: true },
              isActive: true,
              modelCategoryType: 'llm',
            },
          ],
        },
      '/v1/runtime-profiles': [
        {
          id: 'profile-cloud',
          name: 'Cloud GPT',
          executionEnvironment: 'cloud',
          executionDeviceId: 'device-cloud',
          model: 'gpt-web',
          modelType: 'public',
          modelOptions: { reasoning_effort: 'medium' },
          status: 'active',
          version: 2,
        },
      ],
      '/plugins/installed?device_id=device-cloud': {
        items: [
          {
            metadata: { name: 'plugin-github' },
            spec: {
              enabled: true,
              installState: 'installed',
              displayName: 'GitHub',
              source: {
                pluginKey: 'github',
                marketplace: 'official',
              },
            },
          },
        ],
      },
    }
    client.get.mockImplementation(async endpoint => {
      if (!(endpoint in responses)) throw new Error(`Unexpected endpoint: ${endpoint}`)
      return responses[endpoint] as never
    })
    const api = createWebSharedWorkspaceApi(client, { getBlob: jest.fn() })

    await expect(api.automationExecutionCatalog!.load('project-1')).resolves.toEqual({
      environments: [
        {
          deviceId: 'device-cloud',
          label: 'Cloud Runner',
          executionEnvironment: 'cloud',
        },
      ],
      models: [
        {
          name: 'gpt-web',
          label: 'GPT Web',
          type: 'public',
          options: {
            reasoning_effort: 'high',
            weworkCloudModelNamespace: 'default',
            weworkCloudModelResourceUserId: '0',
          },
        },
      ],
      runtimeProfiles: [
        expect.objectContaining({
          id: 'profile-cloud',
          executionDeviceId: 'device-cloud',
          model: 'gpt-web',
          modelOptions: { reasoning_effort: 'medium' },
        }),
      ],
      plugins: [],
    })
    await expect(
      api.automationExecutionCatalog!.loadPlugins('project-1', ['device-cloud'])
    ).resolves.toEqual([
      {
        id: 'github@official',
        label: 'GitHub',
        reference: {
          id: 'github@official',
          pluginName: 'github',
          marketplaceId: 'official',
          displayName: 'GitHub',
        },
      },
    ])
    expect(client.get).toHaveBeenCalledWith('/v1/cloud-projects/project-1/execution-environments')
    expect(client.get).toHaveBeenCalledWith(
      '/models/unified?include_config=true&scope=all&model_category_type=llm&client_origin=wework',
      { signal: expect.any(AbortSignal) }
    )
    expect(client.get).toHaveBeenCalledWith('/plugins/installed?device_id=device-cloud')
  })

  it('keeps upload/local automation plugins by normalized fallback identities', async () => {
    const client = createClient()
    client.get.mockResolvedValueOnce({
      items: [
        {
          metadata: { name: 'uploaded-record' },
          spec: {
            enabled: true,
            installState: 'installed',
            displayName: 'Uploaded tools',
            source: {
              type: 'upload',
              pluginKey: 'uploaded-tools',
              providerKey: 'codex-local',
            },
            manifest: {},
          },
        },
        {
          metadata: { name: 'local-record' },
          spec: {
            enabled: true,
            installState: 'installed',
            displayName: 'Personal tools',
            source: {
              type: 'local',
              pluginKey: 'personal-tools',
              providerKey: 'codex-local',
            },
            manifest: {
              marketplaceId: 'personal-marketplace',
            },
          },
        },
      ],
    })
    const api = createWebSharedWorkspaceApi(client, { getBlob: jest.fn() })

    await expect(
      api.automationExecutionCatalog!.loadPlugins('project-1', ['device-cloud'])
    ).resolves.toEqual([
      {
        id: 'personal-tools@personal-marketplace',
        label: 'Personal tools',
        reference: {
          id: 'personal-tools@personal-marketplace',
          pluginName: 'personal-tools',
          marketplaceId: 'personal-marketplace',
          displayName: 'Personal tools',
        },
      },
      {
        id: 'uploaded-tools@codex-local',
        label: 'Uploaded tools',
        reference: {
          id: 'uploaded-tools@codex-local',
          pluginName: 'uploaded-tools',
          marketplaceId: 'codex-local',
          displayName: 'Uploaded tools',
        },
      },
    ])
  })

  it('publishes a complete and non-silent capability matrix', () => {
    const unsupported = WEB_SHARED_WORKSPACE_CAPABILITIES.filter(
      capability => capability.status === 'unsupported'
    )
    const partial = WEB_SHARED_WORKSPACE_CAPABILITIES.filter(
      capability => capability.status === 'partial'
    )
    const supported = WEB_SHARED_WORKSPACE_CAPABILITIES.filter(
      capability => capability.status === 'supported'
    )

    expect(unsupported).toEqual([])
    expect(partial).toEqual([])
    expect(supported).toHaveLength(89)
    expect(WEB_SHARED_WORKSPACE_CAPABILITIES).toHaveLength(89)
    expect(
      WEB_SHARED_WORKSPACE_CAPABILITIES.some(
        capability =>
          capability.capability === 'projects.listMyWork' ||
          capability.endpoint?.includes('/cloud-work-items/my-work')
      )
    ).toBe(false)
    expect(
      WEB_SHARED_WORKSPACE_CAPABILITIES.every(
        item => item.status === 'supported' || Boolean(item.reason)
      )
    ).toBe(true)
  })

  it('loads My Work from the shared cloud work-item endpoint', async () => {
    const client = createClient()
    client.get.mockResolvedValue({ items: [{ id: 'issue-1' }] })
    const api = createWebSharedWorkspaceApi(client, { getBlob: jest.fn() })

    await expect(api.myWork?.list()).resolves.toEqual([{ id: 'issue-1' }])
    expect(client.get).toHaveBeenCalledWith('/v1/cloud-work-items/my-work')
  })
})
