import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { AgentResourceSkill } from './agentResourceApi'
import { templatePlugins } from './agentTemplate'
import type { UnifiedAgentDefinition, UnifiedAgentPluginRef } from './types'

export interface AgentSkillCatalogApi {
  listBindingSkills?(namespace: string, signal?: AbortSignal): Promise<AgentResourceSkill[]>
  listSkills(): Promise<AgentResourceSkill[]>
}

export interface AgentPluginCatalogApi {
  listPlugins(deviceId: string, source?: 'local' | 'cloud'): Promise<UnifiedAgentPluginRef[]>
}

export function createAgentPluginCatalog(api?: AgentPluginCatalogApi, source?: 'local' | 'cloud') {
  if (!api) return null
  return createAsyncResource('agent-plugins', async () => {
    const plugins = await api.listPlugins('', source)
    return source ? templatePlugins(plugins, source === 'local') : plugins
  })
}

export function createAgentSkillCatalog(api: AgentSkillCatalogApi, bindingNamespace?: string) {
  return createAsyncResource('agent-skills', async signal => {
    const skills =
      bindingNamespace !== undefined && api.listBindingSkills
        ? await api.listBindingSkills(bindingNamespace, signal)
        : await api.listSkills()
    return skills.filter(skill => skill.visible !== false)
  })
}

type Catalog<T> = Pick<ReturnType<typeof createAsyncResource<T[]>>, 'reload' | 'getSnapshot'> | null

// Refresh the editor's own inventory so a rejected save already shows the new choices.
async function refresh<T>(resource: Catalog<T>) {
  if (!resource) return []
  await resource.reload()
  const snapshot = resource.getSnapshot()
  return snapshot.status === 'ready' ? (snapshot.data ?? []) : []
}

export async function validateTemplateBindings(
  spec: Pick<UnifiedAgentDefinition, 'skills' | 'plugins'>,
  skills: Catalog<AgentResourceSkill>,
  plugins: Catalog<UnifiedAgentPluginRef>
) {
  const [available, installed] = await Promise.all([
    spec.skills.length ? refresh(skills) : [],
    spec.plugins.length ? refresh(plugins) : [],
  ])
  const bySkillId = new Map(available.map(skill => [skill.id, skill]))
  const byPluginId = new Map(installed.map(plugin => [plugin.id, plugin]))
  return (
    spec.skills.every(skill => {
      const match = bySkillId.get(skill.skillId)
      return (
        match?.name === skill.name &&
        (match.namespace || 'default') === skill.namespace &&
        match.is_public === skill.isPublic
      )
    }) &&
    spec.plugins.every(plugin => {
      const match = byPluginId.get(plugin.id)
      return match?.pluginName === plugin.pluginName && match.marketplaceId === plugin.marketplaceId
    })
  )
}
