import {
  createComposerExecutionMentionCatalog,
  type ComposerMentionDevice,
  type ComposerMentionProject,
} from '@wegent/collaboration/composer'
import { useCallback, useState } from 'react'
import { runtimeProjectKey, runtimeProjectWorkKey } from '@/lib/runtime-project'
import { isRuntimeWorkspaceDisplayKey } from '@/lib/runtime-project-identity'
import { getRuntimeProjectOwner } from '@/lib/runtime-project-state'
import { getWorkbenchDeviceAliasIndex } from '@/lib/workbench-device'
import type { DeviceInfo, RuntimeProjectWork } from '@/types/api'

export function createAssistantExecutionMentionReader() {
  let previousDevices: DeviceInfo[] | undefined
  let previousProjects: RuntimeProjectWork[] | undefined
  let catalog: ReturnType<typeof buildAssistantExecutionMentionCatalog> | undefined
  let indexedDevices: DeviceInfo[] | undefined
  let indexedProjects: RuntimeProjectWork[] | undefined
  let projectMentions: ComposerMentionProject[] | undefined
  return (devices: DeviceInfo[], projects: RuntimeProjectWork[] | undefined) => {
    if (!catalog || devices !== previousDevices || projects !== previousProjects) {
      catalog = buildAssistantExecutionMentionCatalog(devices, reachable => {
        if (
          !projectMentions ||
          devices !== indexedDevices ||
          !sameProjectInventory(projects, indexedProjects)
        ) {
          projectMentions = buildAssistantProjectMentions(devices, projects, reachable)
        }
        indexedDevices = devices
        indexedProjects = projects
        return projectMentions
      })
    }
    previousDevices = devices
    previousProjects = projects
    return catalog
  }
}

/** Task state changes replace workspace rows without changing the mention inventory. */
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
        if (row === old) return true
        if (row.project !== old.project) return false
        return (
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
          })
        )
      })
    )
  )
}

export function useAssistantExecutionMentionCatalog(
  devices: DeviceInfo[],
  projects: RuntimeProjectWork[] | undefined
) {
  const [readCatalog] = useState(createAssistantExecutionMentionReader)
  return useCallback(() => readCatalog(devices, projects), [readCatalog, devices, projects])
}

function buildAssistantExecutionMentionCatalog(
  devices: DeviceInfo[],
  loadProjects: (reachable: Map<string, ComposerMentionDevice>) => ComposerMentionProject[]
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

  return createComposerExecutionMentionCatalog([...reachable.values()], () =>
    loadProjects(reachable)
  )
}

function buildAssistantProjectMentions(
  devices: DeviceInfo[],
  projects: RuntimeProjectWork[] | undefined,
  reachable: Map<string, ComposerMentionDevice>
) {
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
  return [...targets.values()]
}
