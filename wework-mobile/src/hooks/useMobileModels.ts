import { useCallback } from 'react'
import {
  mobileConfigurationDevice,
  mobileCreatableDevices,
  runtimeDeviceIndex,
} from '@/domain/deviceOrdering'
import { isPhoneLocalDeviceId, type LocalRuntime } from '@/services/localRuntime'
import type { RuntimeApi } from '@/services/runtimeApi'
import type {
  RuntimeCommandApprovalMode,
  RuntimePermissionMode,
} from '@/services/runtimePermissionPreference'
import type {
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  UnifiedModel,
} from '@/types/runtime'
import { worktreeWorkspaceDeviceId } from '../../../packages/chat-core/src/worktree-availability'
import { mobileCommandApproval } from '@/domain/modelSelection'
import { useDeviceModels } from './useDeviceModels'

interface MobileModelsOptions {
  api: RuntimeApi
  devices: DeviceInfo[]
  address: RuntimeTaskAddress | null
  task?: RuntimeTaskSummary | null
  selectedDeviceId: string | null
  selectedWorkspace?: RuntimeDeviceWorkspace | null
  cloudModels: UnifiedModel[]
  backendIdentity: string | null
  local?: LocalRuntime
  permissionMode: RuntimePermissionMode
  commandApproval?: RuntimeCommandApprovalMode
}

export function mobileModelTarget({
  address,
  devices,
  selectedDeviceId,
  selectedWorkspace = null,
}: Pick<MobileModelsOptions, 'address' | 'devices' | 'selectedDeviceId' | 'selectedWorkspace'>) {
  const workspaceId = worktreeWorkspaceDeviceId(selectedWorkspace)
  const target = address
    ? runtimeDeviceIndex(devices).byId.get(address.deviceId)
    : mobileConfigurationDevice(mobileCreatableDevices(devices), workspaceId, selectedDeviceId)
  // A model catalog can be retained without an available device. Never edit its permissions.
  const permissionDeviceId = target?.status === 'offline' ? undefined : target?.device_id
  const deviceId = address?.deviceId ?? workspaceId ?? target?.device_id ?? selectedDeviceId
  const device =
    target ?? (deviceId == null ? undefined : runtimeDeviceIndex(devices).byId.get(deviceId))
  const isPhoneLocal =
    device?.device_type === 'local' || isPhoneLocalDeviceId(deviceId ?? undefined)
  return { deviceId, device, isPhoneLocal, permissionDeviceId }
}

export function useMobileModels(options: MobileModelsOptions, target = mobileModelTarget(options)) {
  const {
    api,
    address,
    task,
    cloudModels,
    backendIdentity,
    local,
    permissionMode,
    commandApproval,
  } = options
  const { device, deviceId, isPhoneLocal } = target
  const models = useDeviceModels(
    api,
    device,
    cloudModels,
    backendIdentity,
    local?.status.generation,
    {
      address,
      task,
      autoLoad:
        Boolean(device && device.status !== 'offline') &&
        (!local?.ownsDevice(deviceId ?? undefined) || local?.status.state === 'running'),
    }
  )
  const loadLocalModels = useCallback(
    (stillNeeded?: () => boolean) => models.loadDeviceModels(local?.device(), true, stillNeeded),
    [models.loadDeviceModels, local]
  )
  const modelSelection = models.modelSelection
    ? (() => {
        const { mode } = mobileCommandApproval(models.selectedModel, commandApproval)
        const { commandApproval: _inheritedCommandApproval, ...baseOptions } =
          models.modelSelection.options ?? {}
        return {
          ...models.modelSelection,
          options: {
            ...baseOptions,
            permissionMode,
            ...(permissionMode === 'full-access' && Boolean(device) && !isPhoneLocal && mode
              ? { commandApproval: mode }
              : {}),
          },
        }
      })()
    : null
  return { ...models, loadLocalModels, modelSelection, device, deviceId }
}
