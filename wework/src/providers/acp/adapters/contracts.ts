import type { StandInRole } from '@/api/personalStandIn'
import type {
  ManagedProviderCapabilities,
  ProviderAccountSession,
  RuntimeProviderHarnessLaunchPolicy,
} from '../../contracts'

export interface AcpSubAdapter {
  readonly id: string
  readonly label: string
  readonly managedCapabilities: ManagedProviderCapabilities
  readonly harnessLaunch?: RuntimeProviderHarnessLaunchPolicy
  createAccountSession?(): ProviderAccountSession
  usesReadOnlyModelBinding?(role: Pick<StandInRole, 'model' | 'taskPermissions'>): boolean
}
