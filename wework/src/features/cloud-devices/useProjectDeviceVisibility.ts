import { useMemo, useSyncExternalStore } from 'react'
import { commitLocalStorageValue } from '@/desktop/localStoragePersistence'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { getRuntimeProjectOwner } from '@/lib/runtime-project-state'
import { getWorkbenchDeviceAliasIndex } from '@/lib/workbench-device'
import type { DeviceInfo, RuntimeProjectWork } from '@/types/api'

const empty: ReadonlySet<string> = new Set()
const changed = 'wework:project-device-visibility'
// Keep only host commits that the browser could not mirror, scoped to their account.
const unmirrored = new Map<string, ReadonlySet<string>>()
let pending = Promise.resolve()
let cached = { raw: '', ids: empty }

function readHidden(key: string): ReadonlySet<string> {
  const committed = unmirrored.get(key)
  if (committed) return committed
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return empty
    if (raw !== cached.raw) {
      const ids: unknown = JSON.parse(raw)
      if (!Array.isArray(ids)) return empty
      cached = { raw, ids: new Set(ids.filter(id => typeof id === 'string')) }
    }
    return cached.ids
  } catch {
    return empty
  }
}

function visibilitySource(key: string) {
  let snapshot = readHidden(key)
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      const refresh = () => {
        snapshot = readHidden(key)
        listener()
      }
      const storage = (event: StorageEvent) => {
        if (event.key !== null && event.key !== key) return
        unmirrored.delete(key)
        refresh()
      }
      window.addEventListener(changed, refresh)
      window.addEventListener('storage', storage)
      snapshot = readHidden(key)
      return () => {
        window.removeEventListener('storage', storage)
        window.removeEventListener(changed, refresh)
      }
    },
    setVisible(id: string, visible: boolean) {
      const write = pending.then(async () => {
        const ids = new Set(readHidden(key))
        if (visible) ids.delete(id)
        else ids.add(id)
        const raw = JSON.stringify([...ids])
        await commitLocalStorageValue(key, raw)
        unmirrored.set(key, ids)
        try {
          if (localStorage.getItem(key) === raw) unmirrored.delete(key)
        } catch {
          // commitLocalStorageValue already logged the browser publication failure.
        }
        cached = { raw, ids }
        window.dispatchEvent(new Event(changed))
      })
      pending = write.catch(() => {})
      return write
    },
  }
}

export function useProjectDeviceVisibility() {
  const { apiBaseUrl, user } = useOptionalCloudConnection()
  const key = `wework.hidden-project-devices:${apiBaseUrl}:${user?.id ?? 'anonymous'}`
  const source = useMemo(() => visibilitySource(key), [key])
  const hidden = useSyncExternalStore(source.subscribe, source.getSnapshot, () => empty)
  return { hidden, setVisible: source.setVisible }
}

export function useProjectDeviceFilter(devices: DeviceInfo[]) {
  const { hidden } = useProjectDeviceVisibility()
  const aliases = hidden.size ? getWorkbenchDeviceAliasIndex(devices) : null
  return useMemo(() => {
    if (!aliases) return null
    const positions = new Set<number>()
    for (const id of hidden) {
      const position = aliases.get(id)
      if (position != null) positions.add(position)
    }
    const isHidden = (id?: string | null) =>
      Boolean(id && (hidden.has(id) || positions.has(aliases.get(id) ?? -1)))
    return {
      isHidden,
      visible: (work: RuntimeProjectWork) => !isHidden(getRuntimeProjectOwner(work).deviceId),
    }
  }, [aliases, hidden])
}
