import { describe, expect, it } from 'vitest'
import { createCollaborationTranslator } from '../i18n'
import type { WorkspaceAutomationRule } from '../ports/SharedWorkspaceApi'
import { needsAutomationRunnerValidation } from '../runner-selection'
import {
  automaticProcessingSaveError,
  buildScheduleCron,
  processingTargetKey,
  processingTargetLabel,
  processingTargets,
  draftFromRule,
  automationPatch,
  EMPTY_DRAFT,
  eventTypesForHook,
  externalEventConfig,
  externalEventError,
  externalHookSelection,
  scheduleLabel,
} from './automaticProcessing'

describe('automatic processing drafts', () => {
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

  it('validates live runner changes without checking paused, human or unchanged assignments', () => {
    const rule: WorkspaceAutomationRule = {
      ...stored,
      enabled: true,
      targetKind: 'agent',
      targetId: 'agent',
      eventConfig: { executionTarget: 'existing_issue' },
      runnerSelection: {
        execution_policy: { mode: 'fixed', environment_id: 'device' },
        model: { runtime: 'codex', provider: 'native', model_id: 'fixed' },
      },
    }
    expect(needsAutomationRunnerValidation({ ...rule, enabled: false }, rule)).toBe(false)
    expect(needsAutomationRunnerValidation({ ...rule, targetKind: 'human' }, rule)).toBe(false)
    expect(needsAutomationRunnerValidation({ ...structuredClone(rule), name: 'new' }, rule)).toBe(
      false
    )
    expect(needsAutomationRunnerValidation(rule)).toBe(true)
    expect(needsAutomationRunnerValidation(rule, { ...rule, enabled: false })).toBe(true)
    for (const patch of [
      { targetKind: 'collaboration_group' as const },
      { targetId: 'other' },
      { executionDeviceId: 'other' },
      { eventConfig: { execution_target: 'create_issue' } },
      {
        runnerSelection: {
          ...rule.runnerSelection,
          model: { ...rule.runnerSelection!.model!, model_id: 'new' },
        },
      },
    ]) {
      expect(needsAutomationRunnerValidation({ ...rule, ...patch }, rule)).toBe(true)
    }
  })

  it('localizes an unavailable agent at validation and after a concurrent archive', () => {
    for (const message of [
      'AUTOMATION_AGENT_UNAVAILABLE',
      'Invalid: Automation agent is unavailable in this project',
      'Automation roles are unavailable',
    ]) {
      const unavailable = new Error(message)
      expect(
        automaticProcessingSaveError(unavailable, createCollaborationTranslator('zh-CN')).message
      ).toContain('智能体不可用')
      expect(
        automaticProcessingSaveError(unavailable, createCollaborationTranslator('en')).message
      ).toContain('agent assigned to this rule is unavailable')
    }
  })

  it('keeps the stored execution scope and bindings when editing a rule', () => {
    const subscription = {
      execution_target: 'continue_binding',
      subscription_id: 'hook',
      repositories: ['org/app'],
      targetBranches: ['main'],
      sources: ['github'],
      excluded_check_apps: ['review-bot'],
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
    const checksConfig = { ...scopedConfig, excluded_check_apps: ['review-bot'] }
    expect(automationPatch(changed, prRule).eventConfig).toEqual(checksConfig)
    const completed = { ...changed, eventType: 'change_request.checks_completed' as const }
    expect(automationPatch(completed, prRule).eventConfig).toEqual({
      ...checksConfig,
      require_head_match: true,
    })
    expect(externalEventConfig({ ...changed, eventType: 'change_request.merge_conflict' })).toEqual(
      scopedConfig
    )
    expect(externalEventConfig({ ...changed, eventType: 'document.changed' })).toEqual({
      execution_target: 'create_issue',
      subscription_id: 'other',
    })
  })

  it('preserves a feedback handoff on target edits without copying it to external events', () => {
    const rule: WorkspaceAutomationRule = {
      ...stored,
      triggerType: 'event',
      eventType: 'task.created',
      eventConfig: {
        feedback_handoff: { project_id: '22', automation_id: 'accept' },
        tags: ['feedback'],
      },
      targetKind: 'collaboration_group',
      targetId: 'same-id',
      runnerSelection: { execution_policy: { mode: 'project_pool' } },
    }
    const unchanged = automationPatch(draftFromRule(rule), { ...rule, runnerSelection: undefined })
    expect({ ...rule, ...unchanged }.runnerSelection).toEqual(rule.runnerSelection)
    const draft = { ...draftFromRule(rule), targetKind: 'agent' as const }
    const patch = automationPatch(draft, { ...rule, targetKind: draft.targetKind })
    expect(patch).toMatchObject({ targetKind: 'agent', targetId: 'same-id' })
    expect(patch).not.toHaveProperty('eventConfig')
    expect(
      externalEventConfig({ ...draft, eventType: 'change_request.checks_failed', hookId: 'hook' })
    ).toEqual({ subscription_id: 'hook', execution_target: 'create_issue' })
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

  it('replaces only the edited tag and retains the other filters', () => {
    const rule: WorkspaceAutomationRule = {
      ...stored,
      triggerType: 'event',
      eventType: 'task.tag_added',
      eventConfig: {
        execution_target: 'existing_issue',
        tags: ['proof', 'interviews'],
        sources: ['wework'],
        priorities: ['high'],
      },
    }
    const draft = { ...draftFromRule(rule), tag: ' verify ' }
    const eventConfig = { executionTarget: 'existing_issue', tags: ['verify'] }
    expect(automationPatch(draft, { ...rule, eventConfig }).eventConfig).toEqual({
      ...rule.eventConfig,
      tags: ['verify', 'interviews'],
    })
    expect(rule.eventConfig.tags).toEqual(['proof', 'interviews'])
    const created = { ...rule, eventType: 'task.created' as const }
    const edit = draftFromRule(created)
    expect(automationPatch({ ...edit, tag: 'verify' }, created).eventConfig).toEqual({
      ...rule.eventConfig,
      tags: ['verify', 'interviews'],
    })
    expect(automationPatch({ ...edit, tag: '' }, created).eventConfig).toEqual({
      ...rule.eventConfig,
      tags: ['interviews'],
    })
  })

  it('retains compatible task filters without moving handoffs or status conditions to other triggers', () => {
    const filters = {
      sources: ['github', 'wework'],
      priorities: ['high'],
      tags: ['proof', 'review'],
    }
    const target = { executionTarget: 'existing_issue' }
    const created: WorkspaceAutomationRule = {
      ...stored,
      triggerType: 'event',
      eventType: 'task.created',
      eventConfig: {
        ...target,
        ...filters,
        feedback_handoff: { project_id: '22', automation_id: 'accept' },
        feedback_handoff_grant: { project_id: '22' },
      },
    }
    const tagged = {
      ...created,
      eventType: 'task.tag_added' as const,
      eventConfig: { ...target, ...filters },
    }
    const draft = { ...draftFromRule(created), trigger: 'tag_added' as const }
    const tagInput = { ...tagged, eventConfig: { ...target, tags: [draft.tag] } }
    expect(automationPatch(draft, tagInput).eventConfig).toEqual(tagged.eventConfig)
    const edited = { ...tagInput, eventConfig: { ...target, tags: ['new'] } }
    expect(automationPatch({ ...draft, tag: 'new' }, edited).eventConfig).toEqual({
      ...tagged.eventConfig,
      tags: ['new'],
    })
    const status = {
      ...created,
      eventType: 'task.status_changed' as const,
      eventConfig: { ...target, transition: 'any', statuses: ['review'] },
    }
    const changed = { ...draftFromRule(tagged), trigger: 'status_changed' as const }
    const scoped = { ...status.eventConfig, ...filters }
    expect(automationPatch(changed, status).eventConfig).toEqual(scoped)
    for (const sources of [
      ['github', 'local'],
      ['github', 'local', 'wework'],
    ]) {
      const original = { ...created, eventConfig: { ...created.eventConfig, sources } }
      expect(automationPatch({ ...draft, original }, tagInput).eventConfig).toEqual(
        tagged.eventConfig
      )
      expect(automationPatch({ ...changed, original }, status).eventConfig).toEqual(scoped)
    }
    const toCreated = {
      ...draftFromRule({ ...status, eventConfig: scoped }),
      trigger: 'created' as const,
    }
    expect(automationPatch(toCreated, { ...created, eventConfig: target }).eventConfig).toEqual(
      tagged.eventConfig
    )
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
    const draft = draftFromRule({
      ...stored,
      triggerType: 'event',
      eventType,
      eventConfig: {
        subscriptionId: 'original',
        executionTarget: 'continue_binding',
        requireHeadMatch: true,
        excludedCheckApps: ['review-bot'],
      },
    })
    const next = { ...draft, ...externalHookSelection(hook, draft.eventType) }
    expect(next.eventType).toBe(eventType)
    expect(externalEventConfig(next)).toEqual({
      subscription_id: 'hook',
      execution_target: 'continue_binding',
      require_head_match: true,
      excluded_check_apps: ['review-bot'],
    })
    const translate = createCollaborationTranslator('en')
    const gitlab = { ...hook, id: 'gitlab', sourceType: 'gitlab' }
    const switched = { ...draft, ...externalHookSelection(gitlab, draft.eventType) }
    expect(switched.eventType).toBe('')
    expect(
      externalHookSelection(hook, switched.unavailableEvent ?? switched.eventType).eventType
    ).toBe(eventType)
    expect(externalEventError(switched, gitlab, translate)).toContain('Choose an event')
    expect(externalEventConfig(switched)).not.toHaveProperty('excluded_check_apps')
    expect(externalEventConfig(switched)).not.toHaveProperty('require_head_match')
    for (const eventType of [
      'change_request.checks_failed',
      'change_request.merge_conflict',
    ] as const) {
      const exact = { ...switched, eventType }
      expect(externalEventError(exact, gitlab, translate)).toContain('GitHub webhook')
      expect(externalEventError(exact, { ...hook, collectionMode: 'poll' }, translate)).toContain(
        'GitHub webhook'
      )
      expect(externalEventError(exact, hook, translate)).toBe('')
    }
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

it('offers direct and assigned routes under Agents even when their IDs collide', () => {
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
    { targetKind: 'agent', targetId: 'lead', name: 'Builder', hasCollaborators: true },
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
  expect(targets.agent.map(processingTargetKey)).toEqual([
    'agent:lead',
    'agent:route',
    'collaboration_group:route',
  ])
  const labels = (locale: 'en' | 'zh-CN') =>
    targets.agent.map(target =>
      processingTargetLabel(target, createCollaborationTranslator(locale))
    )
  expect(labels('zh-CN')).toEqual(['Builder · 单独执行', 'Reviewer', 'Builder · 按分工执行'])
  expect(labels('en')).toEqual([
    'Builder · Run alone',
    'Reviewer',
    'Builder · Run with collaborators',
  ])
})
