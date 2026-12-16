import type { StandInRole } from '@/api/personalStandIn'
import type {
  ManagedProviderCapabilities,
  ProviderAccountSession,
  RuntimeProviderHarnessLaunchPolicy,
  RuntimeProviderUsageService,
} from '../../contracts'

export interface AcpSubAdapter {
  readonly id: string
  readonly label: string
  readonly managedCapabilities: ManagedProviderCapabilities
  readonly harnessLaunch?: RuntimeProviderHarnessLaunchPolicy
  readonly usage?: RuntimeProviderUsageService
  createAccountSession?(): ProviderAccountSession
  usesReadOnlyModelBinding?(role: Pick<StandInRole, 'model' | 'taskPermissions'>): boolean
}
