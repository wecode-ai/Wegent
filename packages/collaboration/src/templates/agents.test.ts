import { describe, expect, it, vi } from 'vitest'
import { builtinCollaborationTemplates } from './builtins'
import {
  bindTemplate,
  exportTemplate,
  importTemplate,
  templateFromProject,
  validateTemplate,
} from './document'
import {
  materializeTemplateAgents,
  readTemplateAgents,
  templateAgentBindings,
  templateRoutingResolver,
} from './agents'
import { PartialTemplateApplyError } from './apply'
import { applyProjectTemplate } from './projectConfiguration'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { TemplateRoutingResolver } from './types'
import type { CollaborationGroup } from '../types'

const routing: TemplateRoutingResolver = async runtime => ({
  executionPolicy: { mode: 'fixed', environment_id: 'destination-device' },
  modelPolicy: {
    mode: 'fixed',
    model: {
      runtime,
      provider: 'openai',
      model_id: 'destination-default',
      source: 'native',
    },
  },
})

it('saves an unconfigured Agent without resolving a live device or model', async () => {
  expect(await templateRoutingResolver()('codex')).toEqual({
    executionPolicy: { mode: 'user_select' },
    modelPolicy: { mode: 'user_select' },
  })
})
it('persists explicit configuration as a definition and leaves admission to execution', async () => {
  const model = {
    runtime: 'codex' as const,
    provider: 'company',
    model_id: 'selected',
  }
  expect(await templateRoutingResolver('device', { codex: model })('codex')).toEqual({
    executionPolicy: { mode: 'fixed', environment_id: 'device' },
    modelPolicy: { mode: 'fixed', model },
  })
})

function fixture() {
  const document = structuredClone(builtinCollaborationTemplates()[0].document)
  const drafts = bindTemplate(document, templateAgentBindings(document))
  const create = vi.fn(async (_projectId: string, input: Record<string, unknown>) => ({
    id: `new-${input.name}`,
    name: String(input.name),
    ...input,
  }))
  const api = { agents: { create } } as unknown as SharedWorkspaceApi
  return { document, drafts, create, api }
}

