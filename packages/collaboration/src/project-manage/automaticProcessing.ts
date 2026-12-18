// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { ArrowRightLeft, CalendarClock, Sparkles, Tag, Webhook } from 'lucide-react'
import { runnerEnvironmentError } from '../execution-environment/runnerEnvironmentError'
import { issueAgentChoices } from '../platform/issueAgentChoices'
import type { CollaborationAgent, CollaborationGroup, CollaborationMember } from '../types'
import type { AutomationEventType } from '../automation/types'
import type { CollaborationTranslate } from '../i18n'
import type {
  WorkspaceAutomationInput,
  WorkspaceAutomationRule,
  WorkspaceIncomingHook,
} from '../ports/SharedWorkspaceApi'

export type TriggerKind = 'created' | 'tag_added' | 'status_changed' | 'external' | 'schedule'
export type TargetKind = 'human' | 'agent' | 'collaboration_group'

export function automaticProcessingSaveError(error: unknown, translate: CollaborationTranslate) {
  const message =
    runnerEnvironmentError(error, translate) ?? (error instanceof Error ? error.message : '')
  // These messages are emitted by the executor's Cron validation contract.
  const cronInvalid = /(?:^|:\s)(?:invalid cron expression\b|cron expression must contain\b)/i.test(
    message
  )
  return {
    cronInvalid,
    message: cronInvalid
      ? translate(
          'todo.invalid_cron_expression',
          'Cron 表达式无效。请检查字段、取值范围和格式后重试。'
        )
      : message || translate('todo.automatic_processing_save_failed', '保存自动处理失败'),
  }
}
export type ScheduleFrequency = 'daily' | 'weekdays' | 'weekly' | 'custom'

interface ScheduleValue {
  frequency: ScheduleFrequency
  time: string
  weekday: string
}

export const WEEKDAY_OPTIONS = [
  ['1', '周一', 'Monday'],
  ['2', '周二', 'Tuesday'],
  ['3', '周三', 'Wednesday'],
  ['4', '周四', 'Thursday'],
  ['5', '周五', 'Friday'],
  ['6', '周六', 'Saturday'],
  ['0', '周日', 'Sunday'],
] as const

export const TRIGGER_OPTIONS = [
  {
    kind: 'created',
    icon: Sparkles,
    title: ['事项创建后', 'Issue created'],
    description: ['新事项进入项目时', 'When a new issue enters the project'],
  },
  {
    kind: 'tag_added',
    icon: Tag,
    title: ['添加标签后', 'Tag added'],
    description: ['事项添加指定标签时', 'When a matching tag is added'],
  },
  {
    kind: 'status_changed',
    icon: ArrowRightLeft,
    title: ['进入指定状态后', 'Status reached'],
    description: ['事项进入指定状态时', 'When an issue enters the selected status'],
  },
  {
    kind: 'external',
    icon: Webhook,
    title: ['外部事件发生后', 'External event'],
    description: ['收到已接入系统的事件时', 'When a connected system fires'],
  },
  {
    kind: 'schedule',
    icon: CalendarClock,
    title: ['定时处理', 'Scheduled'],
    description: ['按指定时间周期触发', 'Run on a configured schedule'],
  },
] as const satisfies ReadonlyArray<{
  kind: TriggerKind
  icon: typeof Sparkles
  title: readonly [string, string]
  description: readonly [string, string]
}>

export interface AutomaticProcessingDraft {
  id: string | null
  version: number | null
  name: string
  prompt: string
  trigger: TriggerKind
  tag: string
  statuses: string[]
  statusTransition: 'any' | 'entered_processing'
  cronExpression: string
  timezone: string
  workdayOnly: boolean
  original?: WorkspaceAutomationRule
  hookId: string
  eventType: AutomationEventType | ''
  targetKind: TargetKind
  targetId: string
  enabled: boolean
  runnerSelection?: WorkspaceAutomationInput['runnerSelection']
}

