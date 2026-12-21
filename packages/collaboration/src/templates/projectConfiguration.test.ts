import { describe, expect, it, vi } from 'vitest'
import type { SharedWorkspaceApi, WorkspaceAutomationRule } from '../ports/SharedWorkspaceApi'
import { validateAutomationRunnerSelection } from '../runner-selection'
import type { CollaborationGroup, CollaborationProject } from '../types'
import { templateAgentBindings } from './agents'
import { builtinCollaborationTemplates } from './builtins'
import {
  bindTemplate,
  exportTemplate,
  importTemplate,
  templateFromProject,
  validateTemplate,
} from './document'
import { applyProjectTemplate } from './projectConfiguration'
import { PartialTemplateApplyError } from './apply'

function fixture() {
  const document = structuredClone(builtinCollaborationTemplates()[0].document)
  const definition = document.spec.resources.collaboration.groups[0]
  const drafts = bindTemplate(document, {
    [definition.key]: Object.fromEntries(
      definition.roles.map(role => [
        role.key,
        {
          kind: 'agent',
          id: role.key === definition.leaderRole ? 'coordinator' : 'executor',
          responsibility: '',
        },
      ])
    ),
  })
  const group = {
    ...drafts[0],
    id: 'live-group-id',
    owner_type: 'project',
    owner_id: 'project-1',
    coordination_mode: 'manager',
    execution_requirements: { required_tags: [] },
  } as unknown as CollaborationGroup
  const project = {
    id: 'project-1',
    name: 'Workflow',
    description: '',
    version: 7,
    tags: ['business'],
    board_views: {
      schema_version: 1,
      default_view_id: 'original',
      views: [{ id: 'original', name: 'Existing', columns: [] }],
    },
  } as unknown as CollaborationProject
  const api = {
    projects: {
      get: vi.fn(async () => project),
      update: vi.fn(async () => project),
      createCollaborationGroup: vi.fn(async () => group),
    },
    agents: {
      create: vi.fn(),
      list: vi.fn(async () =>
        ['coordinator', 'executor'].map(id => ({
          id,
          executionPolicy: { mode: 'fixed', environment_id: 'runner' },
          modelPolicy: {
            mode: 'fixed',
            model: { runtime: 'codex', provider: 'test', model_id: 'model' },
          },
        }))
      ),
    },
    automations: {
      list: vi.fn(async () => [] as WorkspaceAutomationRule[]),
      create: vi.fn(),
    },
  } as unknown as SharedWorkspaceApi
  return { api, document, drafts, group, project }
}

