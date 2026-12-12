import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RendererStorageStore } from '../../electron/src/host/renderer-storage-store'

const mocks = vi.hoisted(() => ({
  invokeDesktopHost: vi.fn(),
  isElectronRuntime: vi.fn(),
}))

vi.mock('@/api/dsh/desktopHost', () => ({
  invokeDesktopHost: mocks.invokeDesktopHost,
}))
vi.mock('@/lib/runtime-environment', () => ({
  isElectronRuntime: mocks.isElectronRuntime,
}))

async function loadPersistence() {
  vi.resetModules()
  return import('./localStoragePersistence')
}

class BoundedStorage implements Storage {
  private entries = new Map<string, string>()

  constructor(private readonly quota: number) {}

  get length(): number {
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
  }

  getItem(key: string): string | null {
    return this.entries.get(key) ?? null
  }

  key(index: number): string | null {
    return [...this.entries.keys()][index] ?? null
  }

  removeItem(key: string): void {
    this.entries.delete(key)
  }

  setItem(key: string, value: string): void {
    let size = key.length + value.length
    for (const [existingKey, existingValue] of this.entries) {
      if (existingKey !== key) size += existingKey.length + existingValue.length
    }
    if (size > this.quota)
      throw new DOMException('Browser storage quota exceeded', 'QuotaExceededError')
    this.entries.set(key, value)
  }
}

