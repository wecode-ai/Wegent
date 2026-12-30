import { describe, expect, it } from 'vitest'
import { templateAgentBindings, templateAgentId } from './agents'
import { builtinCollaborationTemplates, localizeBuiltinTemplateRecord } from './builtins'
import { createTemplateBindingsDraft } from './templateBindingsDraft'
import {
  bindTemplate,
  exportTemplate,
  importTemplate,
  templateFromProject,
  validateTemplate,
} from './document'
import type { CollaborationGroup } from '../types'

describe('portable collaboration templates', () => {
  it('ships the complete product lifecycle and round-trips through YAML', () => {
    const document = builtinCollaborationTemplates()[0].document
    expect(document.spec.resources.collaboration.groups[0].roles).toHaveLength(6)
    expect(document.spec.resources.collaboration.groups[0].stages.map(stage => stage.name)).toEqual(
      ['产品定义', '体验设计', '技术方案', '研发实现', '测试验收', '发布交付']
    )
    expect(importTemplate(exportTemplate(document))).toEqual(document)
  })

  it('round-trips custom roles and stages without adding issue routing or a board', () => {
    const { document } = builtinCollaborationTemplates().find(
      record => record.document.metadata.name === 'content-creation'
    )!
    document.metadata = { name: 'custom-workflow', namespace: 'default' }
    document.spec.resources.collaboration.project = { name: 'Editorial', description: '' }
    const portable = importTemplate(exportTemplate(document))
    const { project } = portable.spec.resources.collaboration
    expect(project.taskAssignment).toBeUndefined()
    expect(project.board).toBeUndefined()
    const bindings = templateAgentBindings(portable)
    const [draft] = bindTemplate(portable, bindings)
    expect(draft.leader.id).toBe(bindings.main['role-0'].id)
    expect(draft.members).toHaveLength(3)
    expect(draft.stages.map(stage => stage.assignee?.id ?? null)).toEqual([
      null,
      bindings.main['role-1'].id,
      bindings.main['role-2'].id,
      bindings.main['role-2'].id,
    ])

    bindings.main['role-2'] = bindings.main['role-1']
    const [shared] = bindTemplate(portable, bindings)
    expect(shared.members).toHaveLength(2)
    expect(shared.stages[1].assignee).toEqual(shared.stages[2].assignee)
  })

  it.each(['zh-CN', 'en'] as const)('applies role constraints to existing members (%s)', locale => {
    const record = builtinCollaborationTemplates().find(
      record => record.document.metadata.name === 'research-analysis'
    )!
    const { document } = localizeBuiltinTemplateRecord(record, locale)
    const candidate = { kind: 'agent' as const, id: '42', label: 'Analyst', responsibility: '' }
    const group = document.spec.resources.collaboration.groups[0]
    group.roles.reverse()
    const editor = createTemplateBindingsDraft(document, [candidate])
    editor.assign('main', group.leaderRole, 'agent:42')
    const [draft] = editor.getSnapshot().validation.drafts!
    const leaderRole = group.roles.find(role => role.key === group.leaderRole)!
    expect(draft.leader.responsibility).toBe(leaderRole.responsibility)
    expect(draft.members[0]).toEqual(draft.leader)
    editor.assign('main', 'role-1', 'agent:42')
    expect(editor.getSnapshot().validation).toEqual({ drafts: null, error: 'leader_executor' })
    editor.assign('main', group.leaderRole, `agent:${templateAgentId(leaderRole.agentKey!)}`)
    editor.assign('main', 'role-2', 'agent:42')
    expect(editor.getSnapshot().validation.drafts![0].members[1].responsibility).toBe(
      group.roles
        .filter(role => role.key !== group.leaderRole)
        .map(role => role.responsibility)
        .join('\n')
    )
  })

  it('rejects duplicate YAML keys, aliases, ownership, credentials and dangling roles', () => {
    expect(() => importTemplate('kind: Template\nkind: Ghost')).toThrow()
    expect(() => importTemplate('x: &x [1]\ny: *x')).toThrow()
    const document = structuredClone(builtinCollaborationTemplates()[0].document)
    expect(() => validateTemplate({ ...document, user_id: 7 })).toThrow()
    document.spec.resources.collaboration.groups[0].stages[0].ownerRole = 'missing'
    expect(() => validateTemplate(document)).toThrow()
    expect(() => importTemplate('x'.repeat(1024 * 1024 + 1))).toThrow('file_size')
  })

  it('binds only explicitly selected identities and preserves the coordinator invariant', () => {
    const document = builtinCollaborationTemplates()[0].document
    const group = document.spec.resources.collaboration.groups[0]
    expect(() => bindTemplate(document, {})).toThrow('unbound_roles')
    const selected = Object.fromEntries(
      group.roles.map((role, index) => [
        role.key,
        {
          kind: index === 0 ? ('human' as const) : ('agent' as const),
          id: String(index + 1),
          name: `Member ${index}`,
          responsibility: '',
        },
      ])
    )
    const drafts = bindTemplate(document, { [group.key]: selected })
    expect(drafts[0].members).toHaveLength(6)
    expect(drafts[0].stages[0].assignee?.id).toBe('2')
    selected[group.roles[1].key] = selected[group.leaderRole]
    expect(() => bindTemplate(document, { [group.key]: selected })).toThrow('leader_executor')
  })

  it('exports all project groups without original users, agents, tasks or credentials', () => {
    const group = {
      name: 'Delivery',
      description: 'Goal',
      instructions: 'Coordinate and review',
      leader: { kind: 'human', id: 'secret-user', responsibility: '' },
      members: [
        { kind: 'human', id: 'secret-user', responsibility: '' },
        { kind: 'agent', id: 'secret-agent', responsibility: 'Implement' },
      ],
      stages: [
        {
          id: 'implementation',
          name: 'Implement',
          description: 'Verify acceptance',
          assignee: {
            kind: 'agent',
            id: 'secret-agent',
            responsibility: 'Implement',
          },
        },
      ],
      execution_requirements: { required_tags: ['macos'] },
    } as CollaborationGroup
    const template = templateFromProject(
      { name: 'Project', description: 'Goal' },
      [group, { ...group, name: 'Review' }],
      'portable-example'
    )
    const yaml = exportTemplate(template)
    expect(template.spec.resources.collaboration.groups).toHaveLength(2)
    expect(yaml).not.toContain('secret-user')
    expect(yaml).not.toContain('secret-agent')
    expect(template.spec.resources.collaboration.groups[0].stages[0].ownerRole).toBe('role-1')
    expect(
      template.spec.resources.collaboration.groups[0].executionRequirements.requiredTags
    ).toEqual(['macos'])
  })
})
