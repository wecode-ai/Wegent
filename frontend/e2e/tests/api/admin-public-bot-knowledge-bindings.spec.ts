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
  let testFailed = false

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

    const cleared = await test.step('Clear the edited Bot binding (expect HTTP 200)', () =>
      api.put<PublicBot>(
        '/api/admin/public-bots/' + edited.id,
        {
          json: edited.json,
          default_knowledge_base_refs: [],
        },
        8000
      ))
    expect(cleared.status, JSON.stringify(cleared.data)).toBe(200)
    expect(await readBindings()).toEqual({ edited: [], untouched: refs })
    const ownedGhostName = cleared.data!.ghost_name
    expect(ownedGhostName).not.toBe(ghostName)

    const added = await test.step('Restore the edited Bot binding (expect HTTP 200)', () =>
      api.put<PublicBot>(
        '/api/admin/public-bots/' + edited.id,
        {
          json: cleared.data!.json,
          default_knowledge_base_refs: refs,
        },
        8000
      ))
    expect(added.status, JSON.stringify(added.data)).toBe(200)
    expect(await readBindings()).toEqual({ edited: refs, untouched: refs })
    expect(added.data!.ghost_name).toBe(ownedGhostName)

    expect((await api.delete('/api/admin/public-bots/' + edited.id)).status).toBe(204)
    botIds.splice(botIds.indexOf(edited.id), 1)
    const ghosts = await api.get<{ items: { name: string; namespace: string }[] }>(
      '/api/admin/public-ghosts?limit=1000'
    )
    expect(ghosts.status).toBe(200)
    const names = ghosts
      .data!.items.filter(ghost => ghost.namespace === 'default')
      .map(ghost => ghost.name)
    expect(names).toContain(ghostName)
    expect(names).not.toContain(ownedGhostName)
  } catch (error) {
    testFailed = true
    throw error
  } finally {
    const errors: string[] = []
    const cleanup = async (label: string, action: () => Promise<void>) => {
      try {
        await action()
      } catch (error) {
        errors.push(`${label}: ${String(error)}`)
      }
    }
    for (const id of botIds) {
      await cleanup(`Bot ${id}`, async () => {
        expect((await api.delete('/api/admin/public-bots/' + id)).status).toBe(204)
      })
    }
    if (ghostId !== undefined) {
      await cleanup('List public Ghosts', async () => {
        const ghosts = await api.get<{ items: { id: number; name: string; namespace: string }[] }>(
          '/api/admin/public-ghosts?limit=1000'
        )
        expect(ghosts.status).toBe(200)
        for (const ghost of ghosts.data!.items.filter(
          item =>
            item.namespace === 'default' &&
            (item.name === ghostName || item.name.startsWith(ghostName + '-'))
        )) {
          await cleanup(`Ghost ${ghost.id}`, async () => {
            expect((await api.delete('/api/admin/public-ghosts/' + ghost.id)).status).toBe(204)
          })
        }
      })
    }
    if (libraryId !== undefined) {
      await cleanup(`Knowledge base ${libraryId}`, async () => {
        expect([200, 204]).toContain((await api.delete('/api/knowledge-bases/' + libraryId)).status)
      })
    }
    await cleanup(`Namespace ${namespace}`, async () => {
      expect((await api.deleteGroup(namespace)).status).toBe(204)
    })
    if (errors.length > 0) {
      const report = errors.join('\n')
      if (!testFailed) throw new Error(report)
      await test.info().attach('cleanup-errors', { body: report, contentType: 'text/plain' })
    }
  }
})
