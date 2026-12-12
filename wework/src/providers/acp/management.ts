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
    return requestLocalExecutor<{ provider_instances?: ManagedProviderInstance[] }>(
      'runtime.runner.acp_provider.list'
    )
  },

  saveInstance(input: ManagedProviderSaveInput) {
    const capabilities = findAcpSubAdapter(input.kind)?.managedCapabilities ?? {}
    return requestLocalExecutor<ManagedProviderInstance>(
      'runtime.runner.acp_provider.save',
      capabilities.connectInstalled
        ? { id: input.id, kind: input.kind }
        : {
            id: input.id,
            kind: input.kind,
            label: input.label?.trim() ?? '',
            executable: input.executable?.trim() ?? '',
            args: input.args ?? [],
          }
    )
  },

  async removeInstance(id: string) {
    await requestLocalExecutor('runtime.runner.acp_provider.remove', { id })
  },

  capabilities(kind: ManagedProviderKind | undefined): ManagedProviderCapabilities {
    return findAcpSubAdapter(kind)?.managedCapabilities ?? {}
  },

  connectedStatus(kind: ManagedProviderKind): string {
    return (
      findAcpSubAdapter(kind)?.managedCapabilities.account?.connectedStatus ?? DEFAULT_STATUS_KEY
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
