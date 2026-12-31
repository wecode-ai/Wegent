import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createScopedDraftStore } from './scopedDraftStore'

beforeEach(() => localStorage.clear())
afterEach(() => {
  vi.useRealTimers()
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

it('publishes draft presence edges during buffered edits without publishing the editor text', () => {
  const store = createScopedDraftStore()
  const changes: boolean[] = []
  const textChanged = vi.fn()
  store.subscribe('main', textChanged)
  const unsubscribe = store.subscribePresence('main', () => {
    changes.push(Boolean(store.read('main').value))
  })

  store.persistDraft('other', 'Another pane')
  store.persistDraft('main', 'H')
  store.persistDraft('main', 'Hi')
  store.write('main', 'Hi')
  store.persistDraft('main', '')
  expect(textChanged).not.toHaveBeenCalled()
  expect(changes).toEqual([true, false])

  store.replace('main', 'Example')
  store.persistDraft('main', '')
  unsubscribe()
  store.replace('main', 'Next draft')
  expect(changes).toEqual([true, false, true, false])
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
  const storageScope = 'account:one:tab:main'
  const store = createScopedDraftStore({ storageScope })
  store.write('blank:0', 'Old first')
  store.write('blank:1', 'Old second')
  store.write('blank:2', 'Removed')
  store.write('blank:3', 'Also removed')
  let observed: Record<string, string> | null = null
  store.subscribe('blank:0', () => {
    observed = store.exportInputs()
  })
  let persisted: Record<string, string> | null = null
  store.subscribePresence('blank:2', () => {
    persisted = createScopedDraftStore({ storageScope }).exportInputs()
  })

  const writes = vi.spyOn(Storage.prototype, 'setItem')
  try {
    store.restore({ 'blank:0': 'New first', 'blank:1': 'New second' })
    expect(writes).toHaveBeenCalledTimes(1)
  } finally {
    writes.mockRestore()
  }

  expect(observed).toEqual({ 'blank:0': 'New first', 'blank:1': 'New second' })
  expect(persisted).toEqual(observed)
})
