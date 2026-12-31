// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { expect, type APIRequestContext, type Page } from '@playwright/test'
import { cleanupFixtureStages } from './mention-task-fixtures'
import { REGULAR_USER } from '../config/test-users'
import { createApiClient } from './api-client'
import { runIsolatedDatabasePython } from './isolated-database-state'

const base = process.env.E2E_API_URL || 'http://localhost:8000'
const endpoint = base + '/api/v1/namespaces/default/'
const fixture = '../frontend/e2e/fixtures/bot-routing-state.py'
const namespace = 'default'
type Headers = Record<string, string>
type Cleanup = { path: string; headers: Headers }[]

export async function cleanupRouting(request: APIRequestContext, resources: Cleanup) {
  await cleanupFixtureStages(
    resources.map(({ path, headers }) => async () => {
      const response = await request.delete(endpoint + path, { headers })
      expect(response.ok(), 'Delete ' + path).toBe(true)
    })
  )
}

export async function seedRouting(
  request: APIRequestContext,
  headers: Headers,
  owner: number,
  prefix: string,
  server: string,
  resources: Cleanup
) {
  const client = createApiClient(request)
  const login = await client.login(REGULAR_USER.username, REGULAR_USER.password, 1)
  expect(login.status).toBe(200)
  const other = { Authorization: 'Bearer ' + login.data!.access_token }
  const me = await request.get(base + '/api/users/me', { headers: other })
  expect(me.ok()).toBe(true)
  const foreignOwner = Number((await me.json()).id)
  expect(foreignOwner).not.toBe(owner)
  const create = async (name: string, model_id: string, auth: Headers, userId: number) => {
    const response = await request.post(endpoint + 'models', {
      headers: auth,
      data: {
        apiVersion: 'agent.wecode.io/v1',
        kind: 'Model',
        metadata: { name, namespace },
        spec: {
          protocol: 'openai-responses',
          apiFormat: 'responses',
          isWeworkAvailable: true,
          modelConfig: {
            env: {
              model: 'openai',
              model_id,
              api_key: 'mock-api-key',
              OPENAI_API_KEY: 'mock-api-key',
              base_url: server + '/v1',
            },
          },
        },
      },
    })
    expect(response.ok(), 'Create ' + name).toBe(true)
    resources.unshift({ path: 'models/' + name, headers: auth })
    return {
      mode: 'fixed',
      model: {
        runtime: 'codex',
        provider: 'openai',
        model_id,
        source: 'cloud',
        cloud_model: { name, type: 'user', namespace, resource_user_id: userId },
      },
    }
  }
  // A same-name personal model must not satisfy a denied foreign reference.
  const leader = await create(prefix + '-main', 'gpt-5.1-codex', headers, owner)
  const worker = await create(prefix + '-member', 'gpt-5.2', headers, owner)
  const denied = await create(prefix + '-main', 'gpt-5.1-codex', other, foreignOwner)
  await runIsolatedDatabasePython(fixture, {
    prefix,
    owner,
    action: 'seed',
    policies: { leader, worker, denied },
  })
  return { leader, worker }
}

export async function createRoutingTeam(
  request: APIRequestContext,
  headers: Headers,
  name: string,
  ids: number[],
  resources: Cleanup
) {
  const response = await request.post(base + '/api/teams', {
    headers,
    data: {
      name,
      namespace,
      bind_mode: ['chat'],
      is_active: true,
      requires_workspace: false,
      bots: ids.map((bot_id, index) => ({
        bot_id,
        role: index ? 'worker' : 'leader',
        bot_prompt: '',
      })),
      workflow: ids.length > 1 ? { mode: 'coordinate', leader_bot_id: ids[0] } : { mode: 'solo' },
    },
  })
  expect(response.ok(), await response.text()).toBe(true)
  resources.unshift({ path: 'teams/' + name, headers })
  return Number((await response.json()).id)
}

export async function checkRoutingEdits(
  page: Page,
  prefix: string,
  owner: number,
  teamId: number,
  botId: number,
  modelPolicy: object
) {
  await page.goto('/resource-library?tab=mine&type=agent&source=mine', {
    waitUntil: 'domcontentloaded',
  })
  const search = page.getByTestId('resource-library-header-search-input')
  await expect(page.locator('[data-testid^=edit-team-button-]').first()).toBeAttached({
    timeout: 15000,
  })
  await search.fill(prefix)
  await search.press('Enter')
  const dialog = page.getByTestId('team-edit-dialog')
  const prompt = dialog.getByTestId('simple-prompt-textarea')
  const usePolicy = dialog.getByTestId('simple-model-select-use-policy')
  for (const rebind of [false, true]) {
    await page.getByTestId('edit-team-button-' + teamId).click({ timeout: 10000 })
    await expect(usePolicy).toBeVisible({ timeout: 10000 })
    await expect(prompt).toHaveValue(prefix + (rebind ? '-edited' : '-original'))
    if (rebind) await usePolicy.click()
    else await prompt.fill(prefix + '-edited')
    const updated = page.waitForResponse(
      r => r.request().method() === 'PUT' && new URL(r.url()).pathname === '/api/bots/' + botId,
      { timeout: 10000 }
    )
    await dialog.getByRole('button', { name: /^(Save|保存)$/ }).click()
    expect((await updated).ok(), 'Persist bot edit').toBe(true)
    await expect(dialog).toBeHidden({ timeout: 10000 })
    const state = JSON.parse(
      await runIsolatedDatabasePython(fixture, { prefix, owner, action: 'read' })
    )
    expect(state).toMatchObject({
      execution_policy: { mode: 'user_select' },
      model_policy: modelPolicy,
      modelRef: rebind ? null : { name: prefix + '-expired', namespace },
    })
  }
}

export async function checkDeniedRouting(
  request: APIRequestContext,
  headers: Headers,
  prefix: string,
  owner: number,
  createdTaskIds: Set<number>
) {
  const response = await request.post(base + '/api/v1/responses', {
    headers,
    timeout: 15000,
    data: { model: 'default#' + prefix + '-denied', input: prefix + '-forbidden', stream: false },
  })
  const task = JSON.parse(
    await runIsolatedDatabasePython(fixture, { prefix, owner, action: 'rejected' })
  )
  createdTaskIds.add(Number(task.id))
  expect(response.status(), await response.text()).toBe(400)
  expect(await response.text()).toMatch(/model.*not found/i)
  expect(task.status).toBe('FAILED')
}
