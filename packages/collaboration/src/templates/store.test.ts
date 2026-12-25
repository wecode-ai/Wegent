import { describe, expect, it, vi } from 'vitest'
import { CollaborationTemplateStore, browserTemplatePersistence } from './store'
import { builtinCollaborationTemplates } from './builtins'
import { bindTemplate, importTemplate } from './document'
import { observeLegacyWrite } from './templatePersistence'
import { verifyTemplateConfirmation } from './templateRepairTracking'
import {
  draftRecord,
  openTemplateStore,
  persistence,
  personal,
  remote,
  repairRecords,
  startFirstUpload,
  startTemplateRepair,
  templateStorage,
} from './templateStoreFixtures'
import { templateIdentity, type CollaborationTemplateRemote, type TemplateRecord } from './types'

describe('scoped template store', () => {
  it('retries only the requested draft and leaves other offline copies pending', async () => {
    const storage = templateStorage()
    const offline = openTemplateStore(storage)
    const first = await offline.save(personal('first'), 7)
    const other = await offline.save(personal('other'), 7)
    const online = openTemplateStore(storage, remote())
    await online.synchronize(templateIdentity(first))
    expect(online.getRecord(templateIdentity(first))?.pendingSync).toBe(false)
    expect(online.getRecord(templateIdentity(other))?.pendingSync).toBe(true)
    expect(online.getSyncState().canSynchronize).toBe(true)
  })

  it('retains the entire v1 library if quota runs out midway through migration', async () => {
    const storage = templateStorage()
    const scope = 'backend:7'
    const cache = browserTemplatePersistence(scope, storage)
    const previous = ['first', 'second'].map(draftRecord)
    await cache.write(previous)
    const store = new CollaborationTemplateStore({ scope, ownerId: 7, persistence: cache })
    const setItem = storage.setItem
    vi.spyOn(storage, 'setItem')
      .mockImplementationOnce(setItem)
      .mockImplementationOnce(() => {
        throw new Error('quota exceeded')
      })
    await expect(store.save(personal(), 7)).rejects.toThrow('quota exceeded')
    expect(storage.length).toBe(1)
    expect(await browserTemplatePersistence(scope, storage).read()).toEqual(previous)
    const saved = await store.save(personal(), 7)
    expect(await browserTemplatePersistence(scope, storage).read()).toEqual([...previous, saved])
  })

  it('repairs a synced v1 rule without needing space for a second copy of the project', async () => {
    const storage = templateStorage()
    const scope = 'backend:7'
    const cache = browserTemplatePersistence(scope, storage)
    const document = personal()
    const project = document.spec.resources.collaboration.project
    project.description = 'Music "workshop" 🎻'.repeat(300)
    document.spec.description = project.description
    project.taskAssignment!.tags = [' rehearsal']
    const old = { ...draftRecord('legacy'), id: 42, revision: '0', pendingSync: false, document }
    await cache.write([old])
    const write = storage.setItem
    storage.setItem = (key, value) => {
      if (value.length >= project.description.length)
        throw new DOMException('Full', 'QuotaExceededError')
      return write(key, value)
    }
    const store = new CollaborationTemplateStore({
      scope,
      ownerId: 7,
      persistence: cache,
      remote: remote(),
    })
    await store.load()
    const original = store.getRecord(templateIdentity(old))!
    const corrected = structuredClone(document)
    corrected.spec.version = '2.0.1'
    corrected.spec.resources.collaboration.project.taskAssignment!.tags = ['rehearsal']
    const saved = await store.save(corrected, 7, original, original)
    expect(saved).toMatchObject({ id: 42, revision: '1', pendingSync: false, document: corrected })
    expect(await browserTemplatePersistence(scope, storage).read()).toEqual([saved])
  })

  it('keeps the newest downloaded revision of the same repaired template across a v1 rewrite', async () => {
    const storage = templateStorage()
    const scope = 'backend:7'
    const cache = browserTemplatePersistence(scope, storage)
    const old = { ...draftRecord('choir'), id: 42, revision: '2', pendingSync: false }
    await cache.write([old])
    const key = storage.key(0)!
    const [previous] = await cache.read(7)
    const updated = {
      ...old,
      revision: '9007199254740993',
      document: structuredClone(old.document),
    }
    updated.document.spec.version = '2.0.0'
    await cache.commit!({ identity: templateIdentity(old), previous, next: updated })
    const stale = { ...old, revision: '9007199254740992' }
    const newer = { ...old, revision: '9007199254740994' }
    const recreated = { ...old, id: 43, revision: '1' }
    for (const other of [stale, newer, recreated]) {
      storage.setItem(key, JSON.stringify([other]))
      expect(cache.isCurrent!(templateIdentity(old), updated)).toBe(other === stale)
      const reopened = browserTemplatePersistence(scope, storage)
      expect(await reopened.read(7)).toEqual([other === stale ? updated : other])
    }
    // A validation failure belongs only to the receipt that was read. A v1
    // writer can replace its source while the account lock is released.
    await cache.write([old])
    await cache.commit!({ identity: templateIdentity(old), previous: old, next: updated })
    const reading = browserTemplatePersistence(scope, storage)
    const snapshot = await reading.read(7, () => {
      storage.setItem(key, JSON.stringify([newer]))
      throw new Error('superseded receipt')
    })
    expect(snapshot).toEqual([newer])
    expect(await reading.read(7)).toEqual([newer])
  })

  it('keeps a pending repair when an older window replaces or removes its source', async () => {
    const storage = templateStorage()
    const scope = 'backend:7'
    const cache = browserTemplatePersistence(scope, storage)
    const old = { ...draftRecord('club'), id: 42, revision: '2', pendingSync: false }
    const identity = templateIdentity(old)
    old.document.spec.resources.collaboration.project.taskAssignment!.tags = [' old']
    await cache.write([old])
    const key = storage.key(0)!
    const store = new CollaborationTemplateStore({ scope, ownerId: 7, persistence: cache })
    await store.load()
    const original = store.getRecord(identity)!
    const corrected = structuredClone(old.document)
    corrected.spec.version = '2.0.0'
    corrected.spec.resources.collaboration.project.taskAssignment!.tags = ['rehearsal']
    storage.setItem(key, JSON.stringify([draftRecord('club')]))
    await expect(store.save(corrected, 7, original, original)).rejects.toThrow(
      'pending_template_conflict'
    )
    storage.setItem(key, JSON.stringify([old]))
    const saved = await store.save(corrected, 7, original, original)
    expect(saved.pendingSync).toBe(true)
    for (const other of [[{ ...old, revision: '4' }], []]) {
      storage.setItem(key, JSON.stringify(other))
      const reopened = browserTemplatePersistence(scope, storage)
      expect(await reopened.read(7)).toEqual([saved])
      expect(reopened.isCurrent!(identity, saved)).toBe(true)
    }
    // A failed replay must retain its body even when v1 downloaded the same document.
    const confirmed = { ...saved, pendingSync: false, revision: '3' }
    storage.setItem(key, JSON.stringify([confirmed]))
    const [retry] = await cache.read(7)
    const failed = { ...retry, syncError: 'sync_failed' }
    await cache.commit!({ identity, previous: retry, next: failed })
    // A concurrent account binding invalidates the detached receipt's inferred owner.
    const unbound = browserTemplatePersistence(scope, storage)
    const [selected] = await unbound.read()
    storage.setItem(key, '[]')
    let binding: Promise<void> | undefined
    const unscoped = unbound.read(undefined, () => {
      binding ??= expect(unbound.read(8)).rejects.toThrow('invalid_template_cache')
    })
    await expect(unscoped).rejects.toThrow('invalid_template_cache')
    await binding
    await expect(unbound.read(8)).rejects.toThrow('invalid_template_cache')
    expect(() => unbound.isCurrent!(identity, selected)).toThrow('invalid_template_cache')
    const absent = browserTemplatePersistence(scope, storage)
    const [pending] = await absent.read(7)
    expect(pending).toEqual(failed)
    await absent.commit!({ identity, previous: pending, next: confirmed })
    const replacement = { ...old, id: 43, revision: '1' }
    storage.setItem(key, JSON.stringify([replacement]))
    expect(await browserTemplatePersistence(scope, storage).read(7)).toEqual([replacement])
  })

  it.each(['during PUT', 'during overlapping PUTs', 'after PUT'])(
    'retires a confirmation when v1 downloads and deletes a newer revision between reads (%s)',
    async timing => {
      const storage = templateStorage()
      const cache = browserTemplatePersistence('backend:7', storage)
      const { old, draft, saved: next } = repairRecords()
      await cache.write([old])
      const key = storage.key(0)!
      const [previous] = await cache.read(7)
      const identity = templateIdentity(old)
      await cache.commit!({ identity, previous, next: draft })
      storage.setItem(key, '[]')
      if (timing !== 'after PUT') {
        await observeLegacyWrite(key, storage, JSON.stringify([next]))
        if (timing === 'during overlapping PUTs') {
          const other = browserTemplatePersistence('backend:7', storage)
          const [pending] = await other.read(7)
          const failed = { ...pending, syncError: 'sync_failed' }
          await other.commit!({ identity, previous: pending, next: failed })
          expect(await other.read(7)).toEqual([failed])
        }
        await expect(cache.commit!({ identity, previous: draft, next })).rejects.toThrow(
          'pending_template_conflict'
        )
      } else {
        await cache.commit!({ identity, previous: draft, next })
        await observeLegacyWrite(key, storage, JSON.stringify([old]))
        expect(await cache.read(7)).toEqual([next])
        await observeLegacyWrite(key, storage, JSON.stringify([{ ...old, revision: '4' }]))
      }
      expect(await cache.read(7)).toEqual([])
    }
  )

  it.each([
    ['dropped', 404],
    ['dropped', 503],
    ['dropped', 200],
    ['restored', 404],
    ['late event', 404],
    ['late event', 200],
    ['late event', 503],
    ['overlapping removals', 200],
  ] as const)('checks a repair after a v1 rewrite (%s, GET %i)', async (mode, status) => {
    const { storage, backend, store, draft, saved, identity, key, original } =
      await startTemplateRepair()
    const notify = () => observeLegacyWrite(key, storage, '[]', original)
    vi.mocked(backend.save).mockImplementationOnce(async () => {
      storage.setItem(key, '[]')
      if (mode === 'restored') await notify()
      if (mode === 'restored' || mode === 'late event') storage.setItem(key, original)
      return saved
    })
    if (status === 200) vi.mocked(backend.get).mockResolvedValue(saved)
    else vi.mocked(backend.get).mockRejectedValue({ status })
    if (mode === 'overlapping removals')
      vi.mocked(backend.get).mockImplementationOnce(async () => {
        // Another window's writes are durable before either storage notification.
        const other = browserTemplatePersistence(store.library.scope, { ...storage })
        await other.markDeleted!(43)
        await other.markDeleted!(44)
        return saved
      })
    await store.synchronize()
    if (mode === 'late event') await notify()
    if (mode === 'late event' && status !== 404) {
      vi.mocked(backend.get).mockRejectedValue({ status: 404 })
      const reopened = openTemplateStore(storage, backend)
      if (status === 200) {
        expect(store.getRecord(identity)).toEqual(saved)
        await observeLegacyWrite(key, storage, original, '[]')
        await notify()
        await reopened.load()
      } else {
        expect(store.getSnapshot()).toMatchObject({ error: 'syncFailed', canSynchronize: true })
        const pending = store.getRecord(identity)!
        expect(pending).toEqual({ ...saved, syncError: 'sync_failed' })
        expect(() => store.assertCurrent(pending)).toThrow('pending_template_conflict')
        await Promise.all([store.synchronize(), reopened.synchronize()])
      }
      expect(backend.get).toHaveBeenCalledTimes(2)
      expect(backend.save).toHaveBeenCalledOnce()
      expect(await reopened.library.persistence.read(7)).toEqual([])
      expect(store.getRecord(identity)).toBeUndefined()
      expect(reopened.getRecord(identity)).toBeUndefined()
      return
    }
    expect(backend.save).toHaveBeenCalledOnce()
    expect(backend.get).toHaveBeenCalledTimes(mode === 'overlapping removals' ? 2 : 1)
    const expected =
      status === 404 ? [] : [status === 200 ? saved : { ...draft, syncError: 'sync_failed' }]
    expect(store.getRecord(identity)).toEqual(expected[0])
    expect(await openTemplateStore(storage).library.persistence.read(7)).toEqual(expected)
  })

  it('serializes queued confirmations per account and shares the same revision', async () => {
    let active = 0
    const check = async () => {
      expect(++active).toBe(1)
      await Promise.resolve()
      active--
    }
    const run = (id: number) => verifyTemplateConfirmation('account', String(id), id, '3', check)
    expect(await Promise.all([run(1), run(2), run(1)])).toEqual([true, true, false])
  })

  it('merges a late v1 snapshot without resurrecting deletions or losing newer drafts', async () => {
    const storage = templateStorage()
    const open = () => openTemplateStore(storage)
    const current = open()
    const [removed, kept, late] = ['removed', 'kept', 'late'].map(draftRecord)
    await current.library.persistence.write([removed, kept])
    const legacyKey = storage.key(0)!
    await current.delete(removed)
    const fresh = await current.save(personal('fresh'), 7)
    storage.setItem(legacyKey, JSON.stringify([removed, kept, late]))
    const reopened = open()
    expect(await reopened.library.persistence.read()).toEqual([kept, fresh, late])
    const next = await reopened.save(personal('next'), 7)
    expect(await open().library.persistence.read()).toEqual([kept, fresh, late, next])
  })

  it('removes a full-cache entry without needing extra quota and keeps the moved row editable', async () => {
    const storage = templateStorage()
    const scope = 'backend:7'
    const cache = browserTemplatePersistence(scope, storage)
    const store = new CollaborationTemplateStore({ scope, ownerId: 7, persistence: cache })
    const rows = Array.from({ length: 65 }, (_, index) =>
      draftRecord(`row-${String(index).padStart(2, '0')}`)
    )
    await cache.write(rows)
    await store.load()
    await cache.prepare!()
    const setItem = storage.setItem
    vi.spyOn(storage, 'setItem').mockImplementation((key, value) => {
      if (value.length > (storage.getItem(key)?.length ?? 0)) throw new Error('quota exceeded')
      return setItem(key, value)
    })
    await store.delete(rows[0])
    await store.delete(rows.at(-1)!)
    expect(await browserTemplatePersistence(scope, storage).read()).toEqual(rows.slice(1, -1))
  })

  it.each(['same', 'already missing', 'unrelated'])(
    'checks a delayed download after deletion of the %s template',
    async target => {
      const storage = templateStorage()
      const backend = remote()
      const open = () => openTemplateStore(storage, backend)
      const record: TemplateRecord = {
        id: 42,
        ownerId: 7,
        document: personal(),
        revision: '1',
        source: 'personal',
      }
      let release!: () => void
      vi.mocked(backend.get).mockImplementationOnce(async () => {
        await new Promise<void>(resolve => {
          release = resolve
        })
        return record
      })
      const first = open()
      const request = first.download(42)
      await vi.waitFor(() => expect(backend.get).toHaveBeenCalledOnce())
      if (target === 'already missing') {
        await open().confirmCloudRemoval(templateIdentity(record), 42)
        expect(backend.delete).not.toHaveBeenCalled()
      } else {
        await open().delete(
          target === 'same' ? record : { ...record, id: 43, document: personal('other') }
        )
      }
      release()
      if (target !== 'unrelated') {
        await expect(request).rejects.toThrow('pending_template_conflict')
        expect(await open().library.persistence.read()).toEqual([])
      } else {
        await expect(request).resolves.toMatchObject(record)
        expect(await open().library.persistence.read()).toHaveLength(1)
      }
      expect(backend.get).toHaveBeenCalledOnce()
    }
  )

  it.each([true, false])(
    'deletes a pending upload only through the requesting window (connected %s)',
    async connected => {
      const { open, backend, request, release } = await startFirstUpload()
      const other = remote()
      const deleting = open(connected ? other : undefined)
      await deleting.load()
      const draft = deleting.getSnapshot().records.find(row => row.pendingSync)!
      const removal = deleting.delete(draft)
      expect(await deleting.library.persistence.read()).toEqual([draft])
      release()
      await request
      if (connected) {
        await removal
        expect(other.delete).toHaveBeenCalledWith(42, '1')
        expect(await deleting.library.persistence.read()).toEqual([])
      } else {
        await expect(removal).rejects.toThrow('connection_required')
        expect(await deleting.library.persistence.read()).toMatchObject([
          { id: 42, pendingSync: false },
        ])
      }
      expect(backend.delete).not.toHaveBeenCalled()
    }
  )

  it.each(['response', 'storage'])(
    'keeps the retry identity when the first upload loses its %s acknowledgement',
    async failure => {
      const storage = templateStorage()
      const backend = remote()
      const open = () => openTemplateStore(storage, backend)
      const put = storage.setItem
      if (failure === 'response')
        vi.mocked(backend.save).mockRejectedValueOnce(new Error('timeout'))
      else
        vi.spyOn(storage, 'setItem').mockImplementation((key, raw) => {
          if (key.endsWith(':7:default:personal-template') && JSON.parse(raw).record.id === 42)
            throw new DOMException('Full', 'QuotaExceededError')
          return put(key, raw)
        })
      const first = open()
      const draft = await first.save(personal(), 7)
      expect(backend.save).toHaveBeenCalledOnce()
      expect(draft).toMatchObject({ id: null, pendingSync: true })
      expect(first.getSnapshot().error).toBe(
        failure === 'response' ? 'syncFailed' : 'syncStorageFailed'
      )
      storage.setItem = put
      const next = open()
      await next.load()
      const saved = next.getRecord(templateIdentity(draft))!
      await expect(next.delete(saved)).rejects.toThrow('template_upload_unconfirmed')
      expect(await next.library.persistence.read()).toEqual([saved])
      await next.synchronize()
      const attempts = vi.mocked(backend.save).mock.calls.map(call => call[2])
      expect(attempts).toEqual([{ creationId: expect.any(String) }, attempts[0]])
      await next.delete(next.getRecord(templateIdentity(saved))!)
      expect(backend.delete).toHaveBeenCalledWith(42, '1')
      expect(await next.library.persistence.read()).toEqual([])
    }
  )

  it('does not acknowledge a deleted draft recreated with the same name and content', async () => {
    const { open, offline, draft, backend, online, request, release } = await startFirstUpload()
    const creation = vi.mocked(backend.save).mock.calls[0][2]
    expect(creation).toEqual({ creationId: expect.any(String) })
    // Simulate a writer outside the transfer lock. The original acknowledgement
    // must still fail the on-disk generation check.
    await offline.library.persistence.commit!({
      identity: templateIdentity(draft),
      previous: draft,
    })
    const recreated = await open().save(personal(), 7)
    release()
    await request
    expect(await open().library.persistence.read()).toEqual([recreated])
    expect(online.getSnapshot().records).toContainEqual(recreated)
    expect(backend.save).toHaveBeenCalledOnce()
    await offline.refresh()
    await expect(offline.delete(draft)).rejects.toThrow('pending_template_conflict')
    expect(await open().library.persistence.read()).toEqual([recreated])
    const next = remote()
    vi.mocked(next.save).mockRejectedValueOnce(new Error('offline'))
    await open(next).synchronize()
    await open(next).synchronize()
    const attempts = vi.mocked(next.save).mock.calls.map(call => call[2])
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).toEqual({ creationId: expect.any(String) })
    expect(attempts[1]).toEqual(attempts[0])
    expect(attempts[0]).not.toEqual(creation)
  })

  async function refreshSelection(state: 'synced' | 'conflict') {
    const scope = 'backend:7'
    const cache = browserTemplatePersistence(scope, templateStorage())
    const backend = remote()
    if (state === 'conflict') vi.mocked(backend.save).mockRejectedValue(new Error('HTTP 409'))
    const store = new CollaborationTemplateStore({
      scope,
      ownerId: 7,
      persistence: cache,
      remote: backend,
    })
    const cached = await store.save(personal(), 7)
    const cloud: TemplateRecord = {
      id: 43,
      ownerId: 7,
      document: personal(),
      revision: '2',
      source: 'personal',
    }
    await store.refresh()
    return { store, backend, cache, cached, cloud }
  }

  it.each(['delete', '404', 'download'])(
    'handles %s for a replacement cloud id after refreshing an unchanged local copy',
    async action => {
      const { store, backend, cache, cached, cloud } = await refreshSelection('synced')
      const identity = templateIdentity(cached)
      if (action === 'download') {
        vi.mocked(backend.get).mockResolvedValue(cloud)
        await store.download(43, { record: cloud, cached })
        expect(await cache.read()).toEqual([{ ...cloud, pendingSync: false }])
        return
      }
      if (action === 'delete') {
        await store.delete(cloud, cached)
        expect(backend.delete).toHaveBeenCalledWith(43, '2')
      } else {
        await store.confirmCloudRemoval(identity, 43, cached)
        expect(backend.delete).not.toHaveBeenCalled()
      }
      expect(cache.deletionGeneration?.()).toBe('1:43')
      expect(store.getRecord(identity)).toBeUndefined()
      expect(await cache.read()).toEqual([])
    }
  )

  it('accepts a refreshed conflict selection but rejects an identical recreated draft', async () => {
    const { store, backend, cache, cached: draft, cloud } = await refreshSelection('conflict')
    await store.delete(cloud, draft)
    expect(backend.delete).toHaveBeenCalledWith(43, '2')
    expect(await cache.read()).toEqual([draft])
    await store.discardConflict(draft)
    expect(await cache.read()).toEqual([])

    const recreated = await store.save(personal(), 7)
    expect(recreated).toEqual(draft)
    await store.refresh()
    await expect(store.delete(cloud, draft)).rejects.toThrow('pending_template_conflict')
    await expect(store.discardConflict(draft)).rejects.toThrow('pending_template_conflict')
    expect(backend.delete).toHaveBeenCalledOnce()
    expect(await cache.read()).toEqual([recreated])
  })

  it('keeps legacy filters intact without blocking other cached templates or syncing invalid drafts', async () => {
    const cache = browserTemplatePersistence('backend:7', templateStorage())
    const previous = ['healthy', 'legacy-tags', 'legacy-priority'].map(draftRecord)
    const [, tags, priority] = previous
    tags.document.spec.resources.collaboration.project.taskAssignment!.tags = [
      ' feedback',
      'x'.repeat(33),
    ]
    priority.document.spec.resources.collaboration.project.taskAssignment!.priorities = ['normal']
    await cache.write(previous)
    const library = { scope: 'backend:7', ownerId: 7, persistence: cache }
    const store = new CollaborationTemplateStore(library)
    await store.load()
    expect(store.getSnapshot().records.filter(item => item.source === 'personal')).toEqual(previous)
    await expect(store.save(tags.document, 7)).rejects.toThrow('project.taskAssignment.tags')
    expect(() => bindTemplate(priority.document, {})).toThrow('project.taskAssignment.priorities')
    expect(() => importTemplate(JSON.stringify(tags.document))).toThrow(
      'project.taskAssignment.tags'
    )
    await store.save(personal('new'), 7)
    expect((await cache.read()).slice(0, 3)).toEqual(previous)
    const backend = remote()
    const online = new CollaborationTemplateStore({
      ...library,
      remote: backend,
    })
    await online.synchronize()
    expect(backend.save).toHaveBeenCalledTimes(2)
    expect(await cache.read()).toEqual(expect.arrayContaining([tags, priority]))
    await online.delete(tags)
    expect((await cache.read()).map(record => record.document.metadata.name)).toEqual([
      'legacy-priority',
      'healthy',
      'new',
    ])
  })

  it('deletes offline imports durably and keeps builtins', async () => {
    const cache = persistence()
    const store = new CollaborationTemplateStore({
      scope: 'local:7',
      ownerId: 7,
      persistence: cache,
    })
    const record = await store.save(personal(), 7)
    await store.delete(record)
    expect(await cache.read()).toEqual([])
    const reloaded = new CollaborationTemplateStore({
      scope: 'local:7',
      ownerId: 7,
      persistence: cache,
    })
    await reloaded.load()
    expect(reloaded.getSnapshot().records.every(item => item.source === 'builtin')).toBe(true)
  })

  it('keeps synced templates on remote failure and allows retry', async () => {
    const backend = remote()
    const cache = persistence()
    const store = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      remote: backend,
      persistence: cache,
    })
    const record = await store.save(personal(), 7)
    vi.mocked(backend.delete).mockRejectedValueOnce(new Error('offline'))
    await expect(store.delete(record)).rejects.toThrow('offline')
    expect(await cache.read()).toHaveLength(1)
    await store.delete(record)
    expect(backend.delete).toHaveBeenLastCalledWith(42, '1')
    expect(await cache.read()).toEqual([])
  })

  it('rejects builtin, downloaded and cross-account deletion', async () => {
    const backend = remote()
    const store = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      remote: backend,
      persistence: persistence(),
    })
    for (const record of [
      builtinCollaborationTemplates()[0],
      {
        id: 42,
        ownerId: 8,
        source: 'personal' as const,
        document: personal(),
        revision: '1',
      },
      {
        id: 42,
        ownerId: 7,
        source: 'downloaded' as const,
        document: personal(),
        revision: '1',
      },
    ])
      await expect(store.delete(record)).rejects.toThrow('invalid_template_scope')
    expect(backend.delete).not.toHaveBeenCalled()
  })

  it('waits for synchronization before deleting the assigned server id', async () => {
    const backend = remote()
    let release!: () => void
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    vi.mocked(backend.save).mockImplementationOnce(async document => {
      await held
      return {
        id: 42,
        ownerId: 7,
        document,
        source: 'personal',
        revision: '1',
      }
    })
    const cache = persistence()
    const store = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      remote: backend,
      persistence: cache,
    })
    const saving = store.save(personal(), 7)
    await vi.waitFor(() => expect(backend.save).toHaveBeenCalledOnce())
    const draft = store.getSnapshot().records.find(item => item.pendingSync)!
    const deleting = store.delete(draft)
    release()
    await Promise.all([saving, deleting])
    expect(backend.delete).toHaveBeenCalledWith(42, '1')
    expect(await cache.read()).toEqual([])
  })

  it('requires a connection to delete a synced template', async () => {
    const cache = persistence()
    const online = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      remote: remote(),
      persistence: cache,
    })
    const record = await online.save(personal(), 7)
    const offline = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      persistence: cache,
    })
    await expect(offline.delete(record)).rejects.toThrow('connection_required')
    expect(await cache.read()).toHaveLength(1)
  })

  it('retries an idempotent cloud deletion when local persistence failed', async () => {
    const backend = remote()
    const cache = persistence()
    const store = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      remote: backend,
      persistence: cache,
    })
    const record = await store.save(personal(), 7)
    cache.write.mockRejectedValueOnce(new Error('disk full'))
    await expect(store.delete(record)).rejects.toThrow('disk full')
    expect(store.getSnapshot().records).toContainEqual(record)
    await store.delete(record)
    expect(await cache.read()).toEqual([])
    expect(backend.delete).toHaveBeenCalledTimes(2)
  })
  it('downloads an account reference without reinstalling a withdrawn template', async () => {
    const backend = remote()
    const document = personal('installed-workflow')
    vi.mocked(backend.get).mockResolvedValue({
      id: 42,
      ownerId: 8,
      document,
      revision: '1',
      source: 'downloaded',
    })
    vi.mocked(backend.list).mockResolvedValue([
      {
        id: 42,
        ownerId: 8,
        namespace: 'default',
        name: document.metadata.name,
        displayName: document.spec.displayName,
        description: '',
        version: '1.0.0',
        revision: '1',
      },
    ])
    vi.mocked(backend.install).mockRejectedValue(new Error('Publication withdrawn'))
    const store = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      persistence: persistence(),
      remote: backend,
    })
    await expect(store.download(42)).resolves.toMatchObject({
      id: 42,
      pendingSync: false,
    })
    expect(backend.install).not.toHaveBeenCalled()
    expect(backend.get).toHaveBeenCalledTimes(2)
  })
  it('does not cache a revision that changed after preview during installation', async () => {
    const backend = remote()
    const record: TemplateRecord = {
      id: 42,
      ownerId: 8,
      document: personal(),
      revision: '1',
      source: 'downloaded',
    }
    vi.mocked(backend.get)
      .mockResolvedValueOnce(record)
      .mockResolvedValueOnce({ ...record, revision: '3' })
    const cache = persistence()
    const store = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      remote: backend,
      persistence: cache,
    })
    await expect(store.download(42, { record })).rejects.toThrow('pending_template_conflict')
    expect(await cache.read()).toEqual([])
  })

  it('can reopen a download from a shared namespace owned by the same account', async () => {
    const backend = remote()
    const document = personal()
    document.metadata.namespace = 'shared-space'
    const record: TemplateRecord = {
      id: 42,
      ownerId: 7,
      document,
      revision: '1',
      source: 'downloaded',
    }
    vi.mocked(backend.get).mockResolvedValue(record)
    const library = { scope: 'backend:7', ownerId: 7, persistence: persistence() }
    await new CollaborationTemplateStore({ ...library, remote: backend }).download(42)
    const reopened = new CollaborationTemplateStore(library)
    await reopened.load()
    expect(reopened.getRecord(templateIdentity(record))).toEqual({ ...record, pendingSync: false })
    await library.persistence.write([{ ...record, source: 'personal', pendingSync: false }])
    await reopened.refresh()
    expect(reopened.getRecord(templateIdentity(record))?.source).toBe('downloaded')
  })

  it('drains drafts saved while another synchronization is in progress', async () => {
    const backend = remote()
    let release!: () => void
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    vi.mocked(backend.save).mockImplementationOnce(async document => {
      await held
      return {
        id: 41,
        ownerId: 7,
        document,
        source: 'personal',
        revision: '1',
      }
    })
    const store = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      persistence: persistence(),
      remote: backend,
    })
    const first = store.save(personal('first-draft'), 7)
    await vi.waitFor(() => expect(backend.save).toHaveBeenCalledTimes(1))
    const second = store.save(personal('second-draft'), 7)
    await vi.waitFor(() =>
      expect(store.getSnapshot().records.filter(record => record.pendingSync)).toHaveLength(2)
    )
    release()
    await Promise.all([first, second])
    expect(backend.save).toHaveBeenCalledTimes(2)
    expect(store.getSnapshot().records.some(record => record.pendingSync)).toBe(false)
  })
  it('makes builtins available before any backend request or cache read finishes', async () => {
    const store = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      persistence: persistence(),
    })
    expect(store.getSnapshot().records.map(record => record.document.metadata.name)).toEqual([
      'product-lifecycle',
      'research-analysis',
      'content-creation',
      'review-handoff',
      'feedback-decision',
    ])
    await store.load()
    expect(store.getSnapshot().records.every(record => record.source === 'builtin')).toBe(true)
  })

  it('persists offline drafts and syncs them once without implicitly publishing', async () => {
    const cache = persistence()
    const offline = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      persistence: cache,
    })
    await offline.save(personal(), 7)
    expect(
      offline.getSnapshot().records.find(record => record.source === 'personal')?.pendingSync
    ).toBe(true)
    const backend = remote()
    const online = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      persistence: cache,
      remote: backend,
    })
    await Promise.all([online.synchronize(), online.synchronize()])
    expect(backend.save).toHaveBeenCalledTimes(1)
    expect(backend.publish).not.toHaveBeenCalled()
    expect(online.getSnapshot().records.find(record => record.id === 42)?.pendingSync).toBe(false)
    expect(online.getSnapshot().records.find(record => record.id === 42)?.revision).toBe('1')
  })

  it('preserves conflicting drafts and never overwrites the server source', async () => {
    const backend = remote()
    vi.mocked(backend.save).mockRejectedValue(Object.assign(new Error('Conflict'), { status: 409 }))
    const store = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      persistence: persistence(),
      remote: backend,
    })
    await store.save(personal(), 7)
    const draft = store.getSnapshot().records.find(record => record.source === 'personal')!
    expect(draft.pendingSync).toBe(true)
    expect(draft.syncError).toBe('HTTP 409')
    expect(backend.save).toHaveBeenCalledWith(draft.document, null)
    await store.synchronize()
    expect(backend.save).toHaveBeenCalledTimes(1)
  })

  it.each(['success', 'expired'] as const)(
    'merges a delayed %s response without undoing changes from another store',
    async result => {
      const storage = templateStorage()
      const library = () => ({
        scope: 'backend:7',
        ownerId: 7,
        persistence: browserTemplatePersistence('backend:7', storage),
      })
      const initial = new CollaborationTemplateStore(library())
      await initial.save(personal('dispatch'), 7)
      await initial.save(personal('removed'), 7)
      const backend = remote()
      let release!: () => void
      const held = new Promise<void>(resolve => {
        release = resolve
      })
      vi.mocked(backend.save).mockImplementationOnce(async document => {
        await held
        if (result === 'expired') throw new Error('HTTP 401')
        return { id: 42, ownerId: 7, document, source: 'personal', revision: '1' }
      })
      const old = new CollaborationTemplateStore({ ...library(), remote: backend })
      const request = old.synchronize()
      await vi.waitFor(() => expect(backend.save).toHaveBeenCalledOnce())
      const current = new CollaborationTemplateStore({
        ...library(),
        remote: result === 'expired' ? remote() : undefined,
      })
      await current.load()
      await current.delete(
        current.getSnapshot().records.find(item => item.document.metadata.name === 'removed')!
      )
      const added = await current.save(personal('added'), 7)
      release()
      await request
      const saved = await library().persistence.read()
      expect(saved).toHaveLength(2)
      expect(saved).toContainEqual(added)
      expect(saved.find(item => item.document.metadata.name === 'dispatch')).toMatchObject({
        revision: '1',
        pendingSync: false,
      })
      expect(backend.save).toHaveBeenCalledOnce()
    }
  )

  it('does not download or erase a pending local edit of the same source', async () => {
    const cache = persistence()
    const backend = remote()
    const offline = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      persistence: cache,
    })
    await offline.save(personal(), 7)
    vi.mocked(backend.get).mockResolvedValue({
      id: 42,
      ownerId: 7,
      document: personal(),
      revision: '1',
      source: 'downloaded',
    })
    const online = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      persistence: cache,
      remote: backend,
    })
    await expect(online.download(42)).rejects.toThrow('pending_template_conflict')
    expect(
      online.getSnapshot().records.find(record => record.source === 'personal')?.pendingSync
    ).toBe(true)
  })

  it('isolates backend and account caches and rejects a cross-account personal record', async () => {
    const storage = templateStorage()
    const first = browserTemplatePersistence('backend-a:7', storage)
    await first.write([draftRecord('personal-template')])
    expect(await browserTemplatePersistence('backend-b:7', storage).read()).toEqual([])
    expect(await browserTemplatePersistence('backend-a:8', storage).read()).toEqual([])
    const wrongAccount = new CollaborationTemplateStore({
      scope: 'backend-a:8',
      ownerId: 8,
      persistence: first,
    })
    await expect(wrongAccount.load()).rejects.toThrow('invalid_template_scope')
    expect(wrongAccount.getSnapshot().records.every(record => record.source === 'builtin')).toBe(
      true
    )
  })

  it('publishes durable progress to the changed card while the catalog stays stable', async () => {
    const cache = browserTemplatePersistence('backend:7', templateStorage())
    const library = { scope: 'backend:7', ownerId: 7, persistence: cache }
    const offline = new CollaborationTemplateStore(library)
    await offline.save(personal('first'), 7)
    await offline.save(personal('second'), 7)
    const store = new CollaborationTemplateStore({ ...library, remote: remote() })
    await store.load()
    const catalog = store.getSnapshot().records
    const updates: Array<TemplateRecord | undefined> = []
    const identity = '7:default:first'
    const unsubscribe = store.subscribeRecord(identity, () => {
      expect(store.getSnapshot().records).toBe(catalog)
      expect(cache.current?.(identity)).toEqual(store.getRecord(identity))
      updates.push(store.getRecord(identity))
    })
    await store.synchronize()
    unsubscribe()
    expect(updates).toEqual([expect.objectContaining({ pendingSync: false, revision: '1' })])
    expect(store.getSnapshot().records).toContain(updates[0])
  })

  it.each(['syncStorageFailed', 'syncUnauthorized'])(
    'retains drafts and retries the batch after %s',
    async failure => {
      const cache = persistence()
      const library = { scope: 'backend:7', ownerId: 7, persistence: cache }
      const offline = new CollaborationTemplateStore(library)
      await offline.save(personal('first'), 7)
      await offline.save(personal('second'), 7)
      const backend = remote()
      const store = new CollaborationTemplateStore({ ...library, remote: backend })
      const error = new Error('private details')
      if (failure === 'syncStorageFailed') {
        cache.write.mockRejectedValueOnce(error)
        await expect(store.synchronize()).rejects.toBe(error)
      } else {
        vi.mocked(backend.save).mockRejectedValueOnce(Object.assign(error, { status: 401 }))
        await store.synchronize()
      }
      expect(backend.save).toHaveBeenCalledOnce()
      expect(store.getSnapshot()).toMatchObject({
        syncing: false,
        canSynchronize: true,
        error: failure,
      })
      const drafts = await cache.read()
      expect(drafts.filter(record => record.pendingSync)).toHaveLength(2)
      expect(drafts.some(record => record.syncError?.includes(error.message))).toBe(false)
      await store.synchronize()
      expect(store.getSnapshot()).toMatchObject({ canSynchronize: false, error: null })
      expect((await cache.read()).some(record => record.pendingSync)).toBe(false)
    }
  )
})
