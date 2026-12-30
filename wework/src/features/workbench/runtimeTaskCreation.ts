import type { LocalRuntimeSidebarIdentity } from '@/lib/local-runtime-sidebar-identity'
import type { ProjectWithTasks, RuntimeDeviceWorkspace, RuntimeTaskSummary } from '@/types/api'

export interface CreatedRuntimeTask {
  identity?: LocalRuntimeSidebarIdentity
  project: ProjectWithTasks | null
  workspace: RuntimeDeviceWorkspace
  task: RuntimeTaskSummary
}

// Keep creation receipts transient and scoped to the signed-in workbench.
// BroadcastChannel delivers to other tabs and windows, never to its sender.
export function createTaskPublication(
  scope: string,
  receive: (created: CreatedRuntimeTask) => void
) {
  let channel: BroadcastChannel | undefined
  return {
    start() {
      if (channel || typeof window === 'undefined' || !window.BroadcastChannel) return
      channel = new window.BroadcastChannel('wework:task-created:' + scope)
      channel.onmessage = (event: MessageEvent<CreatedRuntimeTask>) => receive(event.data)
    },
    stop() {
      channel?.close()
      channel = undefined
    },
    publish(created: CreatedRuntimeTask) {
      receive(created)
      if (!channel) return
      const { project, workspace, task } = created
      // Never copy a project task list or its configuration into a notification.
      const ref = project && {
        id: project.id,
        name: project.name,
        color: project.color,
        description: project.description,
      }
      try {
        channel.postMessage({
          identity: created.identity,
          project: ref,
          workspace: { ...workspace, tasks: [] },
          task,
        })
      } catch (error) {
        console.warn('[Wework] Failed to publish created task', error)
      }
    },
  }
}
