import {
  canCopyProjectAgent,
  normalizeProjectAgent,
  type AgentTemplate,
  type AgentTemplateSource,
  type SharedWorkspaceApi,
  type WorkspaceProjectAgent,
} from '@wegent/collaboration'
import { DEFAULT_WORK_ITEM_PROJECT_ID } from '@/api/deliveries'
import type { LocalProjectChatAgent } from '@/api/local/localDelivery'
import { editorAgent } from '@/features/collaboration/projectAgentEditorApi'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'

export type AgentCopySource = AgentTemplateSource & { userId: number }

export function agentCopyRoute({ id, projectId, local, userId }: AgentCopySource) {
  const query = new URLSearchParams({
    view: 'create',
    copyAgent: id,
    copyStore: local ? 'local' : 'cloud',
    copyOwner: String(userId),
  })
  if (projectId) query.set('copyProject', projectId)
  return '/stand-in?' + query
}

export function parseAgentCopy(route: string, userId: number): AgentCopySource | undefined {
  const q = new URLSearchParams(route.split('?')[1])
  const id = q.get('copyAgent')
  if (!id || q.get('view') !== 'create' || q.get('copyOwner') !== String(userId)) return
  return {
    id,
    projectId: q.get('copyProject') || undefined,
    local: q.get('copyStore') === 'local',
    userId,
  }
}
export function copyableProjectAgent(row: WorkspaceProjectAgent) {
  const agent = normalizeProjectAgent(row)
  return canCopyProjectAgent(agent) ? agent : undefined
}
type CopyServices = Pick<WorkbenchServices, 'agentResourceApi' | 'localProjectChatAgentApi'>

export function localAgentTemplate(agent: LocalProjectChatAgent): AgentTemplate {
  return {
    name: agent.displayName || agent.name,
    prompt: agent.systemPrompt,
    skills: agent.additionalSkills,
    plugins: agent.plugins,
  }
}

export async function readAgentCopy(
  source: AgentCopySource,
  api: SharedWorkspaceApi,
  services: CopyServices,
  listed?: WorkspaceProjectAgent
): Promise<AgentTemplate> {
  const { id, projectId, local, userId } = source
  let teamId: number | null | undefined
  let name: string
  if (projectId) {
    const row =
      listed ??
      (await api.agents.list(projectId, { forceRefresh: true })).find(
        item => String(item.id) === id
      )
    const agent = row && copyableProjectAgent(row)
    if (!agent || !row) throw Error('Agent definition unavailable')
    name = agent.displayName
    teamId = agent.wegentTeamId
    if (teamId == null) {
      const detail = editorAgent(row)
      return {
        name,
        prompt: detail.systemPrompt,
        skills: detail.additionalSkills,
        plugins: detail.plugins,
      }
    }
  } else if (local) {
    const agent = (
      await services.localProjectChatAgentApi?.list(DEFAULT_WORK_ITEM_PROJECT_ID, {
        forceRefresh: true,
      })
    )?.find(item => item.id === id)
    if (!agent || agent.status !== 'active') throw Error('Local agent unavailable')
    return localAgentTemplate(agent)
  } else {
    teamId = Number(id)
    if (!Number.isSafeInteger(teamId) || teamId <= 0) throw Error('Invalid Team')
    name = ''
  }
  if (!teamId || !services.agentResourceApi) throw Error('Missing Team')
  const detail = await services.agentResourceApi.getAgent(teamId)
  if (!projectId && detail.ownerUserId !== userId) {
    if (
      detail.namespace === 'default' ||
      !(await services.agentResourceApi.listOwnerGroups(detail.namespace)).some(
        group => group.name === detail.namespace
      )
    )
      throw Error('Agent access unavailable')
  }
  if ((detail.botCount ?? 1) > 1) throw Error('Multiple bots cannot be copied as one assistant')
  return {
    name: detail.displayName || name || detail.name,
    prompt: [detail.systemPrompt, detail.supplementalInstructions].filter(Boolean).join('\n\n'),
    skills: detail.skills,
    plugins: detail.plugins,
  }
}
