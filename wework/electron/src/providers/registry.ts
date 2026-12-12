import { codexElectronTrayUsageService } from '../codex/usage.js'
import type { ElectronRuntimeProvider, ElectronRuntimeProviderId } from './contracts.js'

const ORDERED_PROVIDERS: readonly ElectronRuntimeProvider[] = [
  {
    id: 'codex',
    preservesImportedNativeSession: true,
    trayUsage: codexElectronTrayUsageService,
  },
  {
    id: 'claude_code',
    preservesImportedNativeSession: false,
  },
  {
    id: 'acp',
    preservesImportedNativeSession: false,
  },
]

const providersById = new Map<ElectronRuntimeProviderId, ElectronRuntimeProvider>(
  ORDERED_PROVIDERS.map(provider => [provider.id, provider])
)

export function listElectronRuntimeProviders(): readonly ElectronRuntimeProvider[] {
  return ORDERED_PROVIDERS
}

export function findElectronRuntimeProvider(
  runtime: string | null | undefined
): ElectronRuntimeProvider | undefined {
  if (typeof runtime !== 'string') return undefined
  return providersById.get(runtime as ElectronRuntimeProviderId)
}
