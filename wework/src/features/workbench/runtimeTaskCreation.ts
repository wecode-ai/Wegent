import type { LocalRuntimeSidebarIdentity } from '@/lib/local-runtime-sidebar-identity'
import { workspaceLookup } from './runtimeWorkspaceIndex'
import type {
  ProjectWithTasks,
  RuntimeDeviceWorkspace,
  RuntimeTaskSummary,
  RuntimeProjectWork,
  RuntimeWorkListResponse,
} from '@/types/api'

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
  receive: (created: CreatedRuntimeTask, local: boolean) => void
) {
  const channelName = 'wework:task-created:' + scope
  let channel: BroadcastChannel | undefined
  return {
    start() {
      if (channel || typeof window === 'undefined' || !window.BroadcastChannel) return
      channel = new window.BroadcastChannel(channelName)
      channel.onmessage = (event: MessageEvent<CreatedRuntimeTask>) => receive(event.data, false)
    },
    stop() {
      channel?.close()
      channel = undefined
    },
    publish(created: CreatedRuntimeTask) {
      receive(created, true)
      if (typeof window === 'undefined' || !window.BroadcastChannel) return
      const { project, workspace, task } = created
      // Never copy a project task list or its configuration into a notification.
      const ref = project && {
        id: project.id,
        name: project.name,
        color: project.color,
        description: project.description,
      }
      // A create can finish after its originating tab closes.
      let sender = channel
      try {
        sender ??= new window.BroadcastChannel(channelName)
        sender.postMessage({
          identity: created.identity,
          project: ref,
          workspace: { ...workspace, tasks: [] },
          task,
        })
      } catch (error) {
        console.warn('[Wework] Failed to publish created task', error)
      } finally {
        if (!channel) sender?.close()
      }
    },
  }
}

export type PendingInventoryTask = RuntimeTaskSummary & { awaitingInventory?: boolean }

// Group only the unseen receipts. Each affected workspace is merged once on activation.
export function groupCreatedTasks(creations: CreatedRuntimeTask[]): RuntimeWorkListResponse {
  const projects = new Map<number, RuntimeProjectWork>()
  const chats: RuntimeDeviceWorkspace[] = []
  const lookups = new Map<RuntimeDeviceWorkspace[], ReturnType<typeof workspaceLookup>>()
  for (const { project, workspace, task } of creations) {
    let group = chats
    if (project) {
      let work = projects.get(project.id)
      if (!work) {
        const { id, name, description, color } = project
        work = {
          project: { key: 'project:' + id, id, name, description, color },
          deviceWorkspaces: [],
          totalTasks: 0,
        }
        projects.set(id, work)
      }
      work.totalTasks = (work.totalTasks ?? 0) + 1
      group = work.deviceWorkspaces
    }
    const lookup = lookups.get(group) ?? workspaceLookup(group)
    lookups.set(group, lookup)
    const found = lookup(workspace)
    const pending: PendingInventoryTask = { ...task, awaitingInventory: true }
    if (found) found.tasks.push(pending)
    else group.push({ ...workspace, tasks: [pending] })
  }
  return { projects: [...projects.values()], chats, totalTasks: creations.length }
}
