import type { HarnessAppInstallation } from '@/api/local/harnessApps'

export const HARNESS_APP_INSTALLATIONS_CHANGED_EVENT = 'wework:harness-app-installations-changed'

export type HarnessAppInstallationsChangedDetail =
  | {
      type: 'installed' | 'restored' | 'updated'
      installationId: string
      installation: HarnessAppInstallation
    }
  | {
      type: 'removed'
      installationId: string
    }
  | {
      type: 'stopped'
      installationIds: ReadonlySet<string>
    }

export function notifyHarnessAppsStopped(ids: readonly string[]) {
  if (ids.length)
    notifyHarnessAppInstallationsChanged({ type: 'stopped', installationIds: new Set(ids) })
}

export function notifyHarnessAppInstallationsChanged(
  detail: HarnessAppInstallationsChangedDetail
): void {
  window.dispatchEvent(new CustomEvent(HARNESS_APP_INSTALLATIONS_CHANGED_EVENT, { detail }))
}
