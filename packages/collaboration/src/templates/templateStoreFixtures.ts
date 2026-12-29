// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { expect, vi } from 'vitest'
import { builtinCollaborationTemplates } from './builtins'
import { browserTemplatePersistence, CollaborationTemplateStore } from './store'
import { templateIdentity, type CollaborationTemplateRemote, type TemplateRecord } from './types'

export function templateStorage() {
  const values = new Map<string, string>()
  return {
    get length() {
      return values.size
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  }
}

export function openTemplateStore(
  storage: ReturnType<typeof templateStorage>,
  remote?: CollaborationTemplateRemote
) {
  const scope = 'backend:7'
  return new CollaborationTemplateStore({
    scope,
    ownerId: 7,
    remote,
    persistence: browserTemplatePersistence(scope, storage),
  })
}

export function personal(name = 'personal-template') {
  const document = structuredClone(builtinCollaborationTemplates()[0].document)
  document.metadata = { name, namespace: 'default' }
  return document
}

export function draftRecord(name: string): TemplateRecord {
  return {
    id: null,
    ownerId: 7,
    document: personal(name),
    revision: null,
    source: 'personal',
    pendingSync: true,
  }
}

export function repairRecords() {
  const old = { ...draftRecord('club'), id: 42, revision: '2', pendingSync: false }
  const draft = { ...old, document: personal('club'), pendingSync: true }
  draft.document.spec.version = '3.0.0'
  return { old, draft, saved: { ...draft, pendingSync: false, revision: '3' } }
}

export async function startTemplateRepair() {
  const storage = templateStorage()
  const backend = remote()
  const store = openTemplateStore(storage, backend)
  const { old, draft, saved } = repairRecords()
  const identity = templateIdentity(old)
  await store.library.persistence.write([old])
  await store.library.persistence.commit!({ identity, previous: old, next: draft })
  const key = storage.key(0)!
  const original = storage.getItem(key)!
  return { storage, backend, store, draft, saved, identity, key, original }
}

export function persistence() {
  let records: TemplateRecord[] = []
  return {
    read: vi.fn(async () => structuredClone(records)),
    write: vi.fn(async (next: TemplateRecord[]) => {
      records = structuredClone(next)
    }),
  }
}

export function remote(): CollaborationTemplateRemote {
  return {
    list: vi.fn(async () => []),
    discover: vi.fn(async () => ({
      items: [],
      hasMore: false,
      nextCursor: null,
    })),
    get: vi.fn(),
    install: vi.fn(),
    getPublication: vi.fn(async () => 'available' as const),
    publish: vi.fn(),
    delete: vi.fn(),
    save: vi.fn<CollaborationTemplateRemote['save']>(async document => ({
      id: 42,
      ownerId: 7,
      document,
      source: 'personal',
      revision: '1',
    })),
  }
}

export async function startFirstUpload() {
  const storage = templateStorage()
  const open = (backend?: CollaborationTemplateRemote) => openTemplateStore(storage, backend)
  const offline = open()
  const draft = await offline.save(personal(), 7)
  const backend = remote()
  let release!: () => void
  vi.mocked(backend.save).mockImplementationOnce(async document => {
    await new Promise<void>(resolve => {
      release = resolve
    })
    return { id: 42, ownerId: 7, document, revision: '1', source: 'personal' }
  })
  const online = open(backend)
  const request = online.synchronize()
  await vi.waitFor(() => expect(backend.save).toHaveBeenCalledOnce())
  return { open, offline, draft, backend, online, request, release }
}
