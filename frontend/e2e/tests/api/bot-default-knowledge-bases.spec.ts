// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto'
import { test as base, expect } from '@playwright/test'
import { deleteDedicatedBotModel } from '../../utils/cleanup-dedicated-bot-model'
import { ADMIN_USER, REGULAR_USER } from '../../config/test-users'
import { createApiClient, type ApiClient } from '../../utils/api-client'

type Library = { id: number; name: string }
type Bindings = {
  owner: ApiClient
  editor: ApiClient
  editorId: number
  group: string
  groupId: number
  createCompany: () => Promise<string>
  createLibrary: (namespace?: string) => Promise<Library>
  createBot: (api: ApiClient, namespace: string, refs: Library[]) => Promise<string>
}

const uniqueName = () => 'kb-' + randomUUID().slice(0, 12)
const botData = (namespace: string, refs: Library[]) => ({
  name: uniqueName(),
  namespace,
  shell_name: 'Chat',
  agent_config: {},
  default_knowledge_base_refs: refs,
})

const test = base.extend<{ bindings: Bindings }>({
  bindings: async ({ request }, use) => {
    const owner = createApiClient(request)
    const editor = createApiClient(request)
    expect((await owner.login(ADMIN_USER.username, ADMIN_USER.password, 1)).status).toBe(200)
    expect((await editor.login(REGULAR_USER.username, REGULAR_USER.password, 1)).status).toBe(200)
    const me = await editor.get<{ id: number }>('/api/users/me')
    expect(me.status).toBe(200)
    const editorId = me.data!.id
    const group = uniqueName()
    const created = await owner.post<{ id: number }>('/api/groups', { name: group })
    expect(created.status).toBe(201)
    const cleanup: Array<() => Promise<{ status: number }>> = [() => owner.deleteGroup(group)]
    try {
      expect(
        (await owner.addGroupMember(group, { user_id: editorId, role: 'Developer' })).status
      ).toBe(201)
      await use({
        owner,
        editor,
        editorId,
        group,
        groupId: created.data!.id,
        async createCompany() {
          const name = uniqueName()
          expect((await owner.createGroup({ name, level: 'organization' })).status).toBe(201)
          cleanup.push(() => owner.deleteGroup(name))
          return name
        },
        async createLibrary(namespace = 'default') {
          const name = uniqueName()
          const result = await owner.post<{ id: number }>('/api/knowledge-bases', {
            name,
            namespace,
            summary_enabled: false,
          })
          expect(result.status, 'Create library in ' + namespace).toBe(201)
          const id = result.data!.id
          cleanup.push(() => owner.delete('/api/knowledge-bases/' + id))
          return { id, name }
        },
        async createBot(api, namespace, refs) {
          const data = botData(namespace, refs)
          const result = await api.post<{ id: number }>('/api/bots', data)
          expect(result.status, 'Create bot in ' + namespace).toBe(201)
          const path = '/api/bots/' + result.data!.id
          cleanup.push(async () => {
            const removed = await api.delete(path)
            if (removed.status === 200) await deleteDedicatedBotModel(api, data.name, namespace)
            return removed
          })
          return path
        },
      })
    } finally {
      for (const remove of cleanup.reverse()) {
        const result = await remove()
        expect.soft([200, 204], 'Delete test resource').toContain(result.status)
      }
    }
  },
})

async function expectBindings(api: ApiClient, path: string, refs: Library[]) {
  const saved = await api.get(path)
  expect(saved.status).toBe(200)
  expect(saved.data).toMatchObject({ default_knowledge_base_refs: refs })
}

test('a user grant permits personal bot creation but does not place a library in the team', async ({
  bindings,
}) => {
  const { owner, editor, editorId, group, createLibrary, createBot } = bindings
  const library = await createLibrary()
  const grant = await owner.post(`/api/share/KnowledgeBase/${library.id}/members`, {
    user_id: editorId,
    role: 'Reporter',
  })
  expect(grant.status).toBe(200)
  const personal = await createBot(editor, 'default', [library])
  await expectBindings(editor, personal, [library])
  const denied = await editor.createBot(botData(group, [library]))
  expect(denied.status).toBe(400)
  expect(denied.data).toMatchObject({
    detail: 'Group bots can only bind knowledge bases from the current group or the organization',
  })
})

test('team bot editors can retain revoked defaults but cannot add inaccessible libraries', async ({
  bindings,
}) => {
  const { owner, editor, group, groupId, createLibrary, createBot } = bindings
  const company = await createLibrary(await bindings.createCompany())
  const native = await createLibrary(group)
  const shared = await createLibrary()
  const hidden = await createLibrary()
  const members = `/api/share/KnowledgeBase/${shared.id}/members`
  const granted = await owner.post<{ failed: unknown[]; succeeded: Array<{ id: number }> }>(
    members + '/batch',
    {
      members: [
        { user_id: 0, entity_type: 'namespace', entity_id: String(groupId), role: 'Reporter' },
      ],
    }
  )
  expect(granted.status).toBe(200)
  expect(granted.data!.failed).toEqual([])
  const path = await createBot(owner, group, [native, shared, company])
  await expectBindings(owner, path, [native, shared, company])
  expect(granted.data!.succeeded).toHaveLength(1)
  expect((await owner.delete(members + '/' + granted.data!.succeeded[0].id)).status).toBe(200)
  const retained = await editor.put(path, {
    system_prompt: 'Updated by team editor',
    default_knowledge_base_refs: [shared],
  })
  expect(retained.status).toBe(200)
  await expectBindings(owner, path, [shared])
  const denied = await editor.put(path, { default_knowledge_base_refs: [native, hidden] })
  expect(denied.status).toBe(400)
  expect(denied.data).toMatchObject({
    detail: 'Default knowledge bases are not directly accessible',
  })
  await expectBindings(owner, path, [shared])
})
