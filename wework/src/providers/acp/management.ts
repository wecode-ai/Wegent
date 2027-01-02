import { providerExecutionToolId } from '@wegent/chat-core/runtime-model-selection'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import type {
  ManagedProviderCapabilities,
  ManagedProviderInstance,
  ManagedProviderKind,
  ManagedProviderSaveInput,
  ProviderAccountSession,
  RuntimeProviderAccountAuthService,
  RuntimeProviderInstanceManagementService,
} from '../contracts'
import { findAcpSubAdapter, listAcpSubAdapters } from './adapters/registry'
import { installedAcpPresets } from './adapters/descriptors'

const DEFAULT_STATUS_KEY = 'workbench.conversation_provider_ready'

export const acpInstanceManagementService: RuntimeProviderInstanceManagementService = {
  customKind: 'acp',
  installedPresets: installedAcpPresets.map(({ id, instanceId, label }) => ({
    kind: id,
    label,
    toolId: providerExecutionToolId(instanceId),
  })),

  listInstances(connectKind) {
    return requestLocalExecutor<{
      device_id?: string
      provider_instances?: ManagedProviderInstance[]
    }>('runtime.runner.acp_provider.list', { connectKind })
  },

  accountRequest<T>(params: Record<string, unknown>) {
    return requestLocalExecutor<T>('runtime.runner.acp_provider.account', params)
  },

  saveInstance(input: ManagedProviderSaveInput) {
    const capabilities = findAcpSubAdapter(input.kind)?.managedCapabilities ?? {}
    return requestLocalExecutor<ManagedProviderInstance>(
      'runtime.runner.acp_provider.save',
      capabilities.connectInstalled
        ? { id: input.id, kind: input.kind }
        : {
            id: input.id,
            ...(input.expectedAppKey !== undefined && { expectedAppKey: input.expectedAppKey }),
            ...(input.expectedGeneration !== undefined && {
              expectedGeneration: input.expectedGeneration,
            }),
            kind: input.kind,
            label: input.label?.trim() ?? '',
            executable: input.executable?.trim() ?? '',
            args: input.args ?? [],
          }
    )
  },

  async setAntigravityBilling(useAppKey) {
    const result = await requestLocalExecutor<{ use_for_new_chats?: boolean; error?: string }>(
      'runtime.runner.acp_provider.save',
      { id: 'antigravity_app', kind: 'antigravity_app', useForNewChats: useAppKey }
    )
    if (result.error === 'app_key_pending' || result.error === 'app_key_unavailable')
      return result.error
    if (result.use_for_new_chats !== useAppKey)
      throw new Error('Failed to change Antigravity billing')
    return undefined
  },

  async removeInstance(id, expectedGeneration) {
    await requestLocalExecutor('runtime.runner.acp_provider.remove', {
      id,
      ...(expectedGeneration !== undefined && { expectedGeneration }),
    })
  },

  capabilities(kind: ManagedProviderKind | undefined): ManagedProviderCapabilities {
    return findAcpSubAdapter(kind)?.managedCapabilities ?? {}
  },

  connectedStatus(kind: ManagedProviderKind): string {
    const capabilities = findAcpSubAdapter(kind)?.managedCapabilities
    return (
      capabilities?.account?.connectedStatus ?? capabilities?.connectedStatus ?? DEFAULT_STATUS_KEY
    )
  },

  providerLabel(kind: ManagedProviderKind | undefined): string {
    return findAcpSubAdapter(kind)?.label ?? 'ACP'
  },
}

export const acpAccountAuthService: RuntimeProviderAccountAuthService = {
  createAccountSession(kind?: ManagedProviderKind): ProviderAccountSession {
    const adapter = kind
      ? findAcpSubAdapter(kind)
      : listAcpSubAdapters().find(candidate => candidate.createAccountSession)
    if (!adapter?.createAccountSession) {
      throw new Error(`ACP adapter ${kind ?? 'default'} does not support account sign-in`)
    }
    return adapter.createAccountSession()
  },
}