describe('template execution defaults', () => {
  it('routes new tasks to the persisted group and makes the stage view default without changing the status board', async () => {
    const { api, document, drafts, group, project } = fixture()
    vi.mocked(api.projects.update).mockImplementationOnce(async () => ({
      ...project,
      version: 8,
      leader_agent_id: 'coordinator',
    }))
    project.board_config = {
      group_by: 'status',
      processing_start_status_id: 'in_progress',
      statuses: [
        { id: 'inbox', name: '收集箱', color: 'gray' },
        { id: 'pending', name: '待开始', color: 'gray' },
        { id: 'in_progress', name: '进行中', color: 'blue' },
        { id: 'in_review', name: '待确认', color: 'purple' },
        { id: 'completed', name: '已完成', color: 'green' },
      ],
    }
    await applyProjectTemplate(api, project.id, document, drafts, 'zh-CN', 'Partial')
    expect(api.automations!.create).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({
        enabled: true,
        triggerType: 'event',
        eventType: 'task.created',
        targetKind: 'collaboration_group',
        targetId: group.id,
        eventConfig: { executionTarget: 'existing_issue' },
      })
    )
    expect(api.projects.update).toHaveBeenNthCalledWith(1, project.id, {
      version: 7,
      leaderAgentId: 'coordinator',
    })
    const update = vi.mocked(api.projects.update).mock.calls[1][1]
    expect(update.version).toBe(8)
    expect(update).not.toHaveProperty('leaderAgentId')
    expect(update.boardConfig).toEqual(project.board_config)
    const views = update.boardViews!
    expect(views.views[0].id).toBe('original')
    const defaultView = views.views.find(view => view.id === views.default_view_id)!
    expect(
      defaultView.columns.filter(column => column.type === 'tag').map(column => column.value)
    ).toEqual(document.spec.resources.collaboration.project.board!.tags)
    expect(defaultView.columns[0].type).toBe('unmatched')
    expect(update.tags).toContain('business')
    const exported = templateFromProject(
      {
        ...project,
        board_views: views,
        automatic_processing_rules: [
          {
            eventType: 'task.created',
            targetKind: 'collaboration_group',
            targetId: group.id,
            enabled: true,
          } as WorkspaceAutomationRule,
        ],
      },
      [group],
      'exported'
    )
    expect(exported.spec.resources.collaboration.project.taskAssignment).toEqual({
      enabled: true,
      groupKey: 'group-1',
    })
    expect(exported.spec.resources.collaboration.project.board?.tags).toEqual(
      document.spec.resources.collaboration.project.board?.tags
    )
    expect(exported.spec.resources.collaboration.groups[0].roles[0].defaultKind).toBe('agent')
    expect(JSON.stringify(exported)).not.toContain(group.id)
  })

  it('imports definitions and leaves automatic execution disabled until routing is configured', async () => {
    const { api, document, drafts, project } = fixture()
    vi.mocked(api.agents.list).mockResolvedValue(
      ['coordinator', 'executor'].map(id => ({
        id,
        name: id,
        executionPolicy: { mode: 'user_select' },
        modelPolicy: { mode: 'user_select' },
      }))
    )
    await applyProjectTemplate(api, project.id, document, drafts, 'zh-CN', 'Partial')
    expect(api.projects.createCollaborationGroup).toHaveBeenCalledOnce()
    expect(api.automations!.create).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({ enabled: false })
    )
  })

  it('keeps a missing local model bound and saves the complete workflow with a disabled rule', async () => {
    const { api, document, drafts, project, group } = fixture()
    project.project_store = 'local'
    const model = {
      runtime: 'codex',
      provider: 'test',
      model_id: 'model',
      source: 'native',
    } as const
    const member = {
      runtime: 'codex',
      executionPolicy: { mode: 'fixed', environment_id: 'runner' },
      modelPolicy: { mode: 'fixed', model },
    } as const
    const binding = structuredClone(member)
    const alternative = {
      ...model,
      model_id: 'other',
      label: 'Other',
      account_label: '',
      local_model_id: 'other',
      is_default: true,
    }
    const catalog = {
      members: [{ ...member, modelPolicy: { mode: 'fixed' as const, model: alternative } }, member],
      environments: [
        {
          id: 'runner',
          device_key: 'runner',
          name: 'Runner',
          owner_type: 'user' as const,
          owner_id: '0',
          project_authorized: true,
          status: 'online' as const,
          models: [alternative],
        },
      ],
      loadCatalog: vi.fn(async () => ({ byKey: new Map(), models: [] })),
    }
    const saved: WorkspaceAutomationRule[] = []
    vi.mocked(api.automations!.create).mockImplementation(
      async (projectId, { onUnavailableModel, ...input }) => {
        const rule = { ...input, projectId, id: 'rule' } as WorkspaceAutomationRule
        await validateAutomationRunnerSelection({ ...catalog, rule, onUnavailableModel })
        saved.push(rule)
        return rule
      }
    )
    await applyProjectTemplate(api, project.id, document, drafts, 'zh-CN', 'Partial')
    expect(saved).toMatchObject([{ enabled: false, targetId: group.id }])
    expect(saved[0].runnerSelection).toBeUndefined()
    expect(member).toEqual(binding)
    expect(api.projects.update).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({ boardViews: expect.anything() })
    )
    expect(catalog.loadCatalog).not.toHaveBeenCalled()
    const activation = { ...catalog, previous: saved[0], rule: { ...saved[0], enabled: true } }
    await expect(validateAutomationRunnerSelection(activation)).rejects.toThrow(
      'RUNNER_MODEL_UNAVAILABLE'
    )
    catalog.environments[0].models.push({ ...alternative, ...model })
    await validateAutomationRunnerSelection(activation)
    expect(activation.rule.enabled).toBe(true)
  })

  it('keeps external cloud boards eligible for new issue assignment', async () => {
    const { api, document, drafts, project } = fixture()
    project.project_store = 'backend'
    project.task_provider = 'github'
    await applyProjectTemplate(api, project.id, document, drafts, 'en', 'Partial')
    expect(api.automations!.create).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({ eventType: 'task.created', enabled: true })
    )
  })

  it('restores legacy tag grouping while preserving the configured status order and existing views', async () => {
    const { api, document, drafts, project } = fixture()
    project.leader_agent_id = 'existing'
    project.board_config = {
      group_by: 'tag',
      processing_start_status_id: 'active',
      statuses: [
        { id: 'active', name: 'Active', color: 'blue' },
        { id: 'queued', name: 'Queued', color: 'gray' },
        { id: 'done', name: 'Done', color: 'green' },
      ],
      schedule_view: {
        status_filter: 'active',
        assignee_filter: null,
        tag_filter: 'business',
        group_by: 'tag',
        sort_by: 'due_asc',
      },
    }
    const originalConfig = structuredClone(project.board_config)
    const originalViews = structuredClone(project.board_views)

    await applyProjectTemplate(api, project.id, document, drafts, 'zh-CN', 'Partial')

    const update = vi.mocked(api.projects.update).mock.calls[0][1]
    expect(api.projects.update).toHaveBeenCalledTimes(1)
    expect(update).not.toHaveProperty('leaderAgentId')
    expect(update.boardConfig).toEqual({
      ...originalConfig,
      group_by: 'status',
    })
    expect(update.boardViews!.views.slice(0, originalViews!.views.length)).toEqual(
      originalViews!.views
    )
    expect(project.board_config).toEqual(originalConfig)
    expect(project.board_views).toEqual(originalViews)
    expect(project.tags).toEqual(['business'])
  })

  it('rejects a competing creation rule before adding any group', async () => {
    const { api, document, drafts } = fixture()
    vi.mocked(api.automations!.list).mockResolvedValue([
      { eventType: 'task.created', enabled: true } as WorkspaceAutomationRule,
    ])
    await expect(
      applyProjectTemplate(api, 'project-1', document, drafts, 'zh-CN', 'Partial')
    ).rejects.toThrow('已有')
    expect(api.projects.createCollaborationGroup).not.toHaveBeenCalled()
    expect(api.projects.update).not.toHaveBeenCalled()
  })

  it.each([
    ['priorities', ['high', 'not-a-priority']],
    ['priorities', [' high']],
    ['tags', ['🎨'.repeat(33)]],
    ['tags', ['desk ']],
    ['tags', ['\u0085desk']],
    ['tags', ['\ud83c']],
    ['sources', ['\u0085']],
  ] as const)(
    'rejects invalid %s %j on import and before any project writes',
    async (field, values) => {
      const { api, document } = fixture()
      const drafts = bindTemplate(document, templateAgentBindings(document))
      document.spec.resources.collaboration.project.taskAssignment![field] = [...values]
      const path = `project.taskAssignment.${field}`
      expect(() => importTemplate(JSON.stringify(document))).toThrow(path)
      await expect(
        applyProjectTemplate(api, 'project-1', document, drafts, 'en', 'Partial')
      ).rejects.toThrow(path)
      expect(api.agents.create).not.toHaveBeenCalled()
      expect(api.projects.createCollaborationGroup).not.toHaveBeenCalled()
      expect(api.projects.update).not.toHaveBeenCalled()
      expect(api.automations!.create).not.toHaveBeenCalled()
    }
  )

  it('reports partial configuration failure without recreating saved groups', async () => {
    const { api, document, drafts } = fixture()
    vi.mocked(api.projects.update).mockRejectedValue(new Error('Version conflict'))
    await expect(
      applyProjectTemplate(api, 'project-1', document, drafts, 'zh-CN', 'Partial')
    ).rejects.toBeInstanceOf(PartialTemplateApplyError)
    expect(api.projects.createCollaborationGroup).toHaveBeenCalledTimes(1)
    expect(api.automations!.create).toHaveBeenCalledTimes(1)
  })

  it('validates logical routing references, role types and tag constraints', () => {
    for (const mutate of [
      (d: ReturnType<typeof fixture>['document']) => {
        d.spec.resources.collaboration.project.taskAssignment!.groupKey = 'foreign-group-id'
      },
      (d: ReturnType<typeof fixture>['document']) => {
        d.spec.resources.collaboration.project.board!.tags = ['a', 'a']
      },
      (d: ReturnType<typeof fixture>['document']) => {
        d.spec.resources.collaboration.project.board!.tags = ['x'.repeat(33)]
      },
    ]) {
      const { document } = fixture()
      mutate(document)
      expect(() => validateTemplate(document)).toThrow()
    }
  })
})

