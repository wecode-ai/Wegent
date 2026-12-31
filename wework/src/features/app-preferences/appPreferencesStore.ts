import { subscribeWorkbenchService } from '@/desktop/workbenchService'
import { KEYBINDINGS_CHANGED_EVENT } from '../../../electron/src/shared/workbench-keybindings'
import { applyLanguagePreference } from '@/i18n/languagePreference'
import {
  APP_PREFERENCES_CHANGED_EVENT,
  defaultAppPreferences,
  emitAppPreferencesChanged,
  getReadableAppPreferences,
  mergeAppPreferences,
} from '@/desktop/appPreferences'
import {
  onDesktopHostEventBaselineReady,
  subscribeDesktopHostEvents,
  waitForDesktopHostEventBaseline,
} from '@/api/dsh/desktopHost'
import { getRuntimeConfig } from '@/config/runtime'
import { deliverRuntimeTransport } from '@/e2e/runtime-transport-gates'
import { isElectronRuntime } from '@/lib/runtime-environment'
import type { AppPreferencesState } from './appPreferencesContext'
import { setRuntimeTokenMetricsCollectionEnabled } from '@wegent/chat-core/runtime-token-metrics'

export function createAppPreferencesStore({
  ownsLanguage = false,
  publishesRuntimeTokenMetrics = false,
}: {
  ownsLanguage?: boolean
  publishesRuntimeTokenMetrics?: boolean
} = {}) {
  let generation = 0
  let preferencesEventRevision = 0
  let isolatedBaselineReads = false
  const listeners = new Set<() => void>()
  let appliedLanguage: AppPreferencesState['preferences']['language'] | undefined
  let snapshot: AppPreferencesState = {
    preferences: defaultAppPreferences,
    loaded: false,
    loadStatus: 'loading',
    retry,
  }
  const publish = (state: AppPreferencesState) => {
    if (publishesRuntimeTokenMetrics)
      setRuntimeTokenMetricsCollectionEnabled(
        state.loaded && state.loadStatus === 'ready' && state.preferences.runtimeTokenMetricsEnabled
      )
    if (
      ownsLanguage &&
      state.loadStatus === 'ready' &&
      state.preferences.language !== appliedLanguage
    ) {
      appliedLanguage = state.preferences.language
      void applyLanguagePreference(appliedLanguage).catch(error => {
        console.error('[Wework] Failed to apply language preference:', error)
      })
    }
    snapshot = state
    listeners.forEach(listener => listener())
  }
  async function readPreferences() {
    const requestGeneration = ++generation
    // Isolated guests fix the host event baseline before the first snapshot read
    // so no live preferences.changed event can precede the snapshot unnoticed.
    const runtime = getRuntimeConfig()
    const isolatedGuest =
      runtime.desktopHost === 'electron' && runtime.desktopWindowLabel === 'isolated-surface'
    if (isolatedGuest) {
      isolatedBaselineReads = true
      try {
        await waitForDesktopHostEventBaseline()
      } catch (error) {
        if (requestGeneration !== generation) return
        // Never publish an unprotected snapshot before the event baseline is
        // fixed; an error state lets the existing retry re-run the whole chain.
        console.error('[Wework] Failed to prepare the desktop host event baseline:', error)
        publish({ ...snapshot, loaded: true, loadStatus: 'error' })
        return
      }
    }
    if (requestGeneration !== generation) return
    if (!isolatedGuest) {
      // Non-isolated windows keep the original single-read semantics; a live
      // event bumps generation and supersedes this request.
      try {
        const preferences = await getReadableAppPreferences()
        if (requestGeneration === generation) {
          publish({ preferences, loaded: true, loadStatus: 'ready', retry })
        }
      } catch (error) {
        if (requestGeneration === generation) {
          console.error('[Wework] Failed to load app preferences:', error)
          publish({ ...snapshot, loaded: true, loadStatus: 'error' })
        }
      }
      return
    }
    for (let attempt = 0; ; attempt += 1) {
      if (attempt >= 2) await new Promise<void>(resolve => setTimeout(resolve, 50))
      if (requestGeneration !== generation) return
      const eventRevision = preferencesEventRevision
      let preferences: AppPreferencesState['preferences']
      try {
        preferences = await getReadableAppPreferences()
      } catch (error) {
        if (requestGeneration !== generation) return
        // A preferences.changed event observed during the failed read is newer
        // than this request; re-read instead of replacing its ready state with
        // an error from the superseded snapshot.
        if (preferencesEventRevision !== eventRevision) continue
        console.error('[Wework] Failed to load app preferences:', error)
        publish({ ...snapshot, loaded: true, loadStatus: 'error' })
        return
      }
      if (requestGeneration !== generation) return
      // A preferences.changed event that arrived while the snapshot was in
      // flight may describe a newer value. Re-read until the read is clean;
      // the revision check and publish below run in one synchronous block.
      if (preferencesEventRevision !== eventRevision) continue
      publish({ preferences, loaded: true, loadStatus: 'ready', retry })
      return
    }
  }
  function retry() {
    if (snapshot.loadStatus !== 'error') return
    publish({ ...snapshot, loadStatus: 'loading' })
    void readPreferences()
  }
  const connect = () => {
    const stopPhrases = subscribeWorkbenchService('quick_phrase', async args => {
      const { quickPhraseService } = await import('@/desktop/quickPhraseService')
      if (snapshot.loadStatus !== 'ready') throw new Error('Preferences unavailable')
      return quickPhraseService(args, snapshot.preferences.quickPhrases)
    })
    const handlePreferencesChanged = (event: Event) => {
      const preferences = (event as CustomEvent<AppPreferencesState['preferences']>).detail
      const apply = () => {
        preferencesEventRevision++
        if (!listeners.size) return
        // Non-isolated windows keep the original generation semantics. Isolated
        // guests re-read until clean instead of discarding the in-flight snapshot.
        if (!isolatedBaselineReads) generation++
        publish({ preferences, loaded: true, loadStatus: 'ready', retry })
      }
      if (import.meta.env.MODE === 'e2e' || import.meta.env.VITE_WEWORK_E2E === 'true')
        deliverRuntimeTransport('event', APP_PREFERENCES_CHANGED_EVENT, {}, apply)
      else apply()
    }
    window.addEventListener(APP_PREFERENCES_CHANGED_EVENT, handlePreferencesChanged)
    const runtime = getRuntimeConfig()
    const unsubscribeBaselineReady =
      runtime.desktopHost === 'electron' && runtime.desktopWindowLabel === 'isolated-surface'
        ? onDesktopHostEventBaselineReady(() => {
            if (listeners.size && snapshot.loadStatus === 'error') void readPreferences()
          })
        : undefined
    const unsubscribe = isElectronRuntime()
      ? subscribeDesktopHostEvents(event => {
          if (event.type === 'keybindings.changed')
            window.dispatchEvent(new Event(KEYBINDINGS_CHANGED_EVENT))
          if (event.type === 'preferences.changed')
            emitAppPreferencesChanged(mergeAppPreferences(event.payload))
        })
      : undefined
    void readPreferences()
    return () => {
      generation++
      window.removeEventListener(APP_PREFERENCES_CHANGED_EVENT, handlePreferencesChanged)
      unsubscribeBaselineReady?.()
      stopPhrases?.()
      unsubscribe?.()
    }
  }
  let disconnect: (() => void) | undefined
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      if (listeners.size === 1) disconnect = connect()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          disconnect?.()
          disconnect = undefined
        }
      }
    },
  }
}
