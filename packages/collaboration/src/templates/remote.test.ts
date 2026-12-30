// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { expect, it, vi } from 'vitest'
import { builtinCollaborationTemplates } from './builtins'
import { createCollaborationTemplateRemote, type TemplateHttpClient } from './remote'
import { CollaborationTemplateStore } from './store'
import type { TemplateRecord } from './types'

it('deletes only the selected revision of the original template id', async () => {
  const client = { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }
  await createCollaborationTemplateRemote(client).delete(42, '7')
  expect(client.delete).toHaveBeenCalledWith('/v1/collaboration-templates/42', undefined, {
    headers: { 'If-Match': '"7"' },
  })
})

it.each(['remote only', 'older cache'] as const)(
  'reads a legacy cloud template for repair and requires a new version before syncing (%s)',
  async scenario => {
    const document = structuredClone(builtinCollaborationTemplates()[0].document)
    document.metadata = { name: 'legacy', namespace: 'default' }
    document.spec.resources.collaboration.project.taskAssignment!.tags = [' feedback']
    const source = { id: 42, ownerId: 7, document, source: 'personal' as const, revision: '4' }
    const cache = scenario === 'older cache' ? [structuredClone(source)] : []
    if (cache.length) {
      cache[0].revision = '3'
      cache[0].document.spec.version = '0.9.0'
      cache[0].document.spec.resources.collaboration.project.taskAssignment!.tags = ['original']
    }
    const client = {
      get: vi.fn(async () => source),
      post: vi.fn(),
      put: vi.fn(async (_, { document }) => ({ ...source, document, revision: '5' })),
    }
    const remote = createCollaborationTemplateRemote(client as unknown as TemplateHttpClient)
    const store = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      remote,
      persistence: { read: async () => cache, write: vi.fn() },
    })
    await store.load()
    const cached = store.getSnapshot().records.find(record => record.id === 42)
    const legacy = await remote.get(42)
    expect(legacy).toEqual(source)
    await expect(remote.publish(42, '1.0.0')).rejects.toThrow('project.taskAssignment.tags')
    expect(client.post).not.toHaveBeenCalled()
    const corrected = structuredClone(legacy.document)
    corrected.spec.resources.collaboration.project.taskAssignment!.tags = ['feedback']
    await expect(store.save(corrected, 7, legacy, cached)).rejects.toThrow(
      'template_version_required'
    )
    expect(client.put).not.toHaveBeenCalled()
    corrected.spec.version = '2.0.1'
    await expect(store.save(corrected, 7, legacy, cached)).resolves.toMatchObject({
      id: 42,
      revision: '5',
      pendingSync: false,
    })
    expect(client.put).toHaveBeenCalledWith('/v1/collaboration-templates/legacy', {
      document: corrected,
      expectedRevision: '4',
      expectedId: 42,
    })
    await expect(store.save(corrected, 7, legacy, cached)).rejects.toThrow(
      'pending_template_conflict'
    )
    expect(client.put).toHaveBeenCalledTimes(1)
  }
)

it('keeps the valid pending draft when a save response contains invalid configuration', async () => {
  const document = structuredClone(builtinCollaborationTemplates()[0].document)
  document.metadata = { name: 'personal-workflow', namespace: 'default' }
  const invalid = { ...document, credentials: 'invalid server field' }
  const client = {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(async () => ({
      id: 42,
      ownerId: 7,
      document: invalid,
      source: 'personal',
    })),
  } as unknown as TemplateHttpClient
  let cached: TemplateRecord[] = []
  const store = new CollaborationTemplateStore({
    scope: 'backend:7',
    ownerId: 7,
    remote: createCollaborationTemplateRemote(client),
    persistence: {
      read: async () => structuredClone(cached),
      write: async records => {
        cached = structuredClone(records)
      },
    },
  })
  await store.save(document, 7)
  expect(cached).toHaveLength(1)
  expect(cached[0]).toMatchObject({ document, pendingSync: true })
  expect(cached[0].syncError).toBeTruthy()
  expect(cached[0].document).not.toHaveProperty('credentials')
})
