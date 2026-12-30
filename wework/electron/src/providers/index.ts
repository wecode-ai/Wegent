import type { ElectronProviderTrayUsageService } from './contracts.js'
import { findElectronRuntimeProvider, listElectronRuntimeProviders } from './registry.js'

export type {
  ElectronExecutorReader,
  ElectronProviderTrayUsageService,
  ElectronRuntimeProvider,
  ElectronRuntimeProviderId,
  ElectronTrayUsageDisplay,
} from './contracts.js'
export { findElectronRuntimeProvider, listElectronRuntimeProviders }

export function findElectronTrayUsageService(): ElectronProviderTrayUsageService | undefined {
  return listElectronRuntimeProviders().find(provider => provider.trayUsage)?.trayUsage
}