export const EMPTY_DRAFT: AutomaticProcessingDraft = {
  id: null,
  version: null,
  name: '',
  prompt: '',
  trigger: 'created',
  tag: '',
  statuses: [],
  statusTransition: 'any',
  cronExpression: '0 9 * * 1-5',
  timezone: 'Asia/Shanghai',
  workdayOnly: false,
  hookId: '',
  eventType: '',
  targetKind: 'agent',
  targetId: '',
  enabled: true,
}

function text(rule: Record<string, unknown>, camel: string, snake: string) {
  const value = rule[camel] ?? rule[snake]
  return typeof value === 'string' ? value : ''
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function sourceType(hook: WorkspaceIncomingHook) {
  return text(hook as unknown as Record<string, unknown>, 'sourceType', 'source_type')
}

export function eventTypesForHook(hook: WorkspaceIncomingHook): AutomationEventType[] {
  const source = sourceType(hook)
  if (source === 'github') {
    const events: AutomationEventType[] = [
      'change_request.checks_failed',
      'change_request.merge_conflict',
      'change_request.review_submitted',
      'change_request.comment_created',
    ]
    if (hook.status === 'active' && text(hook, 'collectionMode', 'collection_mode') === 'webhook') {
      events.push('change_request.checks_completed')
    }
    return events
  }
  if (source === 'gitlab') {
    return [
      'change_request.checks_failed',
      'change_request.merge_conflict',
      'change_request.comment_created',
    ]
  }
  return ['document.changed']
}

export function eventLabel(value: string, locale: 'zh-CN' | 'en') {
  const labels: Record<string, [string, string]> = {
    'change_request.checks_failed': ['代码检查失败', 'Checks failed'],
    'change_request.checks_completed': [
      '当前提交的代码检查完成',
      'Checks completed for the current commit',
    ],
    'change_request.merge_conflict': ['发生合并冲突', 'Merge conflict'],
    'change_request.review_submitted': ['提交代码评审', 'Review submitted'],
    'change_request.comment_created': ['新增代码评论', 'Comment created'],
    'document.changed': ['外部文档变化', 'External document changed'],
  }
  const label = labels[value]
  return label ? label[locale === 'zh-CN' ? 0 : 1] : value
}

export function parseSchedule(cronExpression: string): ScheduleValue {
  const [minute, hour, dayOfMonth, month, dayOfWeek, ...rest] = cronExpression.trim().split(/\s+/)
  const minuteNumber = Number(minute)
  const hourNumber = Number(hour)
  const validTime =
    Number.isInteger(minuteNumber) &&
    minuteNumber >= 0 &&
    minuteNumber <= 59 &&
    Number.isInteger(hourNumber) &&
    hourNumber >= 0 &&
    hourNumber <= 23
  const time = validTime
    ? `${String(hourNumber).padStart(2, '0')}:${String(minuteNumber).padStart(2, '0')}`
    : '09:00'

  if (rest.length || !validTime || dayOfMonth !== '*' || month !== '*') {
    return { frequency: 'custom', time, weekday: '1' }
  }
  if (dayOfWeek === '*') {
    return { frequency: 'daily', time, weekday: '1' }
  }
  if (dayOfWeek === '1-5') {
    return { frequency: 'weekdays', time, weekday: '1' }
  }
  if (WEEKDAY_OPTIONS.some(([value]) => value === dayOfWeek)) {
    return { frequency: 'weekly', time, weekday: dayOfWeek }
  }
  return { frequency: 'custom', time, weekday: '1' }
}

export function buildScheduleCron({ frequency, time, weekday }: ScheduleValue): string {
  const [hour = '09', minute = '00'] = time.split(':')
  const dayOfWeek = frequency === 'daily' ? '*' : frequency === 'weekdays' ? '1-5' : weekday
  return `${Number(minute)} ${Number(hour)} * * ${dayOfWeek}`
}

export function scheduleLabel(
  cronExpression: string,
  locale: 'zh-CN' | 'en',
  workdayOnly = false
): string {
  const label = baseScheduleLabel(cronExpression, locale)
  return workdayOnly
    ? `${label} · ${locale === 'zh-CN' ? '仅中国大陆法定工作日' : 'Mainland China statutory workdays only'}`
    : label
}

function baseScheduleLabel(cronExpression: string, locale: 'zh-CN' | 'en'): string {
  const schedule = parseSchedule(cronExpression)
  if (schedule.frequency === 'custom') {
    return locale === 'zh-CN'
      ? `自定义时间 · ${cronExpression.trim()}`
      : `Custom schedule · ${cronExpression.trim()}`
  }
  const time = schedule.time
  if (schedule.frequency === 'daily') {
    return locale === 'zh-CN' ? `每天 ${time}` : `Every day at ${time}`
  }
  if (schedule.frequency === 'weekdays') {
    return locale === 'zh-CN' ? `周一至周五 ${time}` : `Monday–Friday at ${time}`
  }
  const weekday =
    WEEKDAY_OPTIONS.find(([value]) => value === schedule.weekday) ?? WEEKDAY_OPTIONS[0]
  return locale === 'zh-CN' ? `每${weekday[1]} ${time}` : `Every ${weekday[2]} at ${time}`
}

export function draftFromRule(rule: WorkspaceAutomationRule): AutomaticProcessingDraft {
  const eventConfig = record(rule.eventConfig)
  const tags = Array.isArray(eventConfig.tags) ? eventConfig.tags : []
  const statuses = Array.isArray(eventConfig.statuses) ? eventConfig.statuses : []
  const trigger: TriggerKind =
    rule.triggerType === 'schedule'
      ? 'schedule'
      : rule.eventType === 'task.tag_added'
        ? 'tag_added'
        : rule.eventType === 'task.status_changed'
          ? 'status_changed'
          : rule.eventType === 'task.created'
            ? 'created'
            : 'external'
  // Both schedulers interpret older status rules without a list as entry
  // into the processing phase, even before the first edit or toggle.
  const processingBoundary =
    eventConfig.transition === 'entered_processing' ||
    (trigger === 'status_changed' &&
      eventConfig.transition === undefined &&
      eventConfig.statuses === undefined)
  return {
    id: rule.id,
    version: rule.version,
    name: rule.name,
    prompt: rule.prompt ?? '',
    trigger,
    tag: typeof tags[0] === 'string' ? tags[0] : '',
    statuses: statuses.filter((status): status is string => typeof status === 'string'),
    statusTransition: processingBoundary ? 'entered_processing' : 'any',
    cronExpression: rule.cronExpression ?? '',
    timezone: rule.timezone,
    workdayOnly: rule.workdayOnly ?? false,
    original: rule,
    hookId: String(eventConfig.subscriptionId ?? eventConfig.subscription_id ?? ''),
    eventType: trigger === 'external' ? (rule.eventType ?? '') : '',
    targetKind: rule.targetKind,
    targetId: rule.targetId,
    enabled: rule.enabled,
    runnerSelection: rule.runnerSelection,
  }
}

function changeRequestFilters(draft: AutomaticProcessingDraft, config: Record<string, unknown>) {
  if (
    !draft.original?.eventType?.startsWith('change_request.') ||
    !draft.eventType.startsWith('change_request.')
  ) {
    return {}
  }
  // The scheduler treats an omitted filter as unrestricted.
  const filters: Record<string, unknown> = {}
  for (const key of ['sources', 'repositories', 'priorities', 'tags']) {
    if (config[key] !== undefined) filters[key] = config[key]
  }
  const branches = config.target_branches ?? config.targetBranches
  if (branches !== undefined) filters.target_branches = branches
  return filters
}

export function externalEventConfig(draft: AutomaticProcessingDraft) {
  const original = record(draft.original?.eventConfig)
  const previousTarget = original.execution_target ?? original.executionTarget
  const completed = draft.eventType === 'change_request.checks_completed'
  const resume =
    completed ||
    (previousTarget === 'continue_binding' && draft.eventType.startsWith('change_request.'))
  const requireHead =
    completed ||
    (resume &&
      (draft.eventType === 'change_request.checks_failed' ||
        draft.eventType === 'change_request.merge_conflict') &&
      (original.require_head_match ?? original.requireHeadMatch) === true)
  return {
    ...changeRequestFilters(draft, original),
    execution_target: resume ? 'continue_binding' : 'create_issue',
    subscription_id: draft.hookId,
    ...(requireHead ? { require_head_match: true } : {}),
  }
}

// The editor only owns the fields it presents. Leave opaque trigger settings and
// persisted runner bindings with the native store when their inputs did not change.
export function automationPatch(
  draft: AutomaticProcessingDraft,
  input: WorkspaceAutomationInput
): Partial<WorkspaceAutomationInput> {
  const patch: Partial<WorkspaceAutomationInput> = { ...input }
  if (!draft.original) return patch
  const previous = draftFromRule(draft.original)
  if (draft.targetKind === previous.targetKind && draft.targetId === previous.targetId) {
    delete patch.targetKind
    delete patch.targetId
    delete patch.executionDeviceId
  }
  if (previous.trigger !== draft.trigger) return patch
  switch (draft.trigger) {
    case 'tag_added':
      if (draft.tag !== previous.tag) return patch
      break
    case 'status_changed': {
      // Status toggles must carry the entire selection. Keep filters that the
      // editor does not display, but never restore a cleared status list.
      const config = { ...draft.original.eventConfig, ...input.eventConfig }
      if (!draft.statuses.length) delete config.statuses
      delete config.execution_target
      patch.eventConfig = config
      return patch
    }
    case 'external':
      if (draft.hookId !== previous.hookId || draft.eventType !== previous.eventType) {
        patch.eventConfig = externalEventConfig(draft)
        return patch
      }
      break
  }
  delete patch.eventConfig
  return patch
}

export type ProcessingTarget = {
  targetId: string
  targetKind: TargetKind
  name: string
  description?: string
  humanLeader?: boolean
}

export function processingTargetKey(target: Pick<ProcessingTarget, 'targetKind' | 'targetId'>) {
  return target.targetKind + ':' + target.targetId
}

export function processingTargets(
  agents: CollaborationAgent[],
  members: CollaborationMember[],
  groups: CollaborationGroup[]
) {
  const { standalone, leaders } = issueAgentChoices(agents, groups, members)
  const human: ProcessingTarget[] = members.map(member => ({
    targetId: String(member.user_id),
    targetKind: 'human',
    name: member.user_name,
  }))
  const byKey = new Map<string, ProcessingTarget>()
  // Existing direct rules must retain their destination even after an agent adds assistants.
  const direct = (item: CollaborationAgent): ProcessingTarget => ({
    targetId: item.id,
    targetKind: 'agent',
    name: item.name,
  })
  for (const item of agents) {
    const target = direct(item)
    byKey.set(processingTargetKey(target), target)
  }
  for (const target of human) byKey.set(processingTargetKey(target), target)
  const agent = standalone.map(direct)
  for (const { group, name } of leaders) {
    const { leader } = group
    const target: ProcessingTarget = {
      targetId: group.id,
      targetKind: 'collaboration_group',
      name,
      description: group.members
        .filter(member => member.kind !== leader.kind || member.id !== leader.id)
        .map(member => member.name || member.responsibility)
        .filter(Boolean)
        .join(' · '),
    }
    byKey.set(processingTargetKey(target), target)
    if (leader.kind === 'agent') agent.push(target)
    else {
      target.humanLeader = true
      human.push(target)
    }
  }
  return { human, agent, byKey }
}
