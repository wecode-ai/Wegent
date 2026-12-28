import { useSyncExternalStore } from 'react'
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

export function usePluginDeviceSelection() {
  const { state, services } = useWorkbench()
  const connection = useOptionalCloudConnection()
  const owner = resolveWorkbenchOwnership(connection, state.user).key
  const session = connection.accountSession ?? services
  let store = selections.get(session)
  if (!store || store.owner !== owner) {
    store = createSelection(owner)
    selections.set(session, store)
  }
  const selected = useSyncExternalStore(store.subscribe, store.snapshot)
  const directory = getDirectory(state.devices)
  const target = selected ?? directory.initial
  const access = target ? directory.access(target) : 'unavailable'
  const device = access === 'restricted' ? target : target && directory.byId.get(target.device_id)
  return { device, target, access, directory, select: store.select }
}
