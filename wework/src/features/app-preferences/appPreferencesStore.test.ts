import { act, waitFor } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { defaultAppPreferences, APP_PREFERENCES_CHANGED_EVENT } from '@/desktop/appPreferences'
import { createAppPreferencesStore } from './appPreferencesStore'

const read = vi.hoisted(() => vi.fn())
const setCollectionEnabled = vi.hoisted(() => vi.fn())
const baseline = vi.hoisted(() => vi.fn())
const baselineListeners = vi.hoisted(() => new Set<() => void>())
const baselineReady = vi.hoisted(() =>
  vi.fn((listener: () => void) => {
    baselineListeners.add(listener)
    return () => baselineListeners.delete(listener)
  })
)
vi.mock('@/api/dsh/desktopHost', () => ({
  subscribeDesktopHostEvents: vi.fn(() => () => {}),
  waitForDesktopHostEventBaseline: baseline,
  onDesktopHostEventBaselineReady: baselineReady,
}))
vi.mock('@/lib/runtime-environment', () => ({ isElectronRuntime: () => false }))
vi.mock('@/desktop/appPreferences', async importOriginal => ({
  ...(await importOriginal<typeof import('@/desktop/appPreferences')>()),
  getReadableAppPreferences: read,
}))
vi.mock('@wegent/chat-core/runtime-token-metrics', () => ({
  setRuntimeTokenMetricsCollectionEnabled: setCollectionEnabled,
}))

beforeEach(() => {
  read.mockReset().mockResolvedValue(defaultAppPreferences)
  setCollectionEnabled.mockReset()
  baseline.mockReset().mockResolvedValue(null)
  baselineListeners.clear()
  baselineReady.mockClear()
})

test('publishes the runtime metrics collection capability after preferences are ready', async () => {
  read.mockResolvedValue({ ...defaultAppPreferences, runtimeTokenMetricsEnabled: true })
  const store = createAppPreferencesStore({ publishesRuntimeTokenMetrics: true })
  const unsubscribe = store.subscribe(() => {})

  await waitFor(() => expect(setCollectionEnabled).toHaveBeenLastCalledWith(true))
  act(() =>
    window.dispatchEvent(
      new CustomEvent(APP_PREFERENCES_CHANGED_EVENT, {
        detail: { ...defaultAppPreferences, runtimeTokenMetricsEnabled: false },
      })
    )
  )
  expect(setCollectionEnabled).toHaveBeenLastCalledWith(false)
  unsubscribe()
})

test('secondary preference stores do not change the collection capability', async () => {
  const store = createAppPreferencesStore()
  const unsubscribe = store.subscribe(() => {})
  await waitFor(() => expect(store.getSnapshot().loaded).toBe(true))

  expect(setCollectionEnabled).not.toHaveBeenCalled()
  unsubscribe()
})

test('reordering steps preserves private attachments without permitting path injection', async () => {
  const { quickPhraseService } = await import('@/desktop/quickPhraseService')
  const target = 'release'
  const step = { mode: 'plan' as const, content: 'Plan' }
  const saved = [
    { id: target, title: 'Release', steps: [{ ...step, attachmentPaths: ['private'] }] },
  ] satisfies typeof defaultAppPreferences.quickPhrases
  const { settings } = quickPhraseService({ target }, saved)
  if (!('steps' in settings) || !settings.steps) throw new Error('Expected a group')
  const attachmentRef = settings.steps[0].attachmentRef
  expect(attachmentRef).toBeTruthy()
  const apply = (steps: unknown[], entries = saved) =>
    quickPhraseService({ target, patch: { steps } }, entries)
  expect(() =>
    apply(
      [{ ...step, attachmentRef }],
      [{ ...saved[0], steps: [{ ...step, attachmentPaths: ['changed'] }] }]
    )
  ).toThrow()
  const result = apply([step, { ...step, attachmentRef }])
  expect(JSON.stringify(result.settings)).not.toContain('private')
  expect(result.edit?.next?.steps?.[1]?.attachmentPaths).toEqual(['private'])
  expect(() => apply([step])).toThrow()
  expect(() => apply([{ ...step, attachmentRef, attachmentPaths: ['other'] }])).toThrow()
})

test('re-reads an isolated guest snapshot when a preference event arrives while it is in flight', async () => {
  const runtimeConfig = window.__WEWORK_RUNTIME_CONFIG__
  window.__WEWORK_RUNTIME_CONFIG__ = {
    ...runtimeConfig,
    desktopHost: 'electron',
    desktopWindowLabel: 'isolated-surface',
  }
  const first = Promise.withResolvers<typeof defaultAppPreferences>()
  const newer = { ...defaultAppPreferences, language: 'en' as const }
  read.mockReturnValueOnce(first.promise).mockResolvedValueOnce(newer)
  baseline.mockResolvedValue(41)
  try {
    const store = createAppPreferencesStore()
    const unsubscribe = store.subscribe(() => {})
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    act(() =>
      window.dispatchEvent(new CustomEvent(APP_PREFERENCES_CHANGED_EVENT, { detail: newer }))
    )
    first.resolve(defaultAppPreferences)
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(store.getSnapshot().preferences.language).toBe('en'))
    expect(store.getSnapshot().loadStatus).toBe('ready')
    unsubscribe()
  } finally {
    window.__WEWORK_RUNTIME_CONFIG__ = runtimeConfig
  }
})

