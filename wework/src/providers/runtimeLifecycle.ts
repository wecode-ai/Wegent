import { codexLifecycleService } from './codex/runtimeLifecycle'
import type { RuntimeProviderLifecycleService } from './contracts'
import { resolveProviderDescriptor } from './descriptors'

const PRIMARY_LIFECYCLE_SERVICE: RuntimeProviderLifecycleService = codexLifecycleService

export function requiresRuntimeExecutorWarmup(runtime: string | null | undefined): boolean {
  return resolveProviderDescriptor(runtime).capabilities.requiresExecutorWarmup
}

export function requirePrimaryRuntimeLifecycleService(): RuntimeProviderLifecycleService {
  return PRIMARY_LIFECYCLE_SERVICE
}
