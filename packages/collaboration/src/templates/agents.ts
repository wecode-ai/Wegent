// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { ProjectCreateCollaborationGroupDraft } from '../project-create/types'
import type { CollaborationAgent } from '../types'
import type {
  TemplateAgentRouting,
  TemplateRoutingResolver,
  TemplateAgent,
  CollaborationTemplate,
  TemplateRoleAssignments,
} from './types'
import { agentDefinitionRouting, type RunnerModelIdentity } from '../agent-form/runnerRouting'
import { PartialTemplateApplyError } from './apply'

const prefix = 'template-agent:'
export const templateAgentId = (key: string) => `${prefix}${key}`

function referencedTemplateAgents(
  document: CollaborationTemplate,
  drafts: ProjectCreateCollaborationGroupDraft[]
): TemplateAgent[] {
  const referenced = templateAgentReferences(drafts)
  return (document.spec.resources.collaboration.agents ?? []).filter(agent =>
    referenced.has(templateAgentId(agent.key))
  )
}

function templateModelKey(runtime: TemplateAgent['runtime'], agentKey?: string): string {
  return runtime === 'acp' && agentKey ? templateAgentId(agentKey) : runtime
}

export function templateModelTargets(
  document: CollaborationTemplate,
  drafts: ProjectCreateCollaborationGroupDraft[]
) {
  const targets = new Map<string, TemplateAgent>()
  for (const agent of referencedTemplateAgents(document, drafts)) {
    targets.set(templateModelKey(agent.runtime, agent.key), agent)
  }
  return targets
}

export async function validateTemplateAgentRouting(
  document: CollaborationTemplate,
  drafts: ProjectCreateCollaborationGroupDraft[],
  resolveRouting: TemplateRoutingResolver
) {
  return new Map(
    await Promise.all(
      Array.from(
        templateModelTargets(document, drafts),
        async ([key, agent]) =>
          [
            key,
            agent.runtime === 'acp'
              ? await resolveRouting(agent.runtime, agent.key)
              : await resolveRouting(agent.runtime),
          ] as const
      )
    )
  )
}

export function templateAgentBindings(document: CollaborationTemplate): TemplateRoleAssignments {
  const agents = new Map(
    (document.spec.resources.collaboration.agents ?? []).map(agent => [agent.key, agent])
  )
  return Object.fromEntries(
    document.spec.resources.collaboration.groups.map(group => [
      group.key,
      Object.fromEntries(
        group.roles.flatMap(role => {
          const agent = role.agentKey ? agents.get(role.agentKey) : undefined
          return agent
            ? [
                [
                  role.key,
                  {
                    kind: 'agent' as const,
                    id: templateAgentId(agent.key),
                    name: agent.name,
                    responsibility: '',
                  },
                ],
              ]
            : []
        })
      ),
    ])
  )
}

/** Create only referenced definitions; live identities are always owned by the destination. */
export async function materializeTemplateAgents(
  api: Pick<SharedWorkspaceApi, 'agents'>,
  projectId: string,
  document: CollaborationTemplate,
  drafts: ProjectCreateCollaborationGroupDraft[],
  partialMessage: string,
  createAgent?: (
    agent: TemplateAgent,
    routing: TemplateAgentRouting
  ) => Promise<CollaborationAgent>,
  resolveRouting: TemplateRoutingResolver = templateRoutingResolver()
): Promise<{
  drafts: ProjectCreateCollaborationGroupDraft[]
  agentIds: Set<string>
  createdBindings: Map<string, string>
}> {
  const definitions = referencedTemplateAgents(document, drafts)
  const routings = await validateTemplateAgentRouting(document, drafts, resolveRouting)
  const bindings = new Map<string, string>()
  // A group can reference a Team ID while the project leader requires a binding ID.
  const createdBindings = new Map<string, string>()
  try {
    for (const agent of definitions) {
      const id = templateAgentId(agent.key)
      const { key: _, ...configuration } = agent
      const routing = routings.get(templateModelKey(agent.runtime, agent.key))!
      const created = createAgent
        ? await createAgent(agent, routing)
        : await api.agents.create(projectId, {
            ...configuration,
            ...routing,
            capabilityMode: 'follow_device',
            executionEnvironment: 'local',
            executionMode: agent.executionMode ?? 'auto',
            workspacePolicy: agent.workspacePolicy ?? 'project',
          })
      const resourceId = String(created.team_id ?? created.id)
      bindings.set(id, resourceId)
      createdBindings.set(resourceId, created.id)
    }
  } catch (cause) {
    if (bindings.size) throw new PartialTemplateApplyError(partialMessage, { cause })
    throw cause
  }
  const bind = (member: ProjectCreateCollaborationGroupDraft['leader']) => {
    if (member.kind !== 'agent' || !member.id.startsWith(prefix)) return member
    const id = bindings.get(member.id)
    if (!id) throw new Error('template_agent_unavailable')
    return { ...member, id }
  }
  return {
    agentIds: new Set(createdBindings.keys()),
    createdBindings,
    drafts: drafts.map(group => ({
      ...group,
      leader: bind(group.leader),
      members: group.members.map(bind),
      stages: group.stages.map(stage => ({
        ...stage,
        assignee: stage.assignee ? bind(stage.assignee) : null,
      })),
    })),
  }
}

/** Resolve full resource definitions only when the user saves or exports a template. */
export async function readTemplateAgents(
  agents: Array<CollaborationAgent & { wegentTeamId?: unknown }>,
  groups: import('../types').CollaborationGroup[],
  readResource?: import('../project-agent-config/types').ProjectAgentConfigurationHost['readTemplateAgent']
) {
  const used = new Set(
    groups
      .flatMap(group => [group.leader, ...group.members])
      .filter(member => member.kind === 'agent')
      .map(member => member.id)
  )
  const available = new Set(agents.map(agent => String(agent.team_id ?? agent.id)))
  if ([...used].some(id => !available.has(id)))
    throw new Error('template_agent_definition_unavailable')
  return Promise.all(
    agents
      .filter(agent => used.has(String(agent.team_id ?? agent.id)))
      .map(async agent => {
        if (agent.runtime === 'codex' || agent.runtime === 'claude_code' || agent.runtime === 'acp')
          return { ...agent }
        const teamId =
          agent.team_id ??
          (agent.runtime === 'wegent' ? Number(agent.wegentTeamId) : Number(agent.id))
        if (!readResource || !Number.isSafeInteger(teamId) || teamId <= 0)
          throw new Error('template_agent_definition_unavailable')
        return { ...agent, ...(await readResource(teamId)) }
      })
  )
}

export function templateAgentReferences(
  drafts: ProjectCreateCollaborationGroupDraft[]
): Set<string> {
  return new Set(
    drafts
      .flatMap(group => [
        group.leader,
        ...group.members,
        ...group.stages.flatMap(stage => (stage.assignee ? [stage.assignee] : [])),
      ])
      .filter(member => member.kind === 'agent')
      .map(member => member.id)
  )
}

export function templateRoutingResolver(
  environmentId?: string,
  models: Partial<Record<string, RunnerModelIdentity>> = {}
): TemplateRoutingResolver {
  return async (runtime, agentKey) => {
    const model = models[templateModelKey(runtime, agentKey)]
    if (model && model.runtime !== runtime) throw new Error('template_model_unavailable')
    if (runtime === 'acp') {
      if (!environmentId) throw new Error('template_environment_unavailable')
      if (!agentKey || !model) throw new Error('template_model_selection_required')
      if (model.source === 'cloud') throw new Error('template_model_unavailable')
    }
    return agentDefinitionRouting(environmentId, model)
  }
}