describe('desktop localStorage persistence', () => {
  beforeEach(async () => {
    localStorage.clear()
    sessionStorage.clear()
    await new Promise(resolve => setTimeout(resolve, 0))
    mocks.invokeDesktopHost.mockReset()
    mocks.isElectronRuntime.mockReset()
  })

  it('does nothing outside Electron', async () => {
    mocks.isElectronRuntime.mockReturnValue(false)
    const { initializeDesktopLocalStoragePersistence } = await loadPersistence()

    await initializeDesktopLocalStoragePersistence()

    expect(mocks.invokeDesktopHost).not.toHaveBeenCalled()
  })

  it('seeds from the current origin and restores the durable snapshot before use', async () => {
    mocks.isElectronRuntime.mockReturnValue(true)
    localStorage.setItem('origin-only', 'stale')
    localStorage.setItem('shared', 'current')
    mocks.invokeDesktopHost.mockResolvedValueOnce({
      shared: 'durable',
      restored: 'value',
    })
    const { initializeDesktopLocalStoragePersistence } = await loadPersistence()

    await initializeDesktopLocalStoragePersistence()

    expect(mocks.invokeDesktopHost).toHaveBeenCalledWith('rendererStorage.initialize', {
      entries: {
        'origin-only': 'stale',
        shared: 'current',
      },
    })
    expect(localStorage).toHaveLength(2)
    expect(localStorage.getItem('origin-only')).toBeNull()
    expect(localStorage.getItem('restored')).toBe('value')
    expect(localStorage.getItem('shared')).toBe('durable')
  })

  it('persists set, remove, and clear operations without affecting sessionStorage', async () => {
    mocks.isElectronRuntime.mockReturnValue(true)
    mocks.invokeDesktopHost.mockResolvedValueOnce({})
    mocks.invokeDesktopHost.mockResolvedValue({ persisted: true })
    const { flushDesktopLocalStoragePersistence, initializeDesktopLocalStoragePersistence } =
      await loadPersistence()
    await initializeDesktopLocalStoragePersistence()

    localStorage.setItem('first', 'one')
    localStorage.removeItem('removed')
    sessionStorage.setItem('session', 'ignored')
    await flushDesktopLocalStoragePersistence()
    await vi.waitFor(() => {
      expect(mocks.invokeDesktopHost).toHaveBeenCalledWith('rendererStorage.update', {
        clear: false,
        changes: {
          first: 'one',
          removed: null,
        },
      })
    })

    localStorage.clear()
    localStorage.setItem('after-clear', 'value')
    await flushDesktopLocalStoragePersistence()
    await vi.waitFor(() => {
      expect(mocks.invokeDesktopHost).toHaveBeenCalledWith('rendererStorage.update', {
        clear: true,
        changes: {
          'after-clear': 'value',
        },
      })
    })
  })

  it('rejects flushes after a failed write and retries the complete update later', async () => {
    mocks.isElectronRuntime.mockReturnValue(true)
    const failure = new Error('disk unavailable')
    mocks.invokeDesktopHost
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(failure)
      .mockResolvedValue({ persisted: true })
    const { flushDesktopLocalStoragePersistence, initializeDesktopLocalStoragePersistence } =
      await loadPersistence()
    await initializeDesktopLocalStoragePersistence()

    localStorage.setItem('first', 'one')
    await expect(flushDesktopLocalStoragePersistence()).rejects.toBe(failure)

    localStorage.setItem('second', 'two')
    await expect(flushDesktopLocalStoragePersistence()).resolves.toBeUndefined()
    expect(mocks.invokeDesktopHost).toHaveBeenLastCalledWith('rendererStorage.update', {
      clear: false,
      changes: {
        first: 'one',
        second: 'two',
      },
    })
  })

  it('skips unchanged cache writes while retaining retries for an unchanged failed write', async () => {
    mocks.isElectronRuntime.mockReturnValue(true)
    mocks.invokeDesktopHost.mockResolvedValue({})
    const { initializeDesktopLocalStoragePersistence, flushDesktopLocalStoragePersistence } =
      await loadPersistence()
    await initializeDesktopLocalStoragePersistence()
    localStorage.setItem('pending-interactions', '[]')
    await flushDesktopLocalStoragePersistence()
    mocks.invokeDesktopHost.mockClear()
    localStorage.setItem('pending-interactions', '[]')
    await flushDesktopLocalStoragePersistence()
    expect(mocks.invokeDesktopHost).not.toHaveBeenCalled()

    mocks.invokeDesktopHost.mockRejectedValueOnce(new Error('disk unavailable'))
    localStorage.setItem('pending-interactions', '[1]')
    await expect(flushDesktopLocalStoragePersistence()).rejects.toThrow('disk unavailable')
    localStorage.setItem('pending-interactions', '[1]')
    await flushDesktopLocalStoragePersistence()
    expect(mocks.invokeDesktopHost).toHaveBeenCalledTimes(2)
  })

  it('persists a retained draft on flush after storage recovers without another edit', async () => {
    mocks.isElectronRuntime.mockReturnValue(true)
    const failure = new Error('storage path is a directory')
    mocks.invokeDesktopHost
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined)
    const { initializeDesktopLocalStoragePersistence, flushDesktopLocalStoragePersistence } =
      await loadPersistence()
    await initializeDesktopLocalStoragePersistence()

    localStorage.setItem('interaction-draft', 'retained reply')
    await expect(flushDesktopLocalStoragePersistence()).rejects.toBe(failure)
    await expect(flushDesktopLocalStoragePersistence()).rejects.toBe(failure)
    await expect(flushDesktopLocalStoragePersistence()).resolves.toBeUndefined()
    expect(mocks.invokeDesktopHost).toHaveBeenLastCalledWith('rendererStorage.update', {
      clear: false,
      changes: { 'interaction-draft': 'retained reply' },
    })
  })

  it('coalesces updates written across ticks while an earlier persistence RPC is in flight', async () => {
    mocks.isElectronRuntime.mockReturnValue(true)
    const firstWrite = Promise.withResolvers<void>()
    let updateCalls = 0
    mocks.invokeDesktopHost.mockImplementation(async (method: string) => {
      if (method === 'rendererStorage.initialize') return {}
      updateCalls += 1
      if (updateCalls === 1) await firstWrite.promise
      return { persisted: true }
    })
    const { initializeDesktopLocalStoragePersistence, flushDesktopLocalStoragePersistence } =
      await loadPersistence()
    await initializeDesktopLocalStoragePersistence()

    localStorage.setItem('project', '271269993')
    await vi.waitFor(() => expect(updateCalls).toBe(1))

    localStorage.setItem('other', 'a')
    await Promise.resolve()
    localStorage.setItem('project', 'none')
    await Promise.resolve()
    localStorage.setItem('other', 'b')

    firstWrite.resolve()
    await flushDesktopLocalStoragePersistence()

    const updatePayloads = mocks.invokeDesktopHost.mock.calls
      .filter(([method]) => method === 'rendererStorage.update')
      .map(([, params]) => params)
    expect(updatePayloads).toEqual([
      { clear: false, changes: { project: '271269993' } },
      { clear: false, changes: { other: 'b', project: 'none' } },
    ])
  })
})

