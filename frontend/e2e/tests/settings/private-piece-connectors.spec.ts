// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { ADMIN_USER, REGULAR_USER } from '../../config/test-users'
import {
  createApiClient,
  createBackendRequestHeaders,
  type ApiClient,
} from '../../utils/api-client'
import { buildStorageState, getJwtExpiryMs } from '../../utils/auth-state'

const API = process.env.E2E_API_URL || 'http://localhost:8000'
const PROFILES = '/api/admin/connector-profiles'
const MATH = 'ap-e2e-math'
const GITHUB = 'ap-e2e-github'
const CREDENTIALS = `/api/connector-apps/${GITHUB}/credentials`
const TIMEOUT = 5000

interface Profile {
  slug: string
  enabled: boolean
  revision: string
}

// Let Playwright select the shard. Local runs can use an already running private runtime.
let runtime: ChildProcess | undefined
test.beforeAll(async () => {
  if (process.env.E2E_START_PIECE_RUNTIME !== '1') return
  test.setTimeout(120_000)
  const cwd = resolve(__dirname, '../../../../piece-runtime')
  const url = new URL(process.env.PIECE_RUNTIME_URL!)
  execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd,
    stdio: 'inherit',
    timeout: 60_000,
  })
  // Run the standalone Node unit and protocol suite once. Its pretest builds the catalog.
  execFileSync('npm', ['test'], { cwd, stdio: 'inherit', timeout: 50_000 })
  runtime = spawn(process.execPath, ['server.mjs'], {
    cwd,
    env: { NODE_ENV: 'test', PORT: url.port, PIECE_RUNTIME_KEY: process.env.PIECE_RUNTIME_KEY },
    stdio: 'inherit',
  })
  await expect
    .poll(
      async () => {
        if (runtime?.exitCode !== null) throw new Error('Piece runtime exited before readiness')
        const response = await fetch(new URL('/healthz', url), {
          signal: AbortSignal.timeout(1000),
        }).catch(() => undefined)
        return response?.ok
      },
      { timeout: TIMEOUT, message: 'waiting for the local Piece runtime health check' }
    )
    .toBe(true)
})

test.afterAll(async () => {
  if (!runtime || runtime.exitCode !== null || runtime.signalCode !== null) return
  const closed = once(runtime, 'close', { signal: AbortSignal.timeout(TIMEOUT) })
  runtime.kill('SIGTERM')
  await closed
})

async function mutate(page: Page, button: string, path: string, method = 'PUT', status = 200) {
  const [response] = await Promise.all([
    page.waitForResponse(
      res => new URL(res.url()).pathname === path && res.request().method() === method,
      { timeout: TIMEOUT }
    ),
    page.getByTestId(button).click({ timeout: TIMEOUT }),
  ])
  expect(response.status(), `${method} ${path}`).toBe(status)
  return response
}

async function runtimeClient(request: APIRequestContext, user: ApiClient) {
  const response = await user.post<{ access_token: string }>('/api/connector-runtime/token')
  expect(response.status).toBe(200)
  const headers = createBackendRequestHeaders(response.data!.access_token)
  return {
    discover: (slug: string) =>
      request.get(`${API}/api/connector-runtime/tools`, {
        headers: { ...headers, 'X-Connector-App': slug },
        timeout: TIMEOUT,
      }),
    calculate: (tool: string) =>
      request.post(`${API}/api/connector-runtime/call`, {
        headers,
        timeout: TIMEOUT,
        data: { name: `${MATH}__${tool}`, arguments: { first_number: 19, second_number: 23 } },
      }),
  }
}

async function checkCredentials(user: ApiClient, status: string, secrets: string[]) {
  const result =
    await user.get<Array<{ slug: string; credential_revision?: string }>>('/api/connector-apps')
  expect(result.status).toBe(200)
  const serialized = JSON.stringify(result.data)
  for (const secret of secrets) expect(serialized.includes(secret)).toBe(false)
  const github = result.data!.find(app => app.slug === GITHUB)
  expect(github).toMatchObject({
    credential_revision: expect.any(String),
    connection: { status },
  })
  return github!.credential_revision!
}

