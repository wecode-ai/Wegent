'use client'

import { getClientRequestCache } from '@wegent/chat-core/request-cache'
import type { InstalledPlugin } from '@wegent/chat-core/installed-plugin-types'
import {
  AgentResourceCreator,
  buildInstalledPluginProjectCatalog,
  createAgentResourceWriter,
  type ProjectAgentConfigurationHost,
} from '@wegent/collaboration'
import { apiClient } from '@/apis/client'
import { useTranslation } from '@/hooks/useTranslation'
import { fetchUnifiedSkillsList } from '@/apis/skills'

const api = {
  ...createAgentResourceWriter(apiClient),
  listSkills: () =>
    getClientRequestCache(apiClient).get('/v1/kinds/skills/unified?scope=all', () =>
      fetchUnifiedSkillsList({ scope: 'all' })
    ),
}
const pluginApi = {
  async listPlugins() {
    const path = '/plugins/installed'
    const { items } = await getClientRequestCache(apiClient).get(path, () =>
      apiClient.get<{ items: InstalledPlugin[] }>(path)
    )
    return buildInstalledPluginProjectCatalog(items).map(plugin => ({
      ...plugin,
      catalogSource: 'cloud' as const,
    }))
  },
}

export function WebAgentResourceForm(
  props: Parameters<NonNullable<ProjectAgentConfigurationHost['renderAgentCreator']>>[0]
) {
  const { t, getCurrentLanguage } = useTranslation('common')
  return (
    <AgentResourceCreator
      {...props}
      api={api}
      pluginApi={pluginApi}
      prefix="web-agent"
      language={getCurrentLanguage()}
      formatError={(cause, fallback) => (cause instanceof Error ? cause.message : fallback)}
      translate={(key, fallback, options) =>
        String(t(key, { ...options, defaultValue: fallback ?? key }))
      }
    />
  )
}