describe('committed localStorage commands', () => {
  beforeEach(() => {
    mocks.invokeDesktopHost.mockReset()
    mocks.isElectronRuntime.mockReturnValue(true)
  })

  it('publishes a durable value only after acknowledgement and does not queue it twice', async () => {
    let commit!: () => void
    const acknowledged = new Promise<void>(resolve => {
      commit = resolve
    })
    mocks.invokeDesktopHost.mockImplementation(async (method: string) => {
      if (method === 'rendererStorage.initialize') return {}
      await acknowledged
      return { persisted: true }
    })
    const persistence = await loadPersistence()
    await persistence.initializeDesktopLocalStoragePersistence()
    const write = persistence.commitLocalStorageValue('archive', 'committed')
    await vi.waitFor(() =>
      expect(mocks.invokeDesktopHost).toHaveBeenCalledWith('rendererStorage.update', {
        clear: false,
        changes: { archive: 'committed' },
      })
    )
    expect(localStorage.getItem('archive')).toBeNull()
    commit()
    await write
    expect(localStorage.getItem('archive')).toBe('committed')
    await persistence.flushDesktopLocalStoragePersistence()
    expect(
      mocks.invokeDesktopHost.mock.calls.filter(([method]) => method === 'rendererStorage.update')
    ).toHaveLength(1)
  })

  it('drops the retired official catalog key while preserving the shared inventory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-renderer-storage-quota-'))
    const store = new RendererStorageStore(root)
    const browserStorage = new BoundedStorage(1000)
    const browser = vi.spyOn(window, 'localStorage', 'get').mockReturnValue(browserStorage)
    const persistence = await loadPersistence()
    const retiredKey = 'wework.plugins.openAiCatalog.v1'
    const inventoryKey = 'wework.plugins.inventory.v2'
    const inventory = 'b'.repeat(600)
    mocks.invokeDesktopHost.mockImplementation(async (method: string, params) => {
      if (method === 'rendererStorage.initialize') return store.initialize(params.entries)
      await store.update(params)
      return { persisted: true }
    })
    try {
      await store.initialize({ [retiredKey]: 'a'.repeat(600), [inventoryKey]: inventory })
      await persistence.initializeDesktopLocalStoragePersistence()
      browserStorage.setItem('appearance', 'dark')
      await persistence.flushDesktopLocalStoragePersistence()

      expect(browserStorage.getItem(inventoryKey)).toBe(inventory)
      expect(browserStorage.getItem(retiredKey)).toBeNull()
      expect(await store.read()).toEqual({ [inventoryKey]: inventory, appearance: 'dark' })
    } finally {
      browser.mockRestore()
      await store.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not publish or retry a failed command alongside a later successful command', async () => {
    const durable: Record<string, string> = {}
    mocks.invokeDesktopHost.mockImplementation(async (method: string, params) => {
      if (method === 'rendererStorage.initialize') return { ...durable }
      if (method === 'rendererStorage.readValue') return durable[params.key] ?? null
      if (params.changes.failed) throw new Error('Disk unavailable')
      Object.assign(durable, params.changes)
      return { persisted: true }
    })
    const persistence = await loadPersistence()
    await persistence.initializeDesktopLocalStoragePersistence()
    await expect(persistence.commitLocalStorageValue('failed', 'tentative')).rejects.toThrow(
      'Disk unavailable'
    )
    expect(localStorage.getItem('failed')).toBeNull()
    await persistence.commitLocalStorageValue('successful', 'committed')
    expect(durable).toEqual({ successful: 'committed' })
    expect(localStorage.getItem('failed')).toBeNull()
    expect(await persistence.readCommittedLocalStorageValue('successful')).toBe('committed')
  })

  it('reads another window’s durable value even when this window has stale cached history', async () => {
    mocks.invokeDesktopHost.mockResolvedValue('another-window')
    const persistence = await loadPersistence()
    expect(await persistence.readCommittedLocalStorageValue('archive')).toBe('another-window')
    expect(mocks.invokeDesktopHost).toHaveBeenCalledWith('rendererStorage.readValue', {
      key: 'archive',
    })
    mocks.invokeDesktopHost.mockRejectedValueOnce(new Error('Disk unreadable'))
    await expect(persistence.readCommittedLocalStorageValue('archive')).rejects.toThrow(
      'Disk unreadable'
    )
  })

  it('preserves the durable command result when browser-cache publication fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.invokeDesktopHost.mockResolvedValue({ persisted: true })
    const persistence = await loadPersistence()
    const set = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('Browser cache unavailable')
    })
    await expect(
      persistence.commitLocalStorageValue('archive', 'committed')
    ).resolves.toBeUndefined()
    expect(log).toHaveBeenCalledOnce()
    set.mockRestore()
    log.mockRestore()
  })

  it('preserves chronological order across commit barriers when clear arrives while an earlier write is in flight', async () => {
    const firstWrite = Promise.withResolvers<void>()
    const durable: Record<string, string> = {}
    const updatePayloads: Array<{ clear: boolean; changes: Record<string, string | null> }> = []
    mocks.invokeDesktopHost.mockImplementation(async (method: string, params) => {
      if (method === 'rendererStorage.initialize') return { ...durable }
      updatePayloads.push(params)
      if (updatePayloads.length === 1) await firstWrite.promise
      if (params.clear) {
        for (const key of Object.keys(durable)) delete durable[key]
      }
      for (const [key, value] of Object.entries(params.changes)) {
        if (value === null) delete durable[key]
        else durable[key] = value as string
      }
      return { persisted: true }
    })

    const persistence = await loadPersistence()
    await persistence.initializeDesktopLocalStoragePersistence()

    localStorage.setItem('initial', '1')
    await vi.waitFor(() => expect(updatePayloads).toHaveLength(1))

    // Queue a pre-commit change, then a durable commit, then a clear + post-clear write
    // all while the first write is still awaiting IPC.
    localStorage.setItem('preCommit', 'before')
    const commitPromise = persistence.commitLocalStorageValue('committedKey', 'committedValue')
    localStorage.clear()
    localStorage.setItem('afterClear', 'final')

    firstWrite.resolve()
    await commitPromise
    await persistence.flushDesktopLocalStoragePersistence()

    expect(updatePayloads).toEqual([
      { clear: false, changes: { initial: '1' } },
      { clear: false, changes: { preCommit: 'before' } },
      { clear: false, changes: { committedKey: 'committedValue' } },
      { clear: true, changes: { afterClear: 'final' } },
    ])
    expect(durable).toEqual({ afterClear: 'final' })
    expect(localStorage.getItem('committedKey')).toBeNull()
    expect(localStorage.getItem('afterClear')).toBe('final')
  })

  it('settles queued commits behind a failing batch and preserves browser cache on back-to-back commits', async () => {
    const firstWrite = Promise.withResolvers<void>()
    const durable: Record<string, string> = {}
    const updatePayloads: Array<{ clear: boolean; changes: Record<string, string | null> }> = []
    mocks.invokeDesktopHost.mockImplementation(async (method: string, params) => {
      if (method === 'rendererStorage.initialize') return { ...durable }
      updatePayloads.push(params)
      if (updatePayloads.length === 1) {
        await firstWrite.promise
        throw new Error('transient batch failure')
      }
      if (params.changes.sameKey === 'v2') {
        throw new Error('second commit rejected')
      }
      if (params.clear) {
        for (const key of Object.keys(durable)) delete durable[key]
      }
      for (const [key, value] of Object.entries(params.changes)) {
        if (value === null) delete durable[key]
        else durable[key] = value as string
      }
      return { persisted: true }
    })

    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const persistence = await loadPersistence()
      await persistence.initializeDesktopLocalStoragePersistence()

      // First batch starts in flight; queue a second batch and two commits behind it.
      localStorage.setItem('a', '1')
      await vi.waitFor(() => expect(updatePayloads).toHaveLength(1))

      localStorage.setItem('b', '2')
      const commit1 = persistence.commitLocalStorageValue('sameKey', 'v1')
      const commit2 = persistence.commitLocalStorageValue('sameKey', 'v2')

      firstWrite.resolve()
      await expect(commit1).resolves.toBeUndefined()
      await expect(commit2).rejects.toThrow('second commit rejected')

      // commit1 folded failed batch1 + batch2 in order and published 'v1' to browser cache
      // even though commit2 was queued behind it and later rejected.
      expect(durable).toEqual({ a: '1', b: '2', sameKey: 'v1' })
      expect(localStorage.getItem('sameKey')).toBe('v1')
    } finally {
      log.mockRestore()
    }
  })

  it('keeps an explicit same-value setItem queued after an in-flight commit for the same key', async () => {
    const commitGate = Promise.withResolvers<void>()
    const durable: Record<string, string> = { k: 'old' }
    let commitStarted = false
    mocks.invokeDesktopHost.mockImplementation(async (method: string, params) => {
      if (method === 'rendererStorage.initialize') return { ...durable }
      if (params.changes.k === 'new') {
        commitStarted = true
        await commitGate.promise
      }
      for (const [key, value] of Object.entries(params.changes)) {
        if (value === null) delete durable[key]
        else durable[key] = value as string
      }
      return { persisted: true }
    })

    const persistence = await loadPersistence()
    await persistence.initializeDesktopLocalStoragePersistence()
    expect(localStorage.getItem('k')).toBe('old')

    const commitPromise = persistence.commitLocalStorageValue('k', 'new')
    await vi.waitFor(() => expect(commitStarted).toBe(true))

    // Resetting k back to 'old' while commit('k', 'new') is still in flight must NOT be dropped.
    localStorage.setItem('k', 'old')

    commitGate.resolve()
    await commitPromise
    await persistence.flushDesktopLocalStoragePersistence()

    expect(durable).toEqual({ k: 'old' })
    expect(localStorage.getItem('k')).toBe('old')
  })

  it('bounds flush and committed reads to writes already queued when called', async () => {
    const firstWrite = Promise.withResolvers<void>()
    const secondWrite = Promise.withResolvers<void>()
    const durable: Record<string, string> = {}
    let updateCount = 0
    mocks.invokeDesktopHost.mockImplementation(async (method: string, params) => {
      if (method === 'rendererStorage.initialize') return { ...durable }
      if (method === 'rendererStorage.readValue') return durable[params.key] ?? null
      updateCount += 1
      if (updateCount === 1) await firstWrite.promise
      if (updateCount === 2) await secondWrite.promise
      for (const [key, value] of Object.entries(params.changes)) {
        if (value === null) delete durable[key]
        else durable[key] = value as string
      }
      return { persisted: true }
    })

    const persistence = await loadPersistence()
    await persistence.initializeDesktopLocalStoragePersistence()

    localStorage.setItem('before', 'v1')
    await vi.waitFor(() => expect(updateCount).toBe(1))

    // Capture barriers while only the first write is queued/in-flight.
    const flushPromise = persistence.flushDesktopLocalStoragePersistence()
    const readPromise = persistence.readCommittedLocalStorageValue('before')

    // Queue a newer write whose RPC remains blocked.
    localStorage.setItem('after', 'v2')

    // Releasing only the first write must unblock both barriers immediately.
    firstWrite.resolve()
    await expect(flushPromise).resolves.toBeUndefined()
    await expect(readPromise).resolves.toBe('v1')
    expect(updateCount).toBe(2)

    secondWrite.resolve()
    await persistence.flushDesktopLocalStoragePersistence()
    expect(durable).toEqual({ before: 'v1', after: 'v2' })
  })

  it('preserves FIFO ordering and key-indexed superseding across a large queued commit backlog', async () => {
    const gate = Promise.withResolvers<void>()
    const durable: Record<string, string> = {}
    let started = false
    mocks.invokeDesktopHost.mockImplementation(async (method: string, params) => {
      if (method === 'rendererStorage.initialize') return { ...durable }
      if (!started) {
        started = true
        await gate.promise
      }
      if (params.clear) {
        for (const key of Object.keys(durable)) delete durable[key]
      }
      for (const [key, value] of Object.entries(params.changes)) {
        if (value === null) delete durable[key]
        else durable[key] = value as string
      }
      return { persisted: true }
    })

    const persistence = await loadPersistence()
    await persistence.initializeDesktopLocalStoragePersistence()

    const commits: Promise<void>[] = []
    for (let i = 0; i < 150; i += 1) {
      commits.push(persistence.commitLocalStorageValue(`k-${i}`, `v-${i}`))
    }
    localStorage.setItem('k-0', 'browser-override')
    await vi.waitFor(() => expect(started).toBe(true))

    gate.resolve()
    await Promise.all(commits)
    await persistence.flushDesktopLocalStoragePersistence()

    expect(durable['k-0']).toBe('browser-override')
    expect(localStorage.getItem('k-0')).toBe('browser-override')
    expect(durable['k-149']).toBe('v-149')
    expect(localStorage.getItem('k-149')).toBe('v-149')
  })

  it('seals open batches at call time and reads the host snapshot at its exact FIFO boundary', async () => {
    const firstWrite = Promise.withResolvers<void>()
    const thirdWrite = Promise.withResolvers<void>()
    const durable: Record<string, string> = {}
    const events: string[] = []
    let updateCount = 0
    mocks.invokeDesktopHost.mockImplementation(async (method: string, params) => {
      if (method === 'rendererStorage.initialize') return { ...durable }
      if (method === 'rendererStorage.readValue') {
        events.push(`read:${durable.target ?? 'null'}`)
        return durable[params.key] ?? null
      }
      updateCount += 1
      events.push(`update#${updateCount}:${JSON.stringify(params.changes)}`)
      if (updateCount === 1) await firstWrite.promise
      if (updateCount === 3) await thirdWrite.promise
      for (const [key, value] of Object.entries(params.changes)) {
        if (value === null) delete durable[key]
        else durable[key] = value as string
      }
      return { persisted: true }
    })

    const persistence = await loadPersistence()
    await persistence.initializeDesktopLocalStoragePersistence()
    events.length = 0

    localStorage.setItem('inflight', '0')
    await vi.waitFor(() => expect(updateCount).toBe(1))

    // Queue an unsealed batch, capture flush + read barriers, then write to the same key afterward.
    localStorage.setItem('target', 'v1')
    const flushPromise = persistence.flushDesktopLocalStoragePersistence()
    const readPromise = persistence.readCommittedLocalStorageValue('target')
    localStorage.setItem('target', 'v2')

    // Releasing only the first write must flush v1 and serve read('target') === 'v1'
    // BEFORE the later update('target', 'v2') even resolves.
    firstWrite.resolve()
    await expect(flushPromise).resolves.toBeUndefined()
    await expect(readPromise).resolves.toBe('v1')
    expect(events.slice(0, 3)).toEqual([
      'update#1:{"inflight":"0"}',
      'update#2:{"target":"v1"}',
      'read:v1',
    ])

    thirdWrite.resolve()
    await persistence.flushDesktopLocalStoragePersistence()
    expect(durable).toEqual({ inflight: '0', target: 'v2' })
  })

  it('does not re-send the backlog for every failing interleaved commit during persistent host errors', async () => {
    const firstWrite = Promise.withResolvers<void>()
    const durable: Record<string, string> = {}
    let failWrites = true
    let updateCalls = 0
    mocks.invokeDesktopHost.mockImplementation(async (method: string, params) => {
      if (method === 'rendererStorage.initialize') return { ...durable }
      updateCalls += 1
      if (updateCalls === 1) await firstWrite.promise
      if (failWrites) throw new Error('disk full')
      for (const [key, value] of Object.entries(params.changes)) {
        if (value === null) delete durable[key]
        else durable[key] = value as string
      }
      return { persisted: true }
    })

    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const persistence = await loadPersistence()
      await persistence.initializeDesktopLocalStoragePersistence()

      localStorage.setItem('b-0', '0')
      await vi.waitFor(() => expect(updateCalls).toBe(1))

      // Queue 50 interleaved batches + commits behind the failing in-flight write.
      const commits: Promise<void>[] = []
      for (let i = 1; i <= 50; i += 1) {
        localStorage.setItem(`b-${i}`, String(i))
        commits.push(persistence.commitLocalStorageValue(`c-${i}`, `v-${i}`))
      }

      firstWrite.resolve()
      const results = await Promise.allSettled(commits)
      expect(results.every(result => result.status === 'rejected')).toBe(true)
      // At most the initial failing batch + 1 retry commit probe; never 50+ backlog resends.
      expect(updateCalls).toBeLessThanOrEqual(2)

      // Once the host recovers, a subsequent flush persists the full folded batch backlog in one write.
      failWrites = false
      await expect(persistence.flushDesktopLocalStoragePersistence()).resolves.toBeUndefined()
      expect(durable['b-0']).toBe('0')
      expect(durable['b-50']).toBe('50')
      expect(durable['c-1']).toBeUndefined()
    } finally {
      log.mockRestore()
    }
  })

  it('waits for an in-flight read-triggered retry instead of rejecting flush with stale failure', async () => {
    const retryGate = Promise.withResolvers<void>()
    const durable: Record<string, string> = {}
    let updateCalls = 0
    mocks.invokeDesktopHost.mockImplementation(async (method: string, params) => {
      if (method === 'rendererStorage.initialize') return { ...durable }
      if (method === 'rendererStorage.readValue') return durable[params.key] ?? null
      updateCalls += 1
      if (updateCalls === 1) throw new Error('disk temporarily unavailable')
      if (updateCalls === 2) await retryGate.promise
      for (const [key, value] of Object.entries(params.changes)) {
        if (value === null) delete durable[key]
        else durable[key] = value as string
      }
      return { persisted: true }
    })

    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const persistence = await loadPersistence()
      await persistence.initializeDesktopLocalStoragePersistence()

      localStorage.setItem('recovered', 'yes')
      await expect(persistence.flushDesktopLocalStoragePersistence()).rejects.toThrow(
        'disk temporarily unavailable'
      )

      // Host has recovered: a committed read triggers retrying the retained update.
      const readPromise = persistence.readCommittedLocalStorageValue('recovered')
      await vi.waitFor(() => expect(updateCalls).toBe(2))

      // A concurrent flush arriving while the retry is in flight must wait for it and resolve.
      const flushPromise = persistence.flushDesktopLocalStoragePersistence()
      retryGate.resolve()
      await expect(flushPromise).resolves.toBeUndefined()
      await expect(readPromise).resolves.toBe('yes')
    } finally {
      log.mockRestore()
    }
  })
})
