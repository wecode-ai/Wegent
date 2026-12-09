// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { ADMIN_USER } from '../../config/test-users'
import { createApiClient } from '../../utils/api-client'

interface PublicBot {
  id: number
  json: Record<string, unknown>
  ghost_name: string
  default_knowledge_base_refs: { id: number; name: string }[]
}

test('persists public Bot knowledge bindings without changing another Bot using the same Ghost', async ({
  request,
}) => {
  const api = createApiClient(request)
  expect((await api.login(ADMIN_USER.username, ADMIN_USER.password)).status).toBe(200)
  const namespace = 'e2e-public-kb-' + randomUUID().slice(0, 12)
  const ghostName = namespace + '-ghost'
  const botIds: number[] = []
  let libraryId: number | undefined
  let ghostId: number | undefined

  const group = await api.createGroup({ name: namespace, level: 'organization' })
  expect(group.status, JSON.stringify(group.data)).toBe(201)
  try {
    const library = await api.post<{ id: number; name: string }>('/api/knowledge-bases', {
      namespace,
      name: 'Binding validation library',
      kb_type: 'classic',
      rag_config_mode: 'disabled',
      summary_enabled: false,
    })
    expect([200, 201], JSON.stringify(library.data)).toContain(library.status)
    libraryId = library.data!.id
    const refs = [{ id: libraryId, name: library.data!.name }]
    const ghost = await api.post<{ id: number }>('/api/admin/public-ghosts', {
      name: ghostName,
      json: {
        apiVersion: 'agent.wecode.io/v1',
        kind: 'Ghost',
        metadata: { name: ghostName, namespace: 'default' },
        spec: { systemPrompt: 'Answer briefly.', defaultKnowledgeBaseRefs: refs },
      },
    })
    expect(ghost.status, JSON.stringify(ghost.data)).toBe(201)
    ghostId = ghost.data!.id

    const createBot = async (suffix: string) => {
      const name = namespace + suffix
      const result = await api.post<PublicBot>('/api/admin/public-bots', {
        name,
        json: {
          apiVersion: 'agent.wecode.io/v1',
          kind: 'Bot',
          metadata: { name, namespace: 'default' },
          spec: { ghostRef: { name: ghostName, namespace: 'default' } },
        },
      })
      expect(result.status, JSON.stringify(result.data)).toBe(201)
      botIds.push(result.data!.id)
      expect(result.data!.default_knowledge_base_refs).toEqual(refs)
      return result.data!
    }
    const edited = await createBot('-edited')
    const untouched = await createBot('-untouched')

    const readBindings = async () => {
      const listed = await api.get<{ items: PublicBot[] }>('/api/admin/public-bots?limit=1000')
      expect(listed.status, JSON.stringify(listed.data)).toBe(200)
      return {
        edited: listed.data!.items.find(bot => bot.id === edited.id)?.default_knowledge_base_refs,
        untouched: listed.data!.items.find(bot => bot.id === untouched.id)
          ?.default_knowledge_base_refs,
      }
    }

    const cleared = await api.put<PublicBot>('/api/admin/public-bots/' + edited.id, {
      json: edited.json,
      default_knowledge_base_refs: [],
    })
    expect(cleared.status, JSON.stringify(cleared.data)).toBe(200)
    expect(await readBindings()).toEqual({ edited: [], untouched: refs })
    const ownedGhostName = cleared.data!.ghost_name
    expect(ownedGhostName).not.toBe(ghostName)

    const added = await api.put<PublicBot>('/api/admin/public-bots/' + edited.id, {
      json: cleared.data!.json,
      default_knowledge_base_refs: refs,
    })
    expect(added.status, JSON.stringify(added.data)).toBe(200)
    expect(await readBindings()).toEqual({ edited: refs, untouched: refs })
    expect(added.data!.ghost_name).toBe(ownedGhostName)

    expect((await api.delete('/api/admin/public-bots/' + edited.id)).status).toBe(204)
    botIds.splice(botIds.indexOf(edited.id), 1)
    const ghosts = await api.get<{ items: { name: string }[] }>(
      '/api/admin/public-ghosts?limit=1000'
    )
    expect(ghosts.status).toBe(200)
    expect(ghosts.data!.items.map(ghost => ghost.name)).toContain(ghostName)
    expect(ghosts.data!.items.map(ghost => ghost.name)).not.toContain(ownedGhostName)
  } finally {
    for (const id of botIds) {
      expect((await api.delete('/api/admin/public-bots/' + id)).status).toBe(204)
    }
    if (ghostId !== undefined) {
      const ghosts = await api.get<{ items: { id: number; name: string }[] }>(
        '/api/admin/public-ghosts?limit=1000'
      )
      expect(ghosts.status).toBe(200)
      for (const ghost of ghosts.data!.items.filter(
        item => item.name === ghostName || item.name.startsWith(ghostName + '-')
      )) {
        expect((await api.delete('/api/admin/public-ghosts/' + ghost.id)).status).toBe(204)
      }
    }
    if (libraryId !== undefined) {
      expect([200, 204]).toContain((await api.delete('/api/knowledge-bases/' + libraryId)).status)
    }
    expect((await api.deleteGroup(namespace)).status).toBe(204)
  }
})
