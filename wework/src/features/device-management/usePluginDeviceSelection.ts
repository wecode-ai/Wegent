import { useCallback, useState, useSyncExternalStore } from 'react'
import type { DeviceInfo } from '@/types/api'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { resolveWorkbenchOwnership } from '@/features/workbench/workbenchOwnership'
import { managementDirectory } from './deviceManagement'

function createSelection(owner: string) {
  let selected: DeviceInfo | undefined
  const listeners = new Set<() => void>()
  return {
    owner,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    snapshot: () => selected,
    select(device: DeviceInfo) {
      selected = device
      for (const listener of listeners) listener()
    },
  }
}

// The account lifetime spans workbench tabs, but ends on sign-out even for a subsequent
// sign-in as the same user. Keep this preference out of task and executor selection.
const selections = new WeakMap<object, ReturnType<typeof createSelection>>()
const directories = new WeakMap<DeviceInfo[], ReturnType<typeof managementDirectory>>()

function getDirectory(devices: DeviceInfo[]) {
  let directory = directories.get(devices)
  if (!directory) {
    directory = managementDirectory(devices)
    directories.set(devices, directory)
  }
  return directory
}

export function pluginDeviceSelection(
  { state, services }: ReturnType<typeof useWorkbench>,
  connection: ReturnType<typeof useOptionalCloudConnection>
) {
  const owner = resolveWorkbenchOwnership(connection, state.user).key
  const session = connection.accountSession ?? services
  let store = selections.get(session)
  if (!store || store.owner !== owner) {
    store = createSelection(owner)
    selections.set(session, store)
  }
  return { store, directory: getDirectory(state.devices) }
}

export function usePluginDeviceSelection() {
  const { store, directory } = pluginDeviceSelection(useWorkbench(), useOptionalCloudConnection())
  const selected = useSyncExternalStore(store.subscribe, store.snapshot)
  const target = selected ?? directory.initial
  const access = target ? directory.access(target) : 'unavailable'
  const device = access === 'restricted' ? target : target && directory.byId.get(target.device_id)
  return { device, target, access, directory, select: store.select }
}

export function useDeviceDirectoryRefresh(target?: DeviceInfo) {
  const { refreshDevices, cloudWorkStatus } = useWorkbench()
  const remote = !!target && target.device_type !== 'local'
  const [request, setRequest] = useState<{ target?: DeviceInfo; failed: boolean }>()
  const current = request?.target === target ? request : undefined
  const refreshing =
    current?.failed === false || (remote && cloudWorkStatus.deviceInventory === 'syncing')
  const failed = current?.failed || (remote && cloudWorkStatus.deviceInventory === 'unavailable')
  const refresh = useCallback(async () => {
    if (refreshing) return
    const next = { target, failed: false }
    setRequest(next)
    try {
      // A normal hybrid refresh returns local devices before cloud discovery completes.
      await refreshDevices({ cloudOnly: remote })
      setRequest(old => (old === next ? undefined : old))
    } catch {
      setRequest(old => (old === next ? { ...next, failed: true } : old))
    }
  }, [target, refreshDevices, refreshing, remote])
  return { refreshing, failed, refresh }
}
