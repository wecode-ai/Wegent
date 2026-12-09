import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { DeviceInfo } from '@/types/api'
import { createStandInProjectsStore, isStandInProjectAutomatic } from './standInProjectsStore'

const EMPTY_DEVICES: DeviceInfo[] = []

export function useStandInProjects(
  services: WorkbenchServices,
  devices: DeviceInfo[] | undefined,
  userId: number
) {
  const deviceList = devices ?? EMPTY_DEVICES
  const store = useMemo(() => createStandInProjectsStore(services, userId), [services, userId])
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(deviceList, listener),
    [store, deviceList]
  )
  const settings = useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot)
  return new Set(
    settings
      .filter(row => row.userId === userId && isStandInProjectAutomatic(row))
      .map(row => `${row.projectStore}:${row.projectId}`)
  )
}
