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

const DEFAULT_STATUS_KEY = 'workbench.conversation_provider_ready'
const DEFAULT_MISSING_EXECUTABLE_KEY = 'workbench.conversation_provider_executable_not_found'

export const acpInstanceManagementService: RuntimeProviderInstanceManagementService = {
  customKind: 'acp',

  listInstances() {
    return requestLocalExecutor<{
      device_id?: string
      provider_instances?: ManagedProviderInstance[]
    }>('runtime.runner.acp_provider.list')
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

  missingExecutableKey(kind: ManagedProviderKind | undefined): string {
    return (
      findAcpSubAdapter(kind)?.managedCapabilities.missingExecutableKey ??
      listAcpSubAdapters().find(adapter => adapter.managedCapabilities.missingExecutableKey)
        ?.managedCapabilities.missingExecutableKey ??
      DEFAULT_MISSING_EXECUTABLE_KEY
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