async function fillCredentials(page: Page, value: string) {
  await page.getByTestId(`edit-connector-credentials-${GITHUB}`).click({ timeout: TIMEOUT })
  const dialog = page.getByTestId('connector-credentials-dialog')
  const input = dialog.getByTestId('connector-credential-token')
  await expect(input).toHaveAttribute('type', 'password', { timeout: TIMEOUT })
  await expect(input).toHaveValue('', { timeout: TIMEOUT })
  await input.fill(value)
}

async function submitCredentials(page: Page, value: string, revision: string, status: 200 | 409) {
  // A replacement leaves the disconnect button visible during the catalog refresh.
  const [catalog, response] = await Promise.all([
    page.waitForResponse(
      res =>
        new URL(res.url()).pathname === '/api/connector-apps' && res.request().method() === 'GET',
      { timeout: TIMEOUT }
    ),
    mutate(page, 'save-connector-credentials', CREDENTIALS, 'PUT', status),
  ])
  expect(catalog.status()).toBe(200)
  expect((await catalog.text()).includes(value)).toBe(false)
  expect(response.request().postDataJSON()).toEqual({ fields: { token: value }, revision })
  expect((await response.text()).includes(value)).toBe(false)
  await expect(page.getByTestId('connector-credentials-dialog')).toBeHidden({ timeout: TIMEOUT })
  await expect(page.getByTestId(`disconnect-connector-app-${GITHUB}`)).toBeVisible({
    visible: status === 200,
    timeout: TIMEOUT,
  })
}