it('preserves routing filters and selects the enabled rule when exporting a project', async () => {
  const { api, project, group } = fixture()
  const filters = {
    tags: ['review', '🎨'.repeat(32)],
    priorities: ['none', 'low', 'medium', 'high', 'urgent'],
    sources: ['github'],
  }
  const rules = [
    {
      eventType: 'task.created',
      targetKind: 'collaboration_group',
      targetId: group.id,
      enabled: false,
    },
    {
      eventType: 'task.created',
      targetKind: 'collaboration_group',
      targetId: group.id,
      enabled: true,
      eventConfig: { ...filters, subscription_id: 'source-only' },
    },
  ] as WorkspaceAutomationRule[]
  const exported = templateFromProject(
    { ...project, automatic_processing_rules: rules },
    [group],
    'filtered'
  )
  const document = importTemplate(exportTemplate(exported))
  expect(document.spec.resources.collaboration.project.taskAssignment).toEqual({
    enabled: true,
    groupKey: 'group-1',
    ...filters,
  })
  const definition = document.spec.resources.collaboration.groups[0]
  const drafts = bindTemplate(document, {
    [definition.key]: Object.fromEntries(
      definition.roles.map((role, index) => [role.key, group.members[index]])
    ),
  })
  await applyProjectTemplate(api, project.id, document, drafts, 'zh-CN', 'Partial')
  expect(api.automations!.create).toHaveBeenCalledWith(
    project.id,
    expect.objectContaining({
      eventConfig: {
        executionTarget: 'existing_issue',
        ...filters,
      },
    })
  )
})
