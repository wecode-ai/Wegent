import { isPerformanceDiagnosticsEnabled } from '@/lib/performanceDiagnostics'

export type PluginSyncOwner =
  | 'unspecified'
  | 'policy'
  | 'install'
  | 'auto-update'
  | 'status-report'
  | 'auto-sync'
  | 'reconcile'

interface CatalogRevalidationReceipt {
  sequence: number
  appliedAt: number
  deviceId: string
}

let latestCatalogRevalidation: CatalogRevalidationReceipt | undefined

function pluginRefreshDiagnosticsEnabled(): boolean {
  return (
    typeof window !== 'undefined' &&
    (Boolean(window.__WEWORK_E2E__) || isPerformanceDiagnosticsEnabled())
  )
}

export function recordPluginCatalogRevalidation(deviceId: string): void {
  if (!pluginRefreshDiagnosticsEnabled()) return
  latestCatalogRevalidation = {
    sequence: (latestCatalogRevalidation?.sequence ?? 0) + 1,
    appliedAt: Date.now(),
    deviceId,
  }
  logPluginRefreshPhase('catalog-revalidation-applied', {})
}

export function getPluginCatalogRevalidationDiagnostics(): CatalogRevalidationReceipt {
  return latestCatalogRevalidation
    ? { ...latestCatalogRevalidation }
    : { sequence: 0, appliedAt: 0, deviceId: '' }
}

export function logPluginRefreshPhase(
  phase: string,
  facts: {
    request?: number
    owner?: PluginSyncOwner
    lease?: number
    elapsedMs?: number
    busy?: boolean
    current?: boolean
    outcome?: 'completed' | 'failed'
  }
) {
  if (!pluginRefreshDiagnosticsEnabled()) return
  const { request, owner, lease, elapsedMs, busy, current, outcome } = facts
  console.info(
    '[plugin-refresh-phase]',
    JSON.stringify({
      at: new Date().toISOString(),
      phase,
      request,
      owner,
      lease,
      elapsedMs,
      busy,
      current,
      outcome,
    })
  )
}
