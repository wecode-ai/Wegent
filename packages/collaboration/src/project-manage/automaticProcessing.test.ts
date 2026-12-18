import { describe, expect, it } from 'vitest'
import type { WorkspaceAutomationRule } from '../ports/SharedWorkspaceApi'
import {
  buildScheduleCron,
  processingTargets,
  draftFromRule,
  automationPatch,
  EMPTY_DRAFT,
  eventTypesForHook,
  externalEventConfig,
  scheduleLabel,
} from './automaticProcessing'

describe('statutory workday schedule drafts', () => {
  const stored = {
    ...EMPTY_DRAFT,
    id: 'rule',
    version: 1,
    triggerType: 'schedule',
    targetName: '',
    eventType: null,
    eventConfig: {},
    timezone: 'Asia/Shanghai',
    projectId: 'project',
    executionDeviceId: null,
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: null,
    createdAt: '',
    updatedAt: '',
  } as WorkspaceAutomationRule

  it('keeps the stored execution scope and bindings when editing a rule', () => {
    const subscription = {
      execution_target: 'continue_binding',
      subscription_id: 'hook',
      repositories: ['org/app'],
      targetBranches: ['main'],
      sources: ['github'],
    }
    const prRule: WorkspaceAutomationRule = {
      ...stored,
      triggerType: 'event',
      eventType: 'change_request.checks_failed',
      eventConfig: subscription,
    }
    for (const rule of [
      stored,
      { ...stored, eventConfig: { execution_target: 'create_issue' } },
      prRule,
    ]) {
      const patch = automationPatch(draftFromRule(rule), {
        ...rule,
        eventConfig: { executionTarget: 'existing_issue' },
        enabled: false,
      })
      expect(patch.enabled).toBe(false)
      expect(patch).not.toHaveProperty('eventConfig')
      expect(patch).not.toHaveProperty('targetId')
      expect(patch).not.toHaveProperty('executionDeviceId')
    }
    const changed = { ...draftFromRule(prRule), hookId: 'other' }
    const scopedConfig = {
      execution_target: 'continue_binding',
      subscription_id: 'other',
      repositories: ['org/app'],
      target_branches: ['main'],
      sources: ['github'],
    }
    expect(automationPatch(changed, prRule).eventConfig).toEqual(scopedConfig)
    const completed = { ...changed, eventType: 'change_request.checks_completed' as const }
    expect(automationPatch(completed, prRule).eventConfig).toEqual({
      ...scopedConfig,
      require_head_match: true,
    })
    expect(externalEventConfig({ ...changed, eventType: 'document.changed' })).toEqual({
      execution_target: 'create_issue',
      subscription_id: 'other',
    })
  })

  it('infers the processing boundary only for status rules without a transition or statuses', () => {
    const status = (eventConfig: Record<string, unknown>) =>
      draftFromRule({
        ...stored,
        triggerType: 'event',
        eventType: 'task.status_changed',
        eventConfig,
      }).statusTransition
    expect(status({})).toBe('entered_processing')
    expect(status({ transition: 'any' })).toBe('any')
    expect(status({ statuses: ['review'] })).toBe('any')
  })

  it('keeps hidden status filters when switching to the processing boundary', () => {
    const rule: WorkspaceAutomationRule = {
      ...stored,
      triggerType: 'event',
      eventType: 'task.status_changed',
      eventConfig: {
        execution_target: 'existing_issue',
        transition: 'any',
        statuses: ['review'],
        tags: ['feedback-candidate'],
      },
    }
    const draft = draftFromRule(rule)
    draft.statuses = []
    draft.statusTransition = 'entered_processing'
    const eventConfig = { executionTarget: 'existing_issue', transition: 'entered_processing' }
    expect(automationPatch(draft, { ...rule, eventConfig }).eventConfig).toEqual({
      ...eventConfig,
      tags: ['feedback-candidate'],
    })
  })

  it('resumes only a matching commit for completed check webhooks', () => {
    const hook = {
      id: 'hook',
      projectId: 'project',
      name: 'PR',
      sourceType: 'github',
      status: 'active' as const,
      collectionMode: 'webhook',
      version: 1,
    }
    const eventType = 'change_request.checks_completed'
    expect(eventTypesForHook(hook)).toContain(eventType)
    expect(eventTypesForHook({ ...hook, sourceType: 'gitlab' })).not.toContain(eventType)
    expect(eventTypesForHook({ ...hook, collectionMode: 'poll' })).not.toContain(eventType)
    expect(eventTypesForHook({ ...hook, status: 'disabled' })).not.toContain(eventType)
    expect(externalEventConfig({ ...EMPTY_DRAFT, eventType, hookId: hook.id })).toEqual({
      subscription_id: 'hook',
      execution_target: 'continue_binding',
      require_head_match: true,
    })
  })

  it('preserves legacy Monday–Friday semantics and defaults the filter to off', () => {
    const rule = { ...stored }
    delete rule.workdayOnly
    expect(draftFromRule(rule).workdayOnly).toBe(false)
    expect(draftFromRule({ ...rule, workdayOnly: true }).workdayOnly).toBe(true)
    expect(EMPTY_DRAFT.workdayOnly).toBe(false)
    expect(scheduleLabel(rule.cronExpression!, 'zh-CN')).toBe('周一至周五 09:00')
    expect(scheduleLabel(rule.cronExpression!, 'en')).toBe('Monday–Friday at 09:00')
  })

  it.each(['0 9 * * *', '0 9 * * 1-5', '15 */3 * * *'])(
    'describes the additional filter without changing %s',
    cron => {
      expect(scheduleLabel(cron, 'zh-CN', true)).toContain('仅中国大陆法定工作日')
      expect(scheduleLabel(cron, 'en', true)).toContain('Mainland China statutory workdays only')
      expect(scheduleLabel(cron, 'en', false)).not.toContain('statutory')
    }
  )

  it('keeps daily dates unrestricted for make-up working weekends', () => {
    expect(buildScheduleCron({ frequency: 'daily', time: '09:00', weekday: '1' })).toBe('0 9 * * *')
  })
})

it('offers one leader route while preserving older direct rules with colliding IDs', () => {
  const leader = { kind: 'agent' as const, id: 'lead', responsibility: '' }
  const targets = processingTargets(
    [
      { id: 'lead', name: 'Builder' },
      { id: 'route', name: 'Reviewer' },
    ],
    [],
    [
      {
        id: 'route',
        name: 'Old team',
        workspace_id: 'ws',
        owner_id: 'project',
        owner_type: 'project',
        created_at: '',
        updated_at: '',
        version: 1,
        description: '',
        coordination_mode: 'manager',
        stages: [],
        created_by_user_id: 1,
        leader,
        members: [leader, { ...leader, id: 'route', name: 'Reviewer' }],
      },
    ]
  )
  expect(targets.agent).toEqual([
    { targetKind: 'agent', targetId: 'route', name: 'Reviewer' },
    {
      targetKind: 'collaboration_group',
      targetId: 'route',
      name: 'Builder',
      description: 'Reviewer',
    },
  ])
  expect(targets.byKey.get('agent:lead')?.name).toBe('Builder')
  expect(targets.byKey.get('agent:route')?.name).toBe('Reviewer')
  expect(targets.byKey.get('collaboration_group:route')?.name).toBe('Builder')
})
