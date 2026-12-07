import { ensureLocalExecutorStarted, requestLocalExecutor } from '@/desktop/localExecutor'

export interface PluginConfigurationTarget {
  pluginKey: string
  marketplaceId?: string
}

export interface PluginConfigurationResult {
  status: 'opened' | 'configured' | 'cancelled' | 'expired'
}

export async function openPluginConfiguration(
  target: PluginConfigurationTarget
): Promise<PluginConfigurationResult> {
  await ensureLocalExecutorStarted()
  return requestLocalExecutor<PluginConfigurationResult>('executor.plugins.configuration.open', {
    pluginKey: target.pluginKey,
    ...(target.marketplaceId ? { marketplaceId: target.marketplaceId } : {}),
  })
}
