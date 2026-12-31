import type { SharedWorkspaceApi } from '@wegent/collaboration'
import { parseAgentCopy, readAgentCopy } from '../todo/agentCopySource'
import { expect, it, vi } from 'vitest'
import { createAgentResourceApi } from '@/api/agentResources'
import type { HttpClient } from '@/api/http'
import { createWeworkProjectAgentConfigurationHost } from './WeworkProjectAgentConfigurationHost'

it('keeps the selected ACP device, provider instance and model through cloud Team creation', async () => {
  const executionPolicy = { mode: 'fixed', environment_id: 'device-1' } as const
  const modelPolicy = {
    mode: 'fixed',
    model: {
      runtime: 'acp',
      provider: 'acp-opencode',
      model_id: 'test-model',
      source: 'native',
    },
  } as const
  const post = vi.fn().mockResolvedValueOnce({ id: 1 }).mockResolvedValueOnce({ id: 2 })
  const get = vi.fn().mockResolvedValue({
    id: 2,
    name: 'agent',
    displayName: 'OpenCode reviewer',
    bots: [{ role: 'leader', bot: { id: 1, shell_name: 'ACP', system_prompt: 'Review changes' } }],
  })
  const host = createWeworkProjectAgentConfigurationHost(
    createAgentResourceApi({ get, post } as unknown as HttpClient)
  )

  await host.createTemplateAgent!(
    {
      key: 'reviewer',
      name: 'OpenCode reviewer',
      runtime: 'acp',
      systemPrompt: 'Review changes',
      capabilityDescription: '',
    },
    'default',
    { executionPolicy, modelPolicy }
  )

  expect(post).toHaveBeenCalledWith(
    '/bots',
    expect.objectContaining({
      shell_name: 'ACP',
      execution_policy: executionPolicy,
      model_policy: modelPolicy,
    })
  )
  await expect(host.readTemplateAgent!(2)).resolves.toMatchObject({
    name: 'OpenCode reviewer',
    runtime: 'acp',
    systemPrompt: 'Review changes',
  })
})

it('rejects cross-account copy routes and rechecks private definition access', async () => {
  const path = '/stand-in?view=create&copyAgent=9&copyOwner=2'
  expect(parseAgentCopy(path, 3)).toBeUndefined()
  const source = parseAgentCopy(path, 2)!
  const get = vi.fn().mockResolvedValue({
    id: 9,
    user_id: 4,
    namespace: 'default',
    name: 'private',
    bots: [{ role: 'leader', bot: { id: 1, shell_name: 'Codex', system_prompt: 'Private' } }],
  })
  const agentResourceApi = createAgentResourceApi({ get } as unknown as HttpClient)
  await expect(
    readAgentCopy(source, {} as SharedWorkspaceApi, { agentResourceApi })
  ).rejects.toThrow('Agent access unavailable')
})

it('keeps writable destinations after read-only pages without loading member counts', async () => {
  const groups = Array.from({ length: 1001 }, (_, index) => ({
    id: index + 1,
    name: `team-${index + 1}`,
    my_role: index === 1000 ? 'Developer' : 'Reporter',
  }))
  const get = async (path: string) => {
    const query = new URL(path, 'https://example.test').searchParams
    const page = Number(query.get('page'))
    const limit = Number(query.get('limit'))
    expect(query.get('include_organization')).toBe('true')
    expect(query.get('include_member_counts')).toBe('false')
    return { total: groups.length, items: groups.slice((page - 1) * limit, page * limit) }
  }
  const api = createAgentResourceApi({ get } as unknown as HttpClient)
  await expect(api.listOwnerGroups()).resolves.toEqual([
    { id: 1001, name: 'team-1001', displayName: 'team-1001', role: 'Developer' },
  ])
})

it('keeps the binding target when paging past hidden skills', async () => {
  const namespace = 'project/release'
  const skills = Array.from({ length: 101 }, (_, index) => ({
    metadata: {
      namespace,
      name: `skill-${index + 1}`,
      labels: { id: String(index + 1), user_id: '42' },
    },
    spec: { visible: index === 100 },
  }))
  const get = async (path: string) => {
    const query = new URL(path, 'https://example.test').searchParams
    expect(query.get('binding_namespace')).toBe(namespace)
    expect(query.getAll('target_group_names')).toEqual([namespace])
    const skip = Number(query.get('skip'))
    return { items: skills.slice(skip, skip + Number(query.get('limit'))) }
  }
  const api = createAgentResourceApi({ get } as unknown as HttpClient)
  await expect(api.listBindingSkills(namespace)).resolves.toMatchObject([
    { id: 101, name: 'skill-101', namespace, is_public: false },
  ])
})
