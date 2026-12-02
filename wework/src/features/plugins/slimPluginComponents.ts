import type { InstalledPluginComponents } from '@/types/api'

export function emptyPluginComponents(): InstalledPluginComponents {
  return {
    skills: [],
    commands: [],
    agents: [],
    hooks: [],
    mcps: [],
    lsps: [],
    monitors: [],
    bins: [],
    connectors: [],
  }
}

/**
 * Keep skill / app / connector names for plugin detail paint after restart.
 * Drop filesystem paths and other heavy payloads so localStorage stays small.
 */
export function slimPluginComponentsForCache(
  components?: InstalledPluginComponents | null
): InstalledPluginComponents {
  const source = components ?? emptyPluginComponents()
  return {
    ...emptyPluginComponents(),
    skills: (source.skills ?? []).map(skill => ({
      name: skill.name,
      description: skill.description || '',
      path: skill.name,
    })),
    apps: (source.apps ?? []).map(app => ({
      name: app.name,
      path: app.path,
      description: app.description ?? null,
    })),
    connectors: (source.connectors ?? []).map(connector => ({
      slug: connector.slug,
      displayName: connector.displayName ?? null,
      authorizationGroup: connector.authorizationGroup ?? null,
      authPolicy: connector.authPolicy,
      localAuth: connector.localAuth ?? null,
      ...(connector.accountAuth ? { accountAuth: connector.accountAuth } : {}),
      description: connector.description ?? null,
    })),
    ...(source.configuration
      ? {
          configuration: {
            title: source.configuration.title ?? null,
            description: source.configuration.description ?? null,
            ...(source.configuration.errorCode === 'plugin_configuration_invalid' ||
            source.configuration.errorCode === 'plugin_configuration_read_failed'
              ? { errorCode: source.configuration.errorCode }
              : {}),
          },
        }
      : {}),
  }
}
