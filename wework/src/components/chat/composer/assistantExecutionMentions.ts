import {
  createComposerExecutionMentionCatalog,
  type ComposerMentionDevice,
  type ComposerMentionProject,
} from '@wegent/collaboration/composer'
import { runtimeProjectKey, runtimeProjectWorkKey } from '@/lib/runtime-project'
import { isRuntimeWorkspaceDisplayKey } from '@/lib/runtime-project-identity'
import { getRuntimeProjectOwner } from '@/lib/runtime-project-state'
import { getWorkbenchDeviceAliasIndex } from '@/lib/workbench-device'
import type { DeviceInfo, RuntimeProjectWork } from '@/types/api'

export function createAssistantExecutionMentionReader() {
  let previousDevices: DeviceInfo[] | undefined
  let previousProjects: RuntimeProjectWork[] | undefined
  let catalog: ReturnType<typeof buildAssistantExecutionMentionCatalog> | undefined
  return (devices: DeviceInfo[], projects: RuntimeProjectWork[] | undefined) => {
    if (
      !catalog ||
      devices !== previousDevices ||
      !sameProjectInventory(projects, previousProjects)
    ) {
      catalog = buildAssistantExecutionMentionCatalog(devices, projects)
    }
    previousDevices = devices
    previousProjects = projects
    return catalog
  }
}

/** Compare only the inventory displayed by the picker, excluding task metadata. */
function sameProjectInventory(
  current: RuntimeProjectWork[] | undefined,
  previous: RuntimeProjectWork[] | undefined
) {
  return (
    current === previous ||
    Boolean(
      current &&
      previous &&
      current.length === previous.length &&
      current.every((row, index) => {
        const old = previous[index]
        return (
          row === old ||
          (row.project === old.project &&
            row.deviceWorkspaces.length === old.deviceWorkspaces.length &&
            row.deviceWorkspaces.every((workspace, position) => {
              const before = old.deviceWorkspaces[position]
              return (
                workspace === before ||
                (workspace.deviceId === before.deviceId &&
                  workspace.available === before.available &&
                  workspace.remoteHostId === before.remoteHostId &&
                  workspace.workspaceKind === before.workspaceKind &&
                  workspace.workspacePath === before.workspacePath)
              )
            }))
        )
      })
    )
  )
}

function buildAssistantExecutionMentionCatalog(
  devices: DeviceInfo[],
  projects: RuntimeProjectWork[] | undefined
) {
  const reachable = new Map<string, ComposerMentionDevice>()
  for (const device of devices) {
    if (device.status === 'online' || device.status === 'busy') {
      reachable.set(device.device_id, {
        id: device.device_id,
        name: device.name.trim() || device.device_id,
        type: device.device_type,
        status: device.status,
      })
    }
  }

  const aliases = getWorkbenchDeviceAliasIndex(devices)
  const targets = new Map<string, ComposerMentionProject>()
  for (const row of projects ?? []) {
    const owner = getRuntimeProjectOwner(row)
    const ownerDevice = aliases.get(owner.deviceId)
    for (const workspace of row.deviceWorkspaces) {
      if (
        !workspace.available ||
        workspace.workspaceKind === 'chat' ||
        workspace.workspaceKind === 'worktree' ||
        !workspace.workspacePath.trim()
      )
        continue
      const index = aliases.get(workspace.deviceId)
      const device =
        reachable.get(workspace.deviceId) ??
        (index != null ? reachable.get(devices[index].device_id) : undefined)
      if (!device) continue
      const onOwnerDevice =
        owner.deviceId === device.id ||
        (ownerDevice != null && devices[ownerDevice].device_id === device.id)
      const nativeProjectKey =
        onOwnerDevice &&
        owner.projectKey &&
        !isRuntimeWorkspaceDisplayKey(
          owner.projectKey,
          workspace.deviceId,
          workspace.workspacePath
        ) &&
        !isRuntimeWorkspaceDisplayKey(owner.projectKey, device.id, workspace.workspacePath)
          ? owner.projectKey
          : null
      const id = encodeURIComponent(JSON.stringify([runtimeProjectWorkKey(row), device.id]))
      targets.set(id, {
        id,
        name: row.project.name,
        device,
        projectKey: runtimeProjectKey(row.project),
        stateDeviceId: row.project.stateDeviceId,
        workspacePath: workspace.workspacePath,
        nativeProjectKey,
      })
    }
  }
  return createComposerExecutionMentionCatalog([...reachable.values()], [...targets.values()])
}