test('a private deployment shares selected actions while keeping grants personal', async ({
  page,
  browser,
  request,
  baseURL,
}) => {
  const admin = createApiClient(request)
  const member = createApiClient(request)
  expect((await admin.login(ADMIN_USER.username, ADMIN_USER.password, 1)).status).toBe(200)
  const login = await member.login(REGULAR_USER.username, REGULAR_USER.password, 1)
  expect(login.status).toBe(200)
  const token = login.data!.access_token
  const client = await runtimeClient(request, member)
  const other = await runtimeClient(request, admin)
  const memberPage = await browser.newPage({
    baseURL,
    storageState: buildStorageState(baseURL!, token, getJwtExpiryMs(token)),
  })
  const activated = new Map<string, string>()
  async function toggle(slug: string, enabled: boolean) {
    const response = await mutate(page, `toggle-connector-profile-${slug}`, `${PROFILES}/${slug}`)
    const profile = await response.json()
    expect(profile).toMatchObject({ slug, enabled, revision: expect.any(String) })
    if (enabled) activated.set(slug, profile.revision)
    else activated.delete(slug)
  }

  try {
    await test.step('Concurrent first publications of the same revision have exactly one winner', async () => {
      expect((await member.get(PROFILES)).status).toBe(403)
      expect((await client.discover(MATH)).status()).toBe(404)
      expect((await client.discover(GITHUB)).status()).toBe(404)
      const deployment = await admin.get<Profile[]>(PROFILES)
      expect(deployment.status).toBe(200)
      const initial = deployment.data!.find(profile => profile.slug === MATH)
      expect(initial).toMatchObject({ enabled: false, revision: expect.any(String) })
      const enable = () =>
        admin.put<Profile>(`${PROFILES}/${MATH}`, { enabled: true, revision: initial!.revision })
      const results = await Promise.all([enable(), enable()])
      const winner = results.find(result => result.status === 200)?.data
      if (winner) activated.set(MATH, winner.revision)
      expect(results.map(result => result.status).sort()).toEqual([200, 409])
      expect(winner).toMatchObject({ slug: MATH, enabled: true, revision: expect.any(String) })
      expect(winner!.revision).not.toBe(initial!.revision)
    })

    await test.step('Only the administrator can publish deployment profiles', async () => {
      await page.goto('/admin?tab=connector-apps', { waitUntil: 'domcontentloaded' })
      const profiles = page.getByTestId('connector-profiles')
      await expect(profiles.getByTestId(`connector-profile-${MATH}`)).toContainText('addition_math')
      await expect(profiles.getByTestId(`connector-profile-${GITHUB}`)).toContainText(
        'get_issue_ai'
      )
      await toggle(MATH, false)
      await toggle(MATH, true)
      const denied = await member.put(`${PROFILES}/${MATH}`, {
        enabled: false,
        revision: activated.get(MATH),
      })
      expect(denied.status).toBe(403)
      await toggle(GITHUB, true)
    })

    await test.step('A member can discover and invoke only the approved local Math action', async () => {
      const tools = await client.discover(MATH)
      expect(tools.status()).toBe(200)
      expect((await tools.json()).tools).toEqual([
        expect.objectContaining({ name: `${MATH}__addition_math`, connector_slug: MATH }),
      ])
      const sum = await client.calculate('addition_math')
      expect(sum.status()).toBe(200)
      expect(await sum.json()).toMatchObject({
        is_error: false,
        content: [{ type: 'text', text: '42' }],
      })
      expect((await client.calculate('subtraction_math')).status()).toBe(403)
    })

    // Only discover GitHub tools. Neither the synthetic values nor actions go to GitHub.
    const secrets = [`synthetic-${randomUUID()}`, `synthetic-${randomUUID()}`]
    const savedRevision =
      await test.step('A member can save and replace a PAT without sharing it with an administrator', async () => {
        expect((await client.discover(GITHUB)).status()).toBe(401)
        await memberPage.goto('/settings?tab=integrations', { waitUntil: 'domcontentloaded' })
        let revision = await checkCredentials(member, 'disconnected', secrets)
        for (const secret of secrets) {
          await fillCredentials(memberPage, secret)
          await submitCredentials(memberPage, secret, revision, 200)
          const updated = await checkCredentials(member, 'connected', secrets)
          expect(updated).not.toBe(revision)
          revision = updated
          expect(await checkCredentials(admin, 'disconnected', secrets)).not.toBe(revision)
          expect((await other.discover(GITHUB)).status()).toBe(401)
          const tools = await client.discover(GITHUB)
          expect(tools.status()).toBe(200)
          expect((await tools.json()).tools).toEqual([
            expect.objectContaining({ name: `${GITHUB}__get_issue_ai` }),
          ])
        }
        return revision
      })

    const freshRevision =
      await test.step('Reactivation invalidates the existing grant and an open credential form', async () => {
        await fillCredentials(memberPage, secrets[0])
        await toggle(GITHUB, false)
        expect((await client.discover(GITHUB)).status()).toBe(404)
        await toggle(GITHUB, true)
        expect((await client.discover(GITHUB)).status()).toBe(401)
        const revision = await checkCredentials(member, 'disconnected', secrets)
        expect(revision).not.toBe(savedRevision)
        await submitCredentials(memberPage, secrets[0], savedRevision, 409)
        expect((await client.discover(GITHUB)).status()).toBe(401)
        return revision
      })

    await test.step('A fresh form can reconnect and revocation prevents stale writes', async () => {
      await fillCredentials(memberPage, secrets[1])
      await submitCredentials(memberPage, secrets[1], freshRevision, 200)
      const revision = await checkCredentials(member, 'connected', secrets)
      expect((await client.discover(GITHUB)).status()).toBe(200)
      const disconnect = memberPage.getByTestId(`disconnect-connector-app-${GITHUB}`)
      await disconnect.click({ timeout: TIMEOUT })
      await mutate(
        memberPage,
        'confirm-disconnect-connector',
        `/api/connector-apps/${GITHUB}/connection`,
        'DELETE',
        204
      )
      await expect(disconnect).toBeHidden({ timeout: TIMEOUT })
      const stale = await member.put(CREDENTIALS, { fields: { token: secrets[0] }, revision })
      expect(stale.status).toBe(409)
      expect(await checkCredentials(member, 'disconnected', secrets)).not.toBe(revision)
      expect((await client.discover(GITHUB)).status()).toBe(401)
    })

    await test.step('An issued runtime token loses access as soon as the administrator disables the profiles', async () => {
      await toggle(MATH, false)
      expect((await client.calculate('addition_math')).status()).toBe(404)
      expect((await client.discover(MATH)).status()).toBe(404)
      await toggle(GITHUB, false)
      expect((await client.discover(GITHUB)).status()).toBe(404)
    })
  } finally {
    await memberPage.close()
    // On failure, undo only the activations this test still owns.
    for (const [slug, revision] of activated) {
      if (slug === GITHUB) {
        expect((await member.delete(`/api/connector-apps/${slug}/connection`)).status).toBe(204)
      }
      const result = await admin.put(`${PROFILES}/${slug}`, { enabled: false, revision })
      expect(result.status).toBe(200)
    }
  }
})
