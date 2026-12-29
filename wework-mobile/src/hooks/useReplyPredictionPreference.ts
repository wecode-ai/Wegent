import { useEffect, useSyncExternalStore } from 'react'
const preferenceKey = 'wework.mobile.reply-predictions.v1'
interface Preference {
  enabled: boolean | null
  saving: boolean
  error?: unknown
}
let preference: Preference = { enabled: null, saving: false }
const listeners = new Set<() => void>()
const snapshot = () => preference
const subscribe = (notify: () => void) => {
  listeners.add(notify)
  return () => {
    listeners.delete(notify)
  }
}
function publish(value: Preference) {
  preference = value
  listeners.forEach(notify => notify())
}

async function load() {
  if (preference.saving) return
  publish({ enabled: null, saving: true })
  try {
    const storage = await import('expo-secure-store')
    const value = await storage.getItemAsync(preferenceKey)
    publish({ enabled: value === null || value === 'true', saving: false })
  } catch (error) {
    publish({ enabled: null, saving: false, error })
  }
}

async function save(enabled: boolean) {
  if (preference.saving || preference.enabled === null) return
  publish({ enabled: preference.enabled, saving: true })
  try {
    const storage = await import('expo-secure-store')
    await storage.setItemAsync(preferenceKey, String(enabled), {
      keychainAccessible: storage.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    })
    publish({ enabled, saving: false })
  } catch (error) {
    publish({ enabled: preference.enabled, saving: false, error })
  }
}

export function useReplyPredictionPreference(active = true) {
  const state = useSyncExternalStore(subscribe, snapshot)
  useEffect(() => {
    if (active && preference.enabled === null && !preference.error) void load()
  }, [active])
  return { ...state, save, retry: load }
}
