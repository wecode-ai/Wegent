import { createContext, useCallback, useContext } from 'react'
import type { DeviceInfo, RuntimeTaskAddress } from '@/types/api'
import { getKnownLocalExecutorDeviceId } from '@/desktop/localExecutor'
import { stripAppBasePath } from '@/config/runtime'
import { parseRuntimeTaskRoute } from '@/lib/navigation'
import { getWorkbenchDeviceSnapshotLookup } from '@/lib/workbench-device'
import type { DesktopPaneWorkspaceSnapshot } from './desktopPaneWorkspaceState'

type LauncherView = { expanded: boolean }
export type RecoveryScope = {
  localUserId: number | null
  ownershipKey: string
  phase: 'capture' | 'restore' | 'idle'
  views: Map<string, LauncherView>
}

export const StartupLauncherViewContext = createContext<RecoveryScope | null>(null)

/** Never transfer an account's remote tasks, tabs or contents to a different owner. */
function startupLocalLauncherKey(address: RuntimeTaskAddress | null): string | null {
  return address && address.deviceId === getKnownLocalExecutorDeviceId()
    ? JSON.stringify([address.deviceId, address.taskId])
    : null
}

export function useStartupLauncherViewRecovery(
  address: RuntimeTaskAddress | null,
  visible: boolean,
  devices: DeviceInfo[],
  activePaneReady: boolean
) {
  const scope = useContext(StartupLauncherViewContext)
  const restoredKey =
    visible && scope?.phase === 'restore' && scope.views.size
      ? startupLocalLauncherKey(address)
      : null
  const canSettleSelection =
    visible && activePaneReady && scope?.phase === 'restore' && scope.views.size > 0
  const route = canSettleSelection
    ? parseRuntimeTaskRoute(stripAppBasePath(window.location.pathname), window.location.search)
    : null
  const routeTaskId = route?.taskId
  const routeDeviceId = route?.deviceId
  const taskId = route ? address?.taskId : undefined
  const deviceId = route ? address?.deviceId : undefined
  const selectionDevices = route ? devices : undefined
  const settle = useCallback(() => {
    if (scope?.phase !== 'restore') return
    if (restoredKey) scope.views.delete(restoredKey)
    if (!canSettleSelection || !scope.views.size) return
    // The route coordinator restores the real conversation after bootstrapping;
    // its interim empty pane has no authority to discard the click. Resolve the
    // route at commit through the same device snapshot lookup as the coordinator.
    const selectionReady =
      !routeDeviceId ||
      (selectionDevices &&
        routeTaskId === taskId &&
        getWorkbenchDeviceSnapshotLookup(selectionDevices).resolveId(routeDeviceId) === deviceId)
    // Once the recovered owner's active pane is ready, do not apply old startup
    // clicks to a task the user might encounter much later.
    if (selectionReady) scope.views.clear()
  }, [
    scope,
    restoredKey,
    canSettleSelection,
    routeTaskId,
    routeDeviceId,
    taskId,
    deviceId,
    selectionDevices,
  ])
  return {
    view: restoredKey ? scope?.views.get(restoredKey) : undefined,
    remember:
      visible && scope?.phase === 'capture'
        ? (snapshot: DesktopPaneWorkspaceSnapshot) => {
            const key = startupLocalLauncherKey(address)
            if (!key) return
            if (snapshot.rightPanelOpen && snapshot.rightPanelView === 'launcher') {
              scope.views.set(key, { expanded: snapshot.rightPanelExpanded })
            } else {
              scope.views.delete(key)
            }
          }
        : undefined,
    settle,
  }
}
