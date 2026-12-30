import { stripAppBasePath } from '@/config/runtime'
import { parseRuntimeTaskRoute } from '@/lib/navigation'
import { resolveWorkbenchDeviceId } from '@/lib/workbench-device'
import type { RuntimeTaskAddress } from '@/types/api'
import type { WorkbenchContextValue } from './workbenchContextTypes'
import { isSameRuntimeTaskAddress } from './workbenchRuntimeHelpers'
import type { useRuntimeTaskSummaryResolver } from './runtimeTaskLifecycle'

export interface RouteInput {
  state: Pick<WorkbenchContextValue['state'], 'currentRuntimeTask' | 'devices' | 'isBootstrapping'>
  resolveTask: ReturnType<typeof useRuntimeTaskSummaryResolver>
  isTaskAdmitted?: (address: RuntimeTaskAddress) => boolean
  openRuntimeTask: WorkbenchContextValue['openRuntimeTask']
}
const locationKey = () => `${window.location.pathname}${window.location.search}`
export function resolveRuntimeTaskRoute(input: RouteInput): RuntimeTaskAddress | null {
  if (input.state.isBootstrapping) return null
  const { state } = input
  const location = new URL(locationKey(), window.location.origin)
  const parsed = parseRuntimeTaskRoute(stripAppBasePath(location.pathname), location.search)
  if (!parsed) return null
  const route = { ...parsed, deviceId: resolveWorkbenchDeviceId(state.devices, parsed.deviceId)! }
  const task = input.resolveTask(route)
  const current = state.currentRuntimeTask
  const currentAddress = current
    ? { ...current, deviceId: resolveWorkbenchDeviceId(state.devices, current.deviceId)! }
    : null
  const currentHasWorkspace = Boolean(current?.workspacePath || current?.workspaceKind === 'chat')
  // Local admission precedes persisted workspace metadata during task creation.
  if (
    (task || currentHasWorkspace || input.isTaskAdmitted?.(route)) &&
    isSameRuntimeTaskAddress(currentAddress, route)
  )
    return null
  return {
    ...route,
    ...(task?.workspacePath ? { workspacePath: task.workspacePath } : {}),
    ...(task?.threadId ? { threadId: task.threadId } : {}),
  }
}
/** The committed Workbench owner drives native restoration and owns its navigation receipt. */
export function createRuntimeTaskRouteCoordinator(read: () => RouteInput) {
  let listening = false
  let lastReceipt: string | undefined
  let settledLocation: string | undefined
  const synchronize = () => {
    if (!listening) return
    const location = locationKey()
    if (settledLocation === location) return
    const input = read()
    settledLocation = undefined
    if (input.state.isBootstrapping) return
    const next = resolveRuntimeTaskRoute(input)
    if (!next) {
      // Discovery refreshes must not replay an already resolved URL through an older alias.
      settledLocation = location
      lastReceipt = undefined
      return
    }
    const receipt = JSON.stringify([location, next])
    if (receipt === lastReceipt || locationKey() !== location) return
    lastReceipt = receipt
    void input.openRuntimeTask(next)
  }
  return {
    synchronize,
    setActive(active: boolean) {
      if (active === listening) return
      listening = active
      if (active) window.addEventListener('popstate', synchronize)
      else {
        window.removeEventListener('popstate', synchronize)
        lastReceipt = undefined
        settledLocation = undefined
      }
    },
  }
}
