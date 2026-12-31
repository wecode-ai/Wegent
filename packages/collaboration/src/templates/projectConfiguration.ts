// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationGroup, CollaborationProject } from '../types'
import { isLocalExternalBoard } from '../project-manage/provider'
import type { CollaborationLocale } from '../i18n'
import type { TemplateRoutingResolver, CollaborationTemplate } from './types'
import type { ProjectCreateCollaborationGroupDraft } from '../project-create/types'
import { normalizeCollaborationGroupDraftForPersistence } from '../project-create/collaborationGroupDraft'
import { materializeTemplateAgents } from './agents'
import { portableAssignmentFilters, validateTemplateAssignment } from './document'
import { applyTemplateGroups, PartialTemplateApplyError, TemplateConfigurationError } from './apply'

export async function prepareTemplateProject(
  api: SharedWorkspaceApi,
  projectId: string,
  document: CollaborationTemplate,
  locale: CollaborationLocale,
  project?: CollaborationProject
) {
  const { project: configuration, groups } = document.spec.resources.collaboration
  if (configuration.taskAssignment === undefined) return
  const assignment = validateTemplateAssignment(configuration.taskAssignment, groups)
  if (!api.automations)
    throw new TemplateConfigurationError(
      locale === 'zh-CN'
        ? '当前项目不支持自动分配事项。'
        : 'Issue routing is unavailable for this project.'
    )
  if (!assignment.enabled || (project && isLocalExternalBoard(project))) return
  const existing = await api.automations.list(projectId)
  if (!existing.some(rule => rule.enabled && rule.eventType === 'task.created')) return
  if (!project && isLocalExternalBoard(await api.projects.get(projectId))) return
  throw new TemplateConfigurationError(
    locale === 'zh-CN'
      ? '项目已有新事项自动处理规则，请先在项目设置中停用，再导入此模板。'
      : 'Disable the existing issue-created rule in project settings before importing this template.'
  )
}

async function projectAgentResolver(api: SharedWorkspaceApi, projectId: string) {
  const agents = await api.agents.list(projectId)
  const byId = new Map(agents.map(agent => [String(agent.id), agent]))
  const byTeam = new Map(
    agents.filter(agent => agent.team_id != null).map(agent => [String(agent.team_id), agent])
  )
  return (id: string) => byId.get(id) ?? byTeam.get(id)
}

