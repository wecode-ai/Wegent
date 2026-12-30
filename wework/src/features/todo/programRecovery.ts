import { getDesktopWindowLabel } from '@/lib/runtime-environment'
import { scheduleDeferredLoad } from '@/lib/scheduleDeferredLoad'
import type { CloudConnectionContextValue } from '@/features/cloud-connection/CloudConnectionContext'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { User } from '@/types/api'

const requested = new WeakSet<AbortSignal>()

// The workbench calls this only after startup. Multiple tabs share one account lifetime.
export function recoverPrograms(
  cloud: CloudConnectionContextValue,
  user: User,
  services: WorkbenchServices,
  signal: AbortSignal
) {
  if (typeof window === 'undefined') return
  if (getDesktopWindowLabel() !== 'main') return
  if (cloud.status === 'restoring' || cloud.status === 'connecting') return
  if (signal.aborted || requested.has(signal)) return
  requested.add(signal)
  scheduleDeferredLoad(() => {
    if (signal.aborted) return
    void import('./programTransport')
      .then(async ({ enabledPrograms, programIdentity }) => {
        const { owner } = programIdentity(cloud, user.id)
        const enabled = await enabledPrograms(owner, signal)
        if (!enabled.length || signal.aborted) return
        const { restorePrograms } = await import('./projectIntegrations')
        if (!signal.aborted)
          await restorePrograms({ cloud, user, services, enabled, account: signal })
      })
      .catch(() => {
        requested.delete(signal)
        if (!signal.aborted) console.warn('[Wework] Project collector recovery unavailable')
      })
  })
}
