import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { ProjectAgentConfigurationHost } from '../project-agent-config/types'
import type { CollaborationExecutionEnvironment, CollaborationProject } from '../types'

/** Project routing and its catalog share one owner; rendering never writes a parent's selection. */
export function createTemplateProjectEnvironmentResource(
  host: ProjectAgentConfigurationHost,
  project: CollaborationProject
) {
  return createTemplateEnvironmentResource(
    `${project.project_store}:${project.id}`,
    () =>
      host.listTemplateAgentEnvironments!(
        project.id,
        project.project_store === 'local' ? 'local' : 'cloud'
      ),
    () => host.templateAgentEnvironmentSettingsHref?.(project)
  )
}

export function createTemplateWorkspaceEnvironmentResource(
  list: () => Promise<CollaborationExecutionEnvironment[]>
) {
  return createTemplateEnvironmentResource('workspace', async () =>
    (await list()).map(environment => ({
      ...environment,
      id: String(environment.device_id ?? environment.id),
    }))
  )
}

function createTemplateEnvironmentResource(
  key: string,
  list: () => Promise<CollaborationExecutionEnvironment[]>,
  settingsHref: () => string | undefined = () => undefined
) {
  let devices = new Map<string, CollaborationExecutionEnvironment>()
  let selected: string | undefined
  const listeners = new Set<() => void>()
  const publish = (id: string | undefined) => {
    if (selected === id) return
    selected = id
    listeners.forEach(listener => listener())
  }
  const catalog = createAsyncResource(
    key,
    async () => (await list()).filter(item => item.can_use !== false && item.status === 'online'),
    {
      refreshOnSubscribe: true,
      success(items) {
        devices = new Map(items.map(item => [item.id, item]))
        if (!selected || !devices.has(selected))
          publish(items.length === 1 ? items[0].id : undefined)
      },
    }
  )
  return {
    catalog,
    getSelection: () => selected,
    subscribeSelection(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    select(id: string | undefined) {
      const items = catalog.getSnapshot().data ?? []
      publish(id && devices.has(id) ? id : items.length === 1 ? items[0].id : undefined)
    },
    getSelectedEnvironment: () => (selected ? devices.get(selected) : undefined),
    settingsHref,
  }
}

export type TemplateProjectEnvironmentResource = ReturnType<
  typeof createTemplateProjectEnvironmentResource
>