/** Resolve portable group references only after the new groups have been persisted. */
export async function configureTemplateProject(
  api: SharedWorkspaceApi,
  projectId: string,
  document: CollaborationTemplate,
  groups: CollaborationGroup[],
  locale: CollaborationLocale,
  createdBindings?: ReadonlyMap<string, string>,
  project?: CollaborationProject
) {
  const configuration = document.spec.resources.collaboration
  const { taskAssignment, board } = configuration.project
  const targetIndex = configuration.groups.findIndex(
    group => group.key === taskAssignment?.groupKey
  )
  const target = groups[targetIndex]
  const leader =
    target?.leader.kind === 'agent'
      ? target.leader
      : groups.find(group => group.leader.kind === 'agent')?.leader
  const checkRouting = taskAssignment?.enabled && !(project && isLocalExternalBoard(project))
  const resolve = checkRouting ? await projectAgentResolver(api, projectId) : undefined
  let routingEnabled: boolean | undefined
  if (taskAssignment) {
    const group = target
    if (!group || !api.automations) throw new Error('template_group_unavailable')
    const agentIds = new Set(
      [group.leader, ...group.members, ...group.stages.map(stage => stage.assignee)]
        .filter(member => member?.kind === 'agent')
        .map(member => member!.id)
    )
    const routingReady =
      Boolean(checkRouting) &&
      [...agentIds].every(id => {
        const agent = resolve?.(id)
        if (agent?.runtime === 'wegent') return true
        return (
          agent?.executionPolicy &&
          agent.executionPolicy.mode !== 'user_select' &&
          agent.modelPolicy?.mode === 'fixed'
        )
      })
    const name =
      (group.leader.kind === 'agent' && resolve?.(group.leader.id)?.name) ||
      group.leader.name ||
      group.name
    const destination = project ?? (routingReady ? await api.projects.get(projectId) : undefined)
    const enabled = routingReady && !!destination && !isLocalExternalBoard(destination)
    const rule = await api.automations.create(projectId, {
      name: locale === 'zh-CN' ? `新事项 → ${name}` : `New issues → ${name}`,
      prompt:
        group.instructions ||
        (locale === 'zh-CN'
          ? '由负责人协调分工、推进任务并核验交付。'
          : 'Coordinate the group, assign work and verify delivery.'),
      triggerType: 'event',
      eventType: 'task.created',
      eventConfig: {
        executionTarget: 'existing_issue',
        ...portableAssignmentFilters(taskAssignment),
      },
      cronExpression: null,
      timezone: 'Asia/Shanghai',
      executionDeviceId: null,
      targetKind: 'collaboration_group',
      targetId: group.id,
      enabled,
      // The local runner already checks live availability before saving the rule.
      ...(enabled && destination?.project_store === 'local'
        ? { onUnavailableModel: 'save_disabled' }
        : {}),
    })
    // A live runner check can save a requested automatic rule as disabled.
    if (taskAssignment.enabled) routingEnabled = rule?.enabled
  }
  if (!board && !leader) return routingEnabled
  let latest = await api.projects.get(projectId)
  if (leader && !latest.leader_agent_id) {
    const leaderAgentId =
      createdBindings?.get(leader.id) ??
      (resolve ?? (await projectAgentResolver(api, projectId)))(leader.id)?.id
    if (!leaderAgentId) throw new Error('template_agent_unavailable')
    latest = await api.projects.update(projectId, {
      version: latest.version,
      leaderAgentId,
    })
  }
  if (!board) return routingEnabled
  const id = crypto.randomUUID()
  await api.projects.update(projectId, {
    version: latest.version,
    tags: [...new Set([...latest.tags, ...board.tags])],
    ...(latest.board_config ? { boardConfig: { ...latest.board_config, group_by: 'status' } } : {}),
    ...(latest.card_display ? { cardDisplay: { ...latest.card_display, show_tags: true } } : {}),
    boardViews: {
      schema_version: 1,
      default_view_id: id,
      views: [
        ...(latest.board_views?.views ?? []),
        {
          id,
          name: board.name,
          columns: [
            {
              id: crypto.randomUUID(),
              type: 'unmatched',
              value: locale === 'zh-CN' ? '待分派' : 'Backlog',
            },
            ...board.tags.map(tag => ({
              id: crypto.randomUUID(),
              type: 'tag' as const,
              value: tag,
            })),
          ],
          filter: { tags: [], match: 'all' },
        },
      ],
    },
  })
  return routingEnabled
}

export function templateSource({ spec }: CollaborationTemplate) {
  return { name: spec.displayName, version: spec.version }
}

export async function applyProjectTemplate(
  api: SharedWorkspaceApi,
  projectId: string,
  document: CollaborationTemplate,
  drafts: ProjectCreateCollaborationGroupDraft[],
  locale: CollaborationLocale,
  partialMessage: string,
  resolveRouting?: TemplateRoutingResolver,
  project?: CollaborationProject
) {
  if (!api.projects.createCollaborationGroup) throw new Error('template_group_unavailable')
  await prepareTemplateProject(api, projectId, document, locale, project)
  const resolved = await materializeTemplateAgents(
    api,
    projectId,
    document,
    drafts,
    partialMessage,
    undefined,
    resolveRouting
  )
  let groups: CollaborationGroup[]
  try {
    groups = await applyTemplateGroups(
      resolved.drafts,
      raw =>
        api.projects.createCollaborationGroup!(projectId, {
          ...normalizeCollaborationGroupDraftForPersistence(raw),
          templateSource: templateSource(document),
          coordinationMode: 'manager',
        }),
      partialMessage
    )
  } catch (cause) {
    if (resolved.agentIds.size) throw new PartialTemplateApplyError(partialMessage, { cause })
    throw cause
  }
  let routingEnabled: boolean | undefined
  try {
    routingEnabled = await configureTemplateProject(
      api,
      projectId,
      document,
      groups,
      locale,
      resolved.createdBindings,
      project
    )
  } catch (error) {
    throw new PartialTemplateApplyError(
      locale === 'zh-CN'
        ? '智能体分工已添加，但默认分配或阶段看板未全部配置成功。请在项目设置中检查，避免重复导入。'
        : 'Workflows were added, but task routing or the stage board could not be fully configured. Check project settings before importing again.',
      { cause: error }
    )
  }
  return { groups, routingEnabled, roles: resolved.agentIds.size }
}