describe('self-contained template Agents', () => {
  it('creates and binds all roles and stages in an account without existing Agents', async () => {
    const { document, drafts, create, api } = fixture()
    const result = await materializeTemplateAgents(
      api,
      'new-account-project',
      document,
      drafts,
      'partial',
      undefined,
      routing
    )
    expect(create).toHaveBeenCalledTimes(6)
    expect(result.agentIds.size).toBe(6)
    expect(result.drafts[0].leader.id).toBe('new-项目负责人')
    expect(result.drafts[0].stages[0].assignee?.id).toBe('new-产品经理')
    expect(JSON.stringify(result.drafts)).not.toContain('template-agent:')
    expect(create).toHaveBeenCalledWith(
      'new-account-project',
      expect.objectContaining({
        systemPrompt: document.spec.resources.collaboration.agents![0].systemPrompt,
        capabilityMode: 'follow_device',
      })
    )
  })

  it('creates each referenced definition once, even across groups, and ignores unused definitions', async () => {
    const { document, drafts, create, api } = fixture()
    document.spec.resources.collaboration.agents!.push({
      key: 'unused',
      name: 'Unused',
      runtime: 'codex',
      systemPrompt: '',
      capabilityDescription: '',
    })
    const result = await materializeTemplateAgents(
      api,
      'project',
      document,
      [...drafts, { ...drafts[0], name: 'Second group' }],
      'partial',
      undefined,
      routing
    )
    expect(create).toHaveBeenCalledTimes(6)
    expect(result.drafts[1].leader.id).toBe(result.drafts[0].leader.id)
  })

  it('binds same-named ACP models to distinct instances and exports portable definitions', async () => {
    const { document, drafts, create, api } = fixture()
    const definitions = document.spec.resources.collaboration.agents!
    const [first, second] = definitions
    first.runtime = 'acp'
    second.runtime = 'acp'
    const modelFor = (provider: string) => ({
      runtime: 'acp' as const,
      provider,
      model_id: 'shared-model',
      source: 'native' as const,
    })
    const antigravity = modelFor('antigravity-configured')
    const openCode = modelFor('opencode-configured')
    const result = await materializeTemplateAgents(
      api,
      'target',
      document,
      drafts,
      'partial',
      undefined,
      templateRoutingResolver('private-device', {
        [`template-agent:${first.key}`]: antigravity,
        [`template-agent:${second.key}`]: openCode,
      })
    )

    expect(create).toHaveBeenCalledWith(
      'target',
      expect.objectContaining({
        name: first.name,
        runtime: 'acp',
        executionPolicy: { mode: 'fixed', environment_id: 'private-device' },
        modelPolicy: { mode: 'fixed', model: antigravity },
      })
    )
    expect(create).toHaveBeenCalledWith(
      'target',
      expect.objectContaining({
        name: second.name,
        runtime: 'acp',
        executionPolicy: { mode: 'fixed', environment_id: 'private-device' },
        modelPolicy: { mode: 'fixed', model: openCode },
      })
    )

    const group = {
      ...result.drafts[0],
      execution_requirements: { required_tags: [] },
    } as unknown as CollaborationGroup
    const created = await Promise.all(create.mock.results.map(response => response.value))
    const resourceDefinitions = await readTemplateAgents(created, [group])
    const yaml = exportTemplate(
      templateFromProject(
        { name: 'Portable', description: '' },
        [group],
        'portable',
        'en',
        resourceDefinitions
      )
    )
    const imported = importTemplate(yaml)
    expect(imported.spec.resources.collaboration.agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: first.name, runtime: 'acp' }),
        expect.objectContaining({ name: second.name, runtime: 'acp' }),
      ])
    )
    expect(yaml).not.toMatch(
      /private-device|antigravity-configured|opencode-configured|shared-model/
    )
  })

  it('reports partial persistence when a later Agent fails', async () => {
    const { document, drafts, create, api } = fixture()
    create
      .mockResolvedValueOnce({ id: 'created', name: 'Coordinator' })
      .mockRejectedValueOnce(new Error('offline'))
    await expect(
      materializeTemplateAgents(api, 'project', document, drafts, 'partial', undefined, routing)
    ).rejects.toBeInstanceOf(PartialTemplateApplyError)
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('blocks an unsafe retry when Agents exist but the first group fails', async () => {
    const { document, drafts, api } = fixture()
    delete document.spec.resources.collaboration.project.taskAssignment
    delete document.spec.resources.collaboration.project.board
    api.projects = {
      createCollaborationGroup: vi.fn().mockRejectedValue(new Error('offline')),
    } as unknown as SharedWorkspaceApi['projects']
    await expect(
      applyProjectTemplate(api, 'project', document, drafts, 'zh-CN', 'partial', routing)
    ).rejects.toBeInstanceOf(PartialTemplateApplyError)
  })

  it('exports the right Agent when a project binding and a workspace Team share an ID', async () => {
    const agents = [
      { id: '9007199254741001', team_id: 12, name: 'Curator', runtime: 'wegent' },
      { id: '12', team_id: 23, name: 'Editor', runtime: 'wegent' },
    ]
    const leader = { kind: 'agent' as const, id: '12', responsibility: '' }
    const groups = (['project', 'workspace'] as const).map(
      owner_type =>
        ({
          owner_type,
          name: owner_type,
          description: '',
          leader,
          members: [leader],
          stages: [],
        }) as CollaborationGroup
    )
    const definitions = await readTemplateAgents(agents, groups, async teamId => ({
      name: teamId === 12 ? 'Curator' : 'Editor',
      runtime: 'codex',
      systemPrompt: 'Review the catalogue',
      capabilityDescription: '',
    }))
    const project = { name: 'Library', description: '' }
    const saved = templateFromProject(project, groups, 'catalogue', 'en', definitions)
    const result = importTemplate(exportTemplate(saved)).spec.resources.collaboration
    const names = new Map(result.agents?.map(agent => [agent.key, agent.name]))
    expect(result.groups.map(group => names.get(group.roles[0].agentKey!))).toEqual([
      'Editor',
      'Curator',
    ])
  })

  it('exports original prompts with portable references and recreates them in another account', async () => {
    const { document, drafts, api } = fixture()
    const result = await materializeTemplateAgents(
      api,
      'first-account',
      document,
      drafts,
      'partial',
      undefined,
      routing
    )
    const agents = document.spec.resources.collaboration.agents!.map(agent => ({
      ...agent,
      id: `new-${agent.name}`,
      executionDeviceId: 'private-device',
      apiKey: 'private-credential',
    }))
    const group = {
      ...result.drafts[0],
      stages: result.drafts[0].stages.map(stage => ({
        ...stage,
        assignee: stage.assignee,
      })),
      execution_requirements: { required_tags: [] },
    } as unknown as CollaborationGroup
    const saved = templateFromProject(
      { name: 'Portable', description: '' },
      [group],
      'portable',
      'en',
      await readTemplateAgents(agents, [group])
    )
    const yaml = exportTemplate(saved)
    expect(yaml).not.toContain('private-device')
    expect(yaml).not.toContain('private-credential')
    expect(yaml).not.toContain('first-account')
    expect(saved.spec.resources.collaboration.agents?.map(agent => agent.systemPrompt)).toEqual(
      document.spec.resources.collaboration.agents!.map(agent => agent.systemPrompt)
    )
    const imported = importTemplate(yaml)
    let secondId = 0
    const create = vi.fn(async () => ({
      id: `second-${++secondId}`,
      name: 'Created',
    }))
    const second = await materializeTemplateAgents(
      { agents: { ...api.agents, create } },
      'second-account',
      imported,
      bindTemplate(imported, templateAgentBindings(imported)),
      'partial',
      undefined,
      routing
    )
    expect(create).toHaveBeenCalledTimes(6)
    expect(second.agentIds.size).toBe(6)
  })

  it('preserves manual approval, workspace and concurrency policies', async () => {
    const { document, drafts, create, api } = fixture()
    Object.assign(document.spec.resources.collaboration.agents![0], {
      executionMode: 'manual_approval',
      workspacePolicy: 'git_worktree',
      maxConcurrentExecutions: 3,
    })
    await materializeTemplateAgents(
      api,
      'target',
      importTemplate(exportTemplate(document)),
      drafts,
      'partial',
      undefined,
      routing
    )
    expect(create).toHaveBeenCalledWith(
      'target',
      expect.objectContaining({
        executionMode: 'manual_approval',
        workspacePolicy: 'git_worktree',
        maxConcurrentExecutions: 3,
      })
    )
  })

  it('rejects credentials, dangling references, duplicate keys and incompatible human roles', () => {
    const { document } = fixture()
    const definitions = document.spec.resources.collaboration
    definitions.agents![0] = {
      ...definitions.agents![0],
      apiKey: 'secret',
    } as (typeof definitions.agents)[0]
    expect(() => validateTemplate(document)).toThrow('agent')
    delete (definitions.agents![0] as unknown as Record<string, unknown>).apiKey
    definitions.groups[0].roles[0].agentKey = 'missing'
    expect(() => validateTemplate(document)).toThrow('role.agentKey')
    definitions.groups[0].roles[0].agentKey = definitions.agents![0].key
    definitions.groups[0].roles[0].defaultKind = 'human'
    expect(() => validateTemplate(document)).toThrow('role.agentKey')
  })
})

it('resolves every referenced runtime before any Agent is created', async () => {
  const { document, drafts, create, api } = fixture()
  document.spec.resources.collaboration.agents![5].runtime = 'claude_code'
  const resolve = vi.fn(async (runtime: Parameters<TemplateRoutingResolver>[0]) => {
    if (runtime === 'claude_code') throw new Error('Missing Claude default')
    return routing(runtime)
  })
  await expect(
    materializeTemplateAgents(api, 'target', document, drafts, 'partial', undefined, resolve)
  ).rejects.toThrow('Missing Claude default')
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(create).not.toHaveBeenCalled()
})
