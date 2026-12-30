import { syncTrayTasks } from '@/desktop/trayNavigation'
import { createRuntimeTaskRouteCoordinator } from './runtimeTaskRouteCoordinator'
import type { RuntimeTaskReminderState } from './runtimeTaskReminders'
import { findRuntimeTask } from './workbenchRuntimeHelpers'
import type { WorkbenchSessionState } from './workbenchSessionState'
import type { WorkbenchContextValue } from './workbenchContextTypes'

interface NavigationInput {
  taskRouteActive: boolean
  trayReminders?: RuntimeTaskReminderState
}

/** The active workbench owns the native tray. Only a task page can restore a task URL. */
export function createWorkbenchRouteNavigation(
  state: WorkbenchSessionState,
  openRuntimeTask: WorkbenchContextValue['openRuntimeTask']
) {
  let releaseLifecycle: (() => void) | undefined
  let reminders: RuntimeTaskReminderState | undefined
  let scheduled = false
  const coordinator = createRuntimeTaskRouteCoordinator(() => {
    const current = state.getSnapshot().state
    const lifecycle = state.lifecycleStore.getSnapshot()
    return {
      state: current,
      resolveTask: address =>
        findRuntimeTask(current.runtimeWork, address) ??
        state.lifecycleStore.selectTask(lifecycle, address)?.task ??
        null,
      isTaskAdmitted: address =>
        state.lifecycleStore.selectTask(lifecycle, address)?.derived.isRunning ?? false,
      openRuntimeTask,
    }
  })

  // Coalesce reducer, reminder and lifecycle publications from the same transition.
  function schedule() {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (reminders)
        syncTrayTasks(
          state.lifecycleStore.notificationScope,
          state.getSnapshot().state.runtimeWork,
          state.lifecycleStore.getSidebarSnapshot(),
          reminders
        )
      coordinator.synchronize()
    })
  }

  function stop() {
    coordinator.setActive(false)
    reminders = undefined
    releaseLifecycle?.()
    releaseLifecycle = undefined
  }

  return {
    update({ taskRouteActive, trayReminders }: NavigationInput) {
      if (!taskRouteActive && !trayReminders) return stop()
      coordinator.setActive(taskRouteActive)
      reminders = trayReminders
      releaseLifecycle ??= state.lifecycleStore.subscribe(schedule)
      schedule()
    },
    stop,
  }
}
