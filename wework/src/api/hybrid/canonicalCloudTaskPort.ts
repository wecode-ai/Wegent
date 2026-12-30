import type { WeworkWorkspaceRuntimePort, WorkspaceRuntimeTaskAddress } from '@wegent/collaboration'
import type { DeviceInfo } from '@/types/api'

export function registeredCloudDeviceIdentity(
  deviceId: string,
  device: Pick<DeviceInfo, 'device_id' | 'device_type'> | null
): { deviceId: string; backendDeviceId: string } | null {
  return device?.device_id === deviceId &&
    (device.device_type === 'cloud' || device.device_type === 'remote')
    ? { deviceId, backendDeviceId: deviceId }
    : null
}

export async function registeredCloudDeviceId(
  deviceId: string,
  identity: (deviceId: string) => Promise<{ backendDeviceId: string }>,
  executionDeviceId?: string
): Promise<string> {
  if (isRegisteredAppRoute(executionDeviceId)) return executionDeviceId
  const { backendDeviceId } = await identity(deviceId)
  if (!backendDeviceId?.trim()) throw new Error('Runtime has no registered cloud device identity')
  return backendDeviceId
}

function isRegisteredAppRoute(deviceId: string | undefined): deviceId is string {
  return Boolean(deviceId && /^app-record-0*[1-9][0-9]*$/.test(deviceId))
}

/** Persist the Runtime's registered identity instead of a reusable desktop alias. */
export function canonicalCloudTaskPort(
  port: WeworkWorkspaceRuntimePort,
  identity: (deviceId: string) => Promise<{ backendDeviceId: string }>,
  resolveDevice: (deviceId: string) => Promise<Pick<DeviceInfo, 'device_id' | 'device_type'> | null>
): WeworkWorkspaceRuntimePort {
  const address = async (task: WorkspaceRuntimeTaskAddress) => {
    if (registeredCloudDeviceIdentity(task.deviceId, await resolveDevice(task.deviceId)))
      return task
    return { ...task, deviceId: await registeredCloudDeviceId(task.deviceId, identity) }
  }
  // Existing backend record routes identify persisted metadata even while offline.
  // Aliases still require attestation; authorization remains owned by the backend.
  const existingAddress = async (task: WorkspaceRuntimeTaskAddress) =>
    isRegisteredAppRoute(task.deviceId) ? task : address(task)
  return {
    ...port,
    async findIssueForTask(task) {
      return port.findIssueForTask(await existingAddress(task))
    },
    async findCloudContextForTask(task) {
      return port.findCloudContextForTask(await existingAddress(task))
    },
    async bindTask(issueId, task, title, dispatch) {
      const bound = await address(task)
      await port.bindTask(issueId, bound, title, dispatch)
      return bound
    },
    async unbindTask(issueId, task) {
      return port.unbindTask(issueId, await existingAddress(task))
    },
    async verifyCloudSelection(task) {
      return port.verifyCloudSelection(await existingAddress(task))
    },
    async unbindCloudContext(task, issue) {
      return port.unbindCloudContext(await existingAddress(task), issue)
    },
    async trackProjectTask(projectId, task, title, description) {
      return port.trackProjectTask(projectId, await address(task), title, description)
    },
  }
}