test('keeps revision checking for an isolated guest that resumes from a stored cursor', async () => {
  const runtimeConfig = window.__WEWORK_RUNTIME_CONFIG__
  window.__WEWORK_RUNTIME_CONFIG__ = {
    ...runtimeConfig,
    desktopHost: 'electron',
    desktopWindowLabel: 'isolated-surface',
  }
  const first = Promise.withResolvers<typeof defaultAppPreferences>()
  const newer = { ...defaultAppPreferences, language: 'en' as const }
  read.mockReturnValueOnce(first.promise).mockResolvedValueOnce(defaultAppPreferences)
  // A stored cursor skips the baseline RPC; the guest must still protect reads.
  baseline.mockResolvedValue(null)
  try {
    const store = createAppPreferencesStore()
    const unsubscribe = store.subscribe(() => {})
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    act(() =>
      window.dispatchEvent(new CustomEvent(APP_PREFERENCES_CHANGED_EVENT, { detail: newer }))
    )
    first.resolve(defaultAppPreferences)
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    expect(store.getSnapshot().loadStatus).toBe('ready')
    unsubscribe()
  } finally {
    window.__WEWORK_RUNTIME_CONFIG__ = runtimeConfig
  }
})

test('does not let a superseded read failure replace a newer ready state', async () => {
  const runtimeConfig = window.__WEWORK_RUNTIME_CONFIG__
  window.__WEWORK_RUNTIME_CONFIG__ = {
    ...runtimeConfig,
    desktopHost: 'electron',
    desktopWindowLabel: 'isolated-surface',
  }
  const failed = Promise.withResolvers<typeof defaultAppPreferences>()
  const newer = { ...defaultAppPreferences, language: 'en' as const }
  read.mockReturnValueOnce(failed.promise).mockResolvedValueOnce(newer)
  baseline.mockResolvedValue(41)
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const store = createAppPreferencesStore()
    const unsubscribe = store.subscribe(() => {})
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    act(() =>
      window.dispatchEvent(new CustomEvent(APP_PREFERENCES_CHANGED_EVENT, { detail: newer }))
    )
    failed.reject(new Error('stale read failed'))
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(store.getSnapshot().loadStatus).toBe('ready'))
    expect(store.getSnapshot().preferences.language).toBe('en')
    expect(consoleError).not.toHaveBeenCalled()
    unsubscribe()
  } finally {
    consoleError.mockRestore()
    window.__WEWORK_RUNTIME_CONFIG__ = runtimeConfig
  }
})

test('an isolated guest never publishes a snapshot before its event baseline is fixed', async () => {
  const runtimeConfig = window.__WEWORK_RUNTIME_CONFIG__
  window.__WEWORK_RUNTIME_CONFIG__ = {
    ...runtimeConfig,
    desktopHost: 'electron',
    desktopWindowLabel: 'isolated-surface',
  }
  baseline.mockRejectedValue(new Error('host unavailable'))
  try {
    const store = createAppPreferencesStore()
    const unsubscribe = store.subscribe(() => {})
    await waitFor(() => expect(store.getSnapshot().loadStatus).toBe('error'))
    expect(read).not.toHaveBeenCalled()
    unsubscribe()
  } finally {
    window.__WEWORK_RUNTIME_CONFIG__ = runtimeConfig
  }
})

test('resumes an errored isolated preference read when a later baseline retry succeeds and unsubscribes cleanly', async () => {
  const runtimeConfig = window.__WEWORK_RUNTIME_CONFIG__
  window.__WEWORK_RUNTIME_CONFIG__ = {
    ...runtimeConfig,
    desktopHost: 'electron',
    desktopWindowLabel: 'isolated-surface',
  }
  const recovered = { ...defaultAppPreferences, language: 'en' as const }
  baseline.mockRejectedValueOnce(new Error('host unavailable')).mockResolvedValue(42)
  read.mockResolvedValue(recovered)
  try {
    const store = createAppPreferencesStore()
    const unsubscribe = store.subscribe(() => {})
    await waitFor(() => expect(store.getSnapshot().loadStatus).toBe('error'))
    expect(read).not.toHaveBeenCalled()

    act(() => {
      for (const listener of [...baselineListeners]) listener()
    })
    await waitFor(() => expect(store.getSnapshot().loadStatus).toBe('ready'))
    expect(read).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot().preferences.language).toBe('en')
    expect(store.getSnapshot().preferences).toEqual(recovered)
    expect(baselineListeners.size).toBe(1)

    unsubscribe()
    expect(baselineListeners.size).toBe(0)
  } finally {
    window.__WEWORK_RUNTIME_CONFIG__ = runtimeConfig
  }
})
