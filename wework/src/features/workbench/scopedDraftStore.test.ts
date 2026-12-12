import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createScopedDraftStore } from './scopedDraftStore'

beforeEach(() => localStorage.clear())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  localStorage.clear()
})

it('restores persisted drafts by account and workspace tab', () => {
  const store = createScopedDraftStore({ storageScope: 'account:one:tab:main' })
  store.write('blank:0', 'First draft')
  store.write('runtime:device-1:task-1', 'Follow-up')
  store.flush()

  const restored = createScopedDraftStore({ storageScope: 'account:one:tab:main' })
  expect(restored.exportInputs()).toEqual({
    'blank:0': 'First draft',
    'runtime:device-1:task-1': 'Follow-up',
  })
  expect(createScopedDraftStore({ storageScope: 'account:two:tab:main' }).exportInputs()).toEqual(
    {}
  )
})

it('coalesces editor persistence until the debounce window closes', () => {
  vi.useFakeTimers()
  const storageScope = 'account:one:tab:main'
  const store = createScopedDraftStore({ storageScope })

  store.persistDraft('blank:0', 'First input')
  vi.advanceTimersByTime(100)
  store.persistDraft('blank:0', 'Latest input')
  expect(createScopedDraftStore({ storageScope }).read('blank:0').value).toBe('')

  vi.advanceTimersByTime(249)
  expect(createScopedDraftStore({ storageScope }).read('blank:0').value).toBe('')

  vi.advanceTimersByTime(1)
  expect(createScopedDraftStore({ storageScope }).read('blank:0').value).toBe('Latest input')
})

it('removes empty drafts immediately', () => {
  vi.useFakeTimers()
  const storageScope = 'account:one:tab:main'
  const store = createScopedDraftStore({ storageScope })
  store.persistDraft('blank:0', 'Draft')
  store.flush()

  store.persistDraft('blank:0', '')
  expect(createScopedDraftStore({ storageScope }).read('blank:0').value).toBe('')
})

it('ignores malformed persisted drafts without blocking startup', () => {
  const storageScope = 'account:one:tab:main'
  const store = createScopedDraftStore({ storageScope })
  store.persistDraft('blank:0', 'Draft')
  store.flush()
  const key = localStorage.key(0)
  if (key == null) throw new Error('Expected a persisted draft key')
  localStorage.setItem(key, '{')

  expect(() => createScopedDraftStore({ storageScope })).not.toThrow()
  expect(createScopedDraftStore({ storageScope }).exportInputs()).toEqual({})
})

it('publishes a complete tab handoff after every restored scope is installed', () => {
  const store = createScopedDraftStore()
  store.write('blank:0', 'Old first')
  store.write('blank:1', 'Old second')
  let observed: Record<string, string> | null = null
  store.subscribe('blank:0', () => {
    observed = store.exportInputs()
  })

  store.restore({ 'blank:0': 'New first', 'blank:1': 'New second' })

  expect(observed).toEqual({ 'blank:0': 'New first', 'blank:1': 'New second' })
})

it('flushes localStorage once during multi-scope restore and replace without resetting revisions', () => {
  const storageScope = 'account:one:tab:batch'
  const store = createScopedDraftStore({ storageScope })
  for (let i = 0; i < 40; i++) store.write(`scope:${i}`, `draft-${i}`)
  store.flush()

  const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
  const removeItemSpy = vi.spyOn(Storage.prototype, 'removeItem')

  // Replacing all 40 scopes in restore must flush localStorage at most once (not O(K) per cleared scope)
  store.restore({ 'scope:fresh': 'Fresh' })
  expect(setItemSpy).toHaveBeenCalledTimes(1)
  expect(removeItemSpy).toHaveBeenCalledTimes(0)

  // Clearing via replace('') must flush once (not twice) and preserve monotonic revision/replacement
  setItemSpy.mockClear()
  removeItemSpy.mockClear()
  const beforeClear = store.read('scope:fresh')
  store.replace('scope:fresh', '')
  expect(removeItemSpy).toHaveBeenCalledTimes(1)
  expect(setItemSpy).toHaveBeenCalledTimes(0)
  expect(store.read('scope:fresh')).toEqual({
    value: '',
    revision: beforeClear.revision + 1,
    replacement: beforeClear.replacement + 1,
  })
})

it('preserves monotonic revisions across clear, unsubscribe, and re-edit during async submit', () => {
  const store = createScopedDraftStore()
  const scope = 'runtime:device-1:task-1'
  const unsubscribe = store.subscribe(scope, () => {})

  // User types initial draft and submits; submit clears the draft and captures clearedRevision
  store.write(scope, 'Original message')
  const submittedRevision = store.read(scope).revision
  store.replace(scope, '')
  const clearedRevision = store.read(scope).revision
  expect(clearedRevision).toBeGreaterThan(submittedRevision)

  // Composer unmounts (unsubscribes) while the async send is still in flight:
  // revision must NOT reset to 0 so failure recovery still sees the exact cleared revision.
  unsubscribe()
  expect(store.read(scope).revision).toBe(clearedRevision)

  // User returns and writes a new draft before the failed async send settles:
  // every subsequent edit must advance strictly past clearedRevision so old draft cannot overwrite it.
  store.write(scope, 'New draft')
  expect(store.read(scope).revision).toBeGreaterThan(clearedRevision)
  store.write(scope, 'New draft edited')
  expect(store.read(scope).revision).toBeGreaterThan(clearedRevision + 1)
  expect(store.read(scope).value).toBe('New draft edited')
})
