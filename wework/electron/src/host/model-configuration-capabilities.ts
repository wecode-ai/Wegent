import { MODEL_API_FORMATS } from './model-configuration-contract.js'
import {
  modelInterfaceInput,
  modelInterfaceRuntimeConfig,
  resolveModelInterface,
  type ResolvedModelInterfaceInput,
} from './model-interface-runtime.js'
import { app, dialog, shell, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import type { HostCapabilityRouter } from './capability-router.js'
import type { DesktopHostEventBroker } from './desktop-host-events.js'
import type { SecureValueStore } from './secure-value-store.js'
import { ModelConfigurationStore } from './model-configuration-store.js'
import { protectedCredentialDirectory } from './credential-storage-paths.js'
import { testModelConnection } from '../vendor/chat-core/model-connection-probe.js'
import { findLocalModelProviderProfile } from '../shared/model-provider-profiles.js'

/** Register native provider operations and publish revisions only after successful mutations. */
export function registerModelConfigurationCapabilities(
  router: HostCapabilityRouter,
  window: () => BrowserWindow | null,
  secrets: SecureValueStore,
  events: DesktopHostEventBroker,
  configuration?: ModelConfigurationStore,
  syncRuntime?: () => Promise<void>,
  requestRuntime?: (input: Record<string, unknown>) => Promise<unknown>
): void {
  let instance: ModelConfigurationStore | null = configuration ?? null
  /** Lazily share one serialized model configuration service across host capability requests. */
  const store = () =>
    (instance ??= new ModelConfigurationStore(
      join(protectedCredentialDirectory(app.getPath('userData')), 'model-connections'),
      secrets,
      join(app.getPath('userData'), 'model-connections')
    ))
  router.register('modelConfiguration.requestRuntime', params => {
    if (!requestRuntime) throw new Error('Native model execution is unavailable')
    return requestRuntime(params)
  })
  router.register('modelConfiguration.read', async () => {
    const result = await store().read()
    await syncRuntime?.()
    return result
  })
  router.register('modelConfiguration.runtime', async () => {
    const result = await store().runtime()
    return {
      revision: result.revision,
      models: result.models.map(({ provider, model }) => {
        const interfaceProtocols = MODEL_API_FORMATS.filter(protocol => {
          const endpoint = model.interfaces?.[protocol]
          if (!endpoint && protocol !== (model.api_format ?? provider.api_format)) return false
          const connection = result.connections.get(endpoint?.provider_id ?? provider.id)
          return connection && connection.enabled !== false
        })
        const { api_key, ...metadata } = provider
        delete metadata.api_key_ref
        return {
          provider: {
            ...metadata,
            api_key_configured: Boolean(api_key),
            credential_revision: result.revision,
          },
          model,
          interfaceProtocols,
        }
      }),
    }
  })
  router.register('modelConfiguration.test', async params => {
    const result = await store().runtime(params.provider)
    return Promise.all(
      result.models.flatMap(entry => {
        const primary = modelInterfaceInput(entry)
        const check = async (
          config: ResolvedModelInterfaceInput,
          label: string,
          usePreset: boolean
        ) => {
          const url = String(modelInterfaceRuntimeConfig(config).responses_url)
          const profile = findLocalModelProviderProfile(entry.model.provider_profile_id)
          const probe =
            usePreset &&
            profile.connectionTest &&
            config.apiFormat === profile.apiFormat &&
            url === profile.baseUrl + profile.requestPath
              ? profile.connectionTest
              : undefined
          try {
            await testModelConnection(
              {
                requestUrl: probe ? probe.baseUrl + probe.requestPath : url,
                apiFormat: probe?.apiFormat ?? config.apiFormat,
                modelId: config.modelId,
                toolProfile: probe ? 'function' : config.toolProfile,
                apiKey: config.apiKey,
              },
              {
                verifyExactProbePayload: false,
                fetcher: (input, init) => fetch(input, { ...init, redirect: 'error' }),
              }
            )
            return { model: label }
          } catch {
            // Remote error bodies may echo credentials.
            return { model: label, error: 'connection_test_failed' }
          }
        }
        const alternates = MODEL_API_FORMATS.filter(protocol => entry.model.interfaces?.[protocol])
        const label = primary.displayName
        return [
          check(primary, alternates.length ? label + ' (' + primary.apiFormat + ')' : label, true),
          ...alternates.map(async protocol => {
            const alternateLabel = label + ' (' + protocol + ')'
            try {
              const alternate = resolveModelInterface(entry, protocol, result.connections)
              if (alternate) return await check(alternate, alternateLabel, false)
            } catch {
              // Missing or disabled saved connections are scoped to this interface.
            }
            return { model: alternateLabel, error: 'connection_test_failed' }
          }),
        ]
      })
    )
  })
  router.register('modelConfiguration.save', async params => {
    if (typeof params.revision !== 'string') throw new Error('Configuration revision is required')
    const result = await store().save(params.revision, params.providers)
    await syncRuntime?.()
    events.publish('model-configuration.changed', { revision: result.revision })
    return result
  })
  router.register('modelConfiguration.choose', async () => {
    const options = {
      properties: ['openFile'] as ['openFile'],
      filters: [{ name: 'YAML', extensions: ['yml', 'yaml'] }],
    }
    const parent = window()
    const selected = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options)
    if (selected.canceled || !selected.filePaths[0]) return null
    const result = await store().bind(selected.filePaths[0])
    await syncRuntime?.()
    events.publish('model-configuration.changed', { revision: result.revision })
    return result
  })
  router.register('modelConfiguration.open', async () => {
    const error = await shell.openPath(await store().ensureFile())
    if (error) throw new Error('The model file could not be opened in an editor')
    return null
  })
  router.register('modelConfiguration.discover', async params => {
    if (typeof params.providerId !== 'string') throw new Error('Provider ID is required')
    return store().discover(params.providerId, params.provider)
  })
}
