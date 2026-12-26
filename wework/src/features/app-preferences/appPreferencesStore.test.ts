import { act, waitFor } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { defaultAppPreferences, APP_PREFERENCES_CHANGED_EVENT } from '@/desktop/appPreferences'
import { createAppPreferencesStore } from './appPreferencesStore'

const read = vi.hoisted(() => vi.fn())
const setCollectionEnabled = vi.hoisted(() => vi.fn())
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
  const apply = (steps: unknown[]) => quickPhraseService({ target, patch: { steps } }, saved)
  const result = apply([step, { ...step, sourceIndex: 0 }])
  expect(JSON.stringify(result.settings)).not.toContain('private')
  expect(result.edit?.next?.steps?.[1]?.attachmentPaths).toEqual(['private'])
  expect(() => apply([step])).toThrow()
  expect(() => apply([{ ...step, sourceIndex: 0, attachmentPaths: ['other'] }])).toThrow()
})
