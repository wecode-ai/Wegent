// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { delimiter, resolve } from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { ADMIN_USER, REGULAR_USER } from '../../config/test-users'
import { createApiClient } from '../../utils/api-client'
import { deleteDedicatedBotModel } from '../../utils/cleanup-dedicated-bot-model'

async function setup(request: APIRequestContext) {
  const api = createApiClient(request)
  const other = createApiClient(request)
  expect((await api.login(ADMIN_USER.username, ADMIN_USER.password, 1)).status).toBe(200)
  expect((await other.login(REGULAR_USER.username, REGULAR_USER.password, 1)).status).toBe(200)
  const me = await api.get<{ id: number }>('/api/users/me')
  expect(me.status).toBe(200)
  const name = 'e2e-kind-' + randomUUID().replaceAll('-', '').slice(0, 12)
  function state(action: string, ids?: { Bot: number; Ghost: number }) {
    const output = execFileSync(
      'uv',
      ['run', 'python', '../frontend/e2e/fixtures/bot-device-state.py'],
      {
        cwd: resolve(process.cwd(), '../backend'),
        env: { ...process.env, PYTHONPATH: ['.', '..'].join(delimiter) },
        encoding: 'utf8',
        timeout: 30000,
        input: JSON.stringify({ action, name, owner: me.data!.id, ...ids }),
      }
    ).trim()
    return output ? JSON.parse(output.split('\n').pop()!) : null
  }
  return { api, other, name, state }
}

test('alias changes both device names only for its owner', async ({ request }) => {
  const { api, other, name, state } = await setup(request)
  const path = '/api/devices/' + name + '/alias'
  const alias = '开发设备'
  state('device')
  try {
    expect((await other.put(path, { alias })).status).toBe(404)
    for (const body of [{}, { alias: '' }, { alias: 'a'.repeat(101) }]) {
      expect((await api.put(path, body)).status).toBe(422)
    }
    const result = await api.put(path, { alias })
    expect(result.status).toBe(200)
    expect(result.data).toMatchObject({ alias })
    expect(state('alias')).toEqual([alias, alias])
  } finally {
    state('cleanup')
  }
})

test('Bot deletion checks references and evicts both cached resources after force', async ({
  request,
}) => {
  const { api, other, name, state } = await setup(request)
  const bot = await api.post<{ id: number }>('/api/bots', {
    name,
    shell_name: 'Chat',
    agent_config: {},
    system_prompt: 'Bot deletion fixture.',
    namespace: 'default',
    is_active: true,
  })
  expect(bot.status).toBe(201)
  const id = bot.data!.id
  const path = '/api/bots/' + id
  const ghost = '/api/v1/namespaces/default/ghosts/' + name + '-ghost'
  let teamId: number | undefined
  let deleted = false
  try {
    expect((await other.delete(path + '?force=true')).status).toBe(403)
    const team = await api.post<{ id: number }>('/api/teams', {
      name,
      bots: [{ bot_id: id, role: 'leader' }],
      bind_mode: ['code'],
      namespace: 'default',
      requires_workspace: false,
      workflow: { mode: 'solo' },
    })
    expect(team.status).toBe(201)
    teamId = team.data!.id
    const referenced = await api.delete(path)
    expect(referenced.status).toBe(400)
    expect(JSON.stringify(referenced.data)).toContain('being used in team(s)')
    expect((await api.get(path)).status).toBe(200)
    expect((await api.get(ghost)).status).toBe(200)
    const ghostId = state('running')
    const running = await api.delete(path)
    expect(running.status).toBe(400)
    expect(JSON.stringify(running.data)).toContain('1 running task(s)')
    expect((await api.delete(path + '?force=true')).status).toBe(200)
    deleted = true
    expect(state('deleted', { Bot: id, Ghost: ghostId })).toBe(0)
    expect((await api.get(path)).status).toBe(404)
    expect((await api.get(ghost)).status).toBe(404)
    expect((await api.delete(path)).status).toBe(404)
  } finally {
    state('cleanup')
    if (teamId)
      expect
        .soft((await api.delete(`/api/teams/${teamId}?force=true&confirm_name=${name}`)).status)
        .toBe(200)
    if (!deleted) expect.soft((await api.delete(path + '?force=true')).status).toBe(200)
    await deleteDedicatedBotModel(api, name)
  }
})

test('a Reporter cannot force-delete a group Bot', async ({ request }) => {
  const { api, other, name } = await setup(request)
  const member = await other.get<{ id: number }>('/api/users/me')
  expect(member.status).toBe(200)
  expect((await api.post('/api/groups', { name })).status).toBe(201)
  try {
    expect(
      (await api.addGroupMember(name, { user_id: member.data!.id, role: 'Reporter' })).status
    ).toBe(201)
    const bot = await api.post<{ id: number }>('/api/bots', {
      name,
      namespace: name,
      shell_name: 'Chat',
      agent_config: {},
    })
    expect(bot.status).toBe(201)
    const path = '/api/bots/' + bot.data!.id + '?force=true'
    try {
      expect((await other.delete(path)).status).toBe(403)
    } finally {
      expect.soft((await api.delete(path)).status).toBe(200)
      await deleteDedicatedBotModel(api, name, name)
    }
  } finally {
    expect.soft([200, 204]).toContain((await api.deleteGroup(name)).status)
  }
})
