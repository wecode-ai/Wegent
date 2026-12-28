// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
const RELEASES = '/api/admin/connector-releases'
const MARKETPLACE = '/api/admin/connector-marketplace'
const RUNTIME_DIR = resolve(__dirname, '../../../../piece-runtime')
const MATH = 'ap-e2e-math'
const GITHUB = 'ap-e2e-github'
const CREDENTIALS = `/api/connector-apps/${GITHUB}/credentials`
const TIMEOUT = 5000
// Only installation needs network access to download the package from npm.
const DOWNLOAD_TIMEOUT = 20_000

interface Profile {
  slug: string
  enabled: boolean
  revision: string
}

// Keep these stories on one Playwright worker and one pair of ports, even with fullyParallel.
test.describe.configure({ mode: 'default' })
const services: ChildProcess[] = []
let temporaryLibrary: string | undefined
let marketplaceLibrary: string | undefined
test.beforeAll(async () => {
  if (process.env.E2E_START_PIECE_RUNTIME !== '1') return
  test.setTimeout(120_000)
  const cwd = RUNTIME_DIR
  const url = new URL(process.env.PIECE_RUNTIME_URL!)
  const installer = new URL(process.env.PIECE_INSTALLER_URL!)
  execFileSync('npm', ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd,
    stdio: 'inherit',
    timeout: 60_000,
  })
  // Run the standalone Node unit and protocol suite once. Its pretest builds the catalog.
  execFileSync('npm', ['test'], { cwd, stdio: 'inherit', timeout: 50_000 })
  const example = resolve(cwd, '../examples/activepieces/browser-approvals')
  execFileSync('npm', ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: example,
    stdio: 'inherit',
    timeout: 30_000,
  })
  execFileSync(
    process.execPath,
    ['--test', '../piece-browser/test/*.test.mjs', resolve(example, 'test/*.test.mjs')],
    { cwd, stdio: 'inherit', timeout: 20_000 }
  )
  temporaryLibrary = mkdtempSync(resolve(tmpdir(), 'wegent-piece-library-'))
  marketplaceLibrary = mkdtempSync(resolve(tmpdir(), 'wegent-piece-marketplace-'))
  await Promise.all([
    startService('server.mjs', url, temporaryLibrary, marketplaceLibrary),
    startService('installer.mjs', installer, marketplaceLibrary),
  ])
})

async function startService(script: string, url: URL, library: string, marketplace?: string) {
  const service = spawn(process.execPath, [script], {
    cwd: RUNTIME_DIR,
    env: {
      NODE_ENV: 'test',
      PORT: url.port,
      PIECE_RUNTIME_KEY: process.env.PIECE_RUNTIME_KEY,
      PIECE_LIBRARY_DIR: library,
      PIECE_MARKETPLACE_DIR: marketplace,
    },
    stdio: 'inherit',
  })
  services.push(service)
  await expect
    .poll(
      async () => {
        if (service.exitCode !== null || service.signalCode !== null)
          throw new Error(`${script} exited before readiness`)
        const response = await fetch(new URL('/healthz', url), {
          signal: AbortSignal.timeout(1000),
        }).catch(() => undefined)
        return response?.ok
      },
      { timeout: TIMEOUT, message: `waiting for the local ${script} health check` }
    )
    .toBe(true)
}

test.afterAll(async () => {
  try {
    await Promise.all(
      services.map(async service => {
        if (service.exitCode !== null || service.signalCode !== null) return
        const closed = once(service, 'close', { signal: AbortSignal.timeout(TIMEOUT) })
        service.kill('SIGTERM')
        await closed
      })
    )
  } finally {
    if (temporaryLibrary) rmSync(temporaryLibrary, { recursive: true })
    if (marketplaceLibrary) rmSync(marketplaceLibrary, { recursive: true })
  }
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
  const call = (name: string, args: Record<string, unknown>) =>
    request.post(`${API}/api/connector-runtime/call`, {
      headers,
      timeout: TIMEOUT,
      data: { name, arguments: args },
    })
  return {
    discover: (slug: string) =>
      request.get(`${API}/api/connector-runtime/tools`, {
        headers: { ...headers, 'X-Connector-App': slug },
        timeout: TIMEOUT,
      }),
    call,
    calculate: (tool: string) => call(`${MATH}__${tool}`, { first_number: 19, second_number: 23 }),
  }
}

async function checkCredentials(user: ApiClient, status: string, secrets: string[], slug = GITHUB) {
  const result =
    await user.get<Array<{ slug: string; credential_revision?: string }>>('/api/connector-apps')
  expect(result.status).toBe(200)
  const serialized = JSON.stringify(result.data)
  for (const secret of secrets) expect(serialized.includes(secret)).toBe(false)
  const github = result.data!.find(app => app.slug === slug)
  expect(github).toMatchObject({
    credential_revision: expect.any(String),
    connection: { status },
  })
  return github!.credential_revision!
}

async function fillCredentials(page: Page, value: string, slug = GITHUB, capture?: string) {
  await page.getByTestId(`edit-connector-credentials-${slug}`).click({ timeout: TIMEOUT })
  const dialog = page.getByTestId('connector-credentials-dialog')
  const input = dialog.getByTestId('connector-credential-token')
  await expect(input).toHaveAttribute('type', 'password', { timeout: TIMEOUT })
  await expect(input).toHaveValue('', { timeout: TIMEOUT })
  if (capture) await screenshot(page, capture)
  await input.fill(value)
}

async function submitCredentials(
  page: Page,
  value: string,
  revision: string,
  status: 200 | 409,
  slug = GITHUB
) {
  // A replacement leaves the disconnect button visible during the catalog refresh.
  const [catalog, response] = await Promise.all([
    page.waitForResponse(
      res =>
        new URL(res.url()).pathname === '/api/connector-apps' && res.request().method() === 'GET',
      { timeout: TIMEOUT }
    ),
    mutate(
      page,
      'save-connector-credentials',
      `/api/connector-apps/${slug}/credentials`,
      'PUT',
      status
    ),
  ])
  expect(catalog.status()).toBe(200)
  expect((await catalog.text()).includes(value)).toBe(false)
  expect(response.request().postDataJSON()).toEqual({ fields: { token: value }, revision })
  expect((await response.text()).includes(value)).toBe(false)
  await expect(page.getByTestId('connector-credentials-dialog')).toBeHidden({ timeout: TIMEOUT })
  await expect(page.getByTestId(`disconnect-connector-app-${slug}`)).toBeVisible({
    visible: status === 200,
    timeout: TIMEOUT,
  })
}

async function participants(browser: Browser, request: APIRequestContext, baseURL: string) {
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
    storageState: buildStorageState(baseURL, token, getJwtExpiryMs(token)),
  })
  return { admin, member, client, other, memberPage }
}

// Undo only activations this test still owns. Clear any grant left by an interrupted flow.
async function deactivateProfiles(
  admin: ApiClient,
  member: ApiClient,
  activated: Map<string, string>,
  github?: string
) {
  for (const [slug, revision] of activated) {
    if (slug === github) {
      expect((await member.delete(`/api/connector-apps/${slug}/connection`)).status).toBe(204)
    }
    const result = await admin.put(`${PROFILES}/${slug}`, { enabled: false, revision })
    expect(result.status).toBe(200)
  }
}

test('a member connects a single assistant without publishing a system app', async ({
  request,
}) => {
  const member = createApiClient(request)
  const other = createApiClient(request)
  expect((await member.login(REGULAR_USER.username, REGULAR_USER.password, 1)).status).toBe(200)
  expect((await other.login(ADMIN_USER.username, ADMIN_USER.password, 1)).status).toBe(200)
  const base = '/api/assistant-connectors'
  const owner = (await member.get<{ id: number }>('/api/users/me')).data!.id
  const assistant_id = randomUUID()
  const scope = { assistant_id, user_id: owner }
  const runtime = await runtimeClient(request, member)
  const installed: string[] = []

  async function install(piece: string, action: string) {
    const page = await member.post<{
      items: { piece: string; available: boolean; version: string; revision: string }[]
    }>(`${base}/search`, { query: piece, offset: 0 })
    expect(page.status).toBe(200)
    const offer = page.data!.items.find(item => item.piece === piece)
    expect(offer?.available).toBe(true)
    const selection = {
      assistant_id,
      piece,
      version: offer!.version,
      revision: offer!.revision,
      tools: [action],
    }
    if (piece === 'math-helper') {
      const stale = await member.post(`${base}/install`, { ...selection, revision: '0'.repeat(64) })
      expect(stale.status).toBe(409)
    }
    const result = await member.post<{
      app: { slug: string; credential_revision: string }
      watches: { name: string }[]
    }>(`${base}/install`, selection)
    expect(result.status).toBe(200)
    installed.push(result.data!.app.slug)
    return result.data!
  }

  try {
    const { app } = await install('math-helper', 'addition_math')
    const call = {
      ...scope,
      name: `${app.slug}__addition_math`,
      arguments: { first_number: 19, second_number: 23 },
    }
    expect((await member.post(`${base}/call`, call)).data).toMatchObject({
      is_error: false,
      content: [{ type: 'text', text: '42' }],
    })
    expect((await runtime.discover(app.slug)).status()).toBe(404)
    expect(
      (await member.post(`${base}/call`, { ...call, assistant_id: randomUUID() })).status
    ).toBe(404)
    expect((await other.post(`${base}/call`, call)).status).toBe(403)
    expect((await other.post(`${base}/list`, { assistant_id })).data).toEqual({ items: [] })
    expect(
      (await member.post(`${base}/call`, { ...call, name: `${app.slug}__subtraction_math` })).status
    ).toBe(403)

    // The real grant is exercised through discovery. No synthetic credential leaves Wegent.
    const git = await install('github', 'get_issue_ai')
    expect(git.watches).toMatchObject([{ name: 'get_issue_ai' }])
    const path = `/api/connector-apps/${git.app.slug}`
    const credentials = { fields: { token: randomUUID() }, revision: git.app.credential_revision }
    expect((await member.put(`${path}/credentials`, credentials)).status).toBe(200)
    const tools = () => member.post<{ tools: { name: string }[] }>(`${base}/tools`, scope)
    expect((await tools()).data!.tools.map(tool => tool.name)).toContain(
      `${git.app.slug}__get_issue_ai`
    )
    expect((await member.delete(`${path}/connection`)).status).toBe(204)
    expect((await tools()).data!.tools.map(tool => tool.name)).toEqual([call.name])
    expect((await member.put(`${path}/credentials`, credentials)).status).toBe(409)

    // The selected package isn't a compiled runtime preset. The member must
    // be able to install and invoke the reviewed npm version independently.
    const parser = await install('json', 'convert_text_to_json')
    const parse = {
      ...scope,
      name: `${parser.app.slug}__convert_text_to_json`,
      arguments: { text: '42' },
    }
    expect((await member.post(`${base}/call`, parse)).data).toMatchObject({
      is_error: false,
      content: [{ type: 'text', text: '42' }],
    })
    expect((await member.post(`${base}/observe`, parse)).status).toBe(422)
    expect((await runtime.discover(parser.app.slug)).status()).toBe(404)
  } finally {
    for (const slug of installed) {
      expect((await member.post(`${base}/remove`, { assistant_id, slug })).status).toBe(200)
    }
  }
  expect((await member.post(`${base}/tools`, scope)).data).toEqual({ tools: [] })
})

test('a private deployment shares selected actions while keeping grants personal', async ({
  page,
  browser,
  request,
  baseURL,
}) => {
  const { admin, member, client, other, memberPage } = await participants(
    browser,
    request,
    baseURL!
  )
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
    await deactivateProfiles(admin, member, activated, GITHUB)
  }
})

interface Release {
  digest: string
  piece: string
  version: string
}

const githubReview = {
  auth: { type: 'SECRET_TEXT' },
  host: 'api.github.com',
  method: 'GET',
  tools: ['get_issue_ai', 'get_repository'],
  outputs: { get_issue_ai: ['id', 'number', 'title'], get_repository: ['id', 'full_name'] },
}
const jsonReview = { tools: ['convert_text_to_json'] }

function publish(packageName: string, review: typeof githubReview | typeof jsonReview): Release {
  const library = temporaryLibrary ?? process.env.E2E_PIECE_LIBRARY_DIR
  if (!library)
    throw new Error('Set E2E_START_PIECE_RUNTIME=1 or supply an isolated E2E_PIECE_LIBRARY_DIR')
  const dir = resolve(RUNTIME_DIR, 'node_modules', packageName)
  const cli = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, ['import.mjs', ...args], {
        cwd: RUNTIME_DIR,
        encoding: 'utf8',
        env: { NODE_ENV: 'test' },
        timeout: TIMEOUT,
      })
    )
  const inspected = cli('inspect', dir)
  const file = test.info().outputPath(`${inspected.piece}-${inspected.version}.json`)
  writeFileSync(file, JSON.stringify({ ...inspected.review, ...review }))
  const release = cli('publish', dir, file, library)
  expect(release).toMatchObject({
    digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    piece: inspected.piece,
    version: inspected.version,
    tool_count: review.tools.length,
  })
  return release
}

// Review captures are opt-in, local only, and taken before filling or after closing secret forms.
async function screenshot(page: Page, name: string, focus?: string) {
  const dir = process.env.E2E_PIECE_SCREENSHOT_DIR
  if (!dir) return
  if (focus) await page.getByTestId(focus).scrollIntoViewIfNeeded({ timeout: TIMEOUT })
  await page.screenshot({
    path: resolve(dir, name + '.png'),
    timeout: TIMEOUT,
    animations: 'disabled',
    mask: [page.getByText(/[^\s@]+@[^\s@]+\.[^\s@]+/), page.locator('input[type="email"]')],
    maskColor: '#94a3b8',
  })
}

async function importRelease(
  page: Page,
  active: Map<string, string>,
  { digest, piece, version }: Release,
  slug: string,
  tool: string,
  capture: string
) {
  const revision = active.get(slug)
  const open = revision ? `edit-connector-profile-${slug}` : 'open-connector-import'
  await page.getByTestId(open).click({ timeout: TIMEOUT })
  const option = page.getByTestId(`connector-release-${digest}`)
  await expect(option).toBeVisible({ timeout: TIMEOUT })
  if (piece === 'json') await screenshot(page, '02-admin-library')
  if (revision) await screenshot(page, capture + '-versions')
  await option.click({ timeout: TIMEOUT })
  if (!revision) {
    const identifier = page.getByTestId('import-connector-slug')
    await expect(identifier).toHaveValue(`ap-${piece}`, { timeout: TIMEOUT })
    await identifier.fill(slug, { timeout: TIMEOUT })
    await page
      .getByTestId('import-connector-name')
      .fill(piece === 'json' ? 'JSON Parser' : 'GitHub Insights', { timeout: TIMEOUT })
    await expect(page.getByTestId('confirm-connector-import')).toBeDisabled({ timeout: TIMEOUT })
  }
  if (piece === 'json') {
    await page.getByTestId('import-connector-visibility').click({ timeout: TIMEOUT })
    await page.getByTestId('import-visibility-roles').click({ timeout: TIMEOUT })
    await page.getByTestId('import-connector-roles').fill(REGULAR_USER.role, { timeout: TIMEOUT })
  }
  const actions = piece === 'json' ? jsonReview.tools : githubReview.tools
  for (const name of actions) {
    await page.getByTestId(`import-tool-${name}`).setChecked(name === tool, { timeout: TIMEOUT })
  }
  await expect(page.getByTestId('confirm-connector-import')).toBeEnabled({ timeout: TIMEOUT })
  await screenshot(page, capture)
  const response = await mutate(
    page,
    'confirm-connector-import',
    `${RELEASES}/${digest}/import`,
    'POST'
  )
  const profile = await response.json()
  active.set(slug, profile.revision)
  expect(profile).toMatchObject({
    slug,
    enabled: true,
    release: { digest, piece, version },
    allowed_roles: piece === 'json' ? [REGULAR_USER.role] : [],
    tools: [tool],
    revision: expect.any(String),
  })
  expect(profile.revision).not.toBe(revision)
  await expect(page.getByTestId('confirm-connector-import')).toBeHidden({ timeout: TIMEOUT })
  const card = page.getByTestId(`connector-profile-${slug}`)
  await expect(card).toContainText(version, { timeout: TIMEOUT })
  await expect(card).toContainText(tool, { timeout: TIMEOUT })
}

async function findMarketplaceJson(page: Page, installed: boolean) {
  const dialog = page.getByTestId('connector-marketplace-dialog')
  const query = 'JSON'
  const [result] = await Promise.all([
    page.waitForResponse(
      res => {
        if (
          new URL(res.url()).pathname !== `${MARKETPLACE}/search` ||
          res.request().method() !== 'POST'
        )
          return false
        // Opening the catalog and going back both start an independent All request.
        const body = res.request().postDataJSON()
        return body.query === query && body.installed === installed
      },
      { timeout: TIMEOUT }
    ),
    installed
      ? dialog.getByTestId('marketplace-installed').click({ timeout: TIMEOUT })
      : dialog.getByTestId('marketplace-search').fill(query, { timeout: TIMEOUT }),
  ])
  expect(
    result.status(),
    installed ? 'list installed packages' : 'search the offline catalog'
  ).toBe(200)
  const { items }: { items: { package: string; version: string; installed: boolean }[] } =
    await result.json()
  const pkg = '@activepieces/piece-json'
  const entry = items.find(item => item.package === pkg)
  expect(entry).toMatchObject({ installed, version: expect.any(String) })
  const version = entry!.version
  const item = dialog.getByTestId(`marketplace-item-json-${version}`)
  await expect(item).toContainText(pkg, { timeout: TIMEOUT })
  return {
    identity: { package: pkg, version },
    button: item.getByTestId('marketplace-install-json'),
  }
}

// Run before the CLI story so the runtime cannot serve a matching release from its other library.
test('an administrator finds JSON offline, installs it from npm and a member runs it', async ({
  page,
  browser,
  request,
  baseURL,
}) => {
  const { admin, member, client, memberPage } = await participants(browser, request, baseURL!)
  const active = new Map<string, string>()
  const slug = `ap-market-${randomUUID().slice(0, 8)}`
  const tool = 'convert_text_to_json'
  const search = { query: 'JSON', installed: false, offset: 0 }
  const dialog = page.getByTestId('connector-marketplace-dialog')

  try {
    const installed = await test.step('Only an administrator can search and install', async () => {
      expect((await member.post(`${MARKETPLACE}/search`, search)).status).toBe(403)
      await page.goto('/admin?tab=connector-apps', { waitUntil: 'domcontentloaded' })
      await page.getByTestId('open-connector-marketplace').click({ timeout: TIMEOUT })
      const { identity, button } = await findMarketplaceJson(page, false)
      expect((await member.post(`${MARKETPLACE}/install`, identity)).status).toBe(403)
      await screenshot(page, '20-admin-marketplace-json')
      const [response] = await Promise.all([
        page.waitForResponse(
          res =>
            new URL(res.url()).pathname === `${MARKETPLACE}/install` &&
            res.request().method() === 'POST',
          { timeout: DOWNLOAD_TIMEOUT }
        ),
        button.click({ timeout: TIMEOUT }),
      ])
      expect(response.status(), 'download the JSON package from npm').toBe(200)
      const detail = await response.json()
      expect(detail).toMatchObject({ ...identity, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
      await expect(dialog.getByTestId(`marketplace-tool-${tool}`)).toBeVisible({ timeout: TIMEOUT })
      return { ...identity, sha256: detail.sha256 }
    })

    await test.step('Reopen the installed version and enable only text-to-JSON', async () => {
      const review = { ...installed, tools: [tool], outputs: {} }
      expect((await member.post(`${MARKETPLACE}/publish`, review)).status).toBe(403)
      expect((await client.discover(slug)).status()).toBe(404)
      await dialog.getByTestId('marketplace-back').click({ timeout: TIMEOUT })
      const { identity, button } = await findMarketplaceJson(page, true)
      expect(installed).toMatchObject(identity)
      await screenshot(page, '21-admin-marketplace-installed')
      await button.click({ timeout: TIMEOUT })
      // The first action is preselected, but the provider controls the action order.
      await dialog.getByRole('checkbox', { checked: true }).uncheck({ timeout: TIMEOUT })
      await dialog.getByTestId(`marketplace-tool-${tool}`).check({ timeout: TIMEOUT })
      await dialog.getByTestId('marketplace-advanced').click({ timeout: TIMEOUT })
      await dialog.getByTestId('import-connector-slug').fill(slug, { timeout: TIMEOUT })
      await screenshot(page, '22-admin-marketplace-enable')
      const [activation, publication] = await Promise.all([
        page.waitForResponse(
          res =>
            new URL(res.url()).pathname.startsWith(`${RELEASES}/`) &&
            res.request().method() === 'POST' &&
            res.request().postDataJSON().slug === slug,
          { timeout: TIMEOUT }
        ),
        mutate(page, 'marketplace-publish', `${MARKETPLACE}/publish`, 'POST'),
      ])
      expect(activation.status(), 'activate the published JSON tool').toBe(200)
      const profile = await activation.json()
      active.set(slug, profile.revision)
      expect(publication.request().postDataJSON()).toEqual(review)
      const release = await publication.json()
      expect(new URL(activation.url()).pathname).toBe(`${RELEASES}/${release.digest}/import`)
      expect(profile).toMatchObject({
        slug,
        enabled: true,
        tools: [tool],
        revision: expect.any(String),
        release: { piece: 'json', version: installed.version, digest: release.digest },
      })
      await expect(dialog).toBeHidden({ timeout: TIMEOUT })
      await expect(page.getByTestId(`connector-profile-${slug}`)).toContainText(tool, {
        timeout: TIMEOUT,
      })
      await screenshot(page, '23-admin-marketplace-enabled', `connector-profile-${slug}`)
    })

    await test.step('A member can use the newly enabled tool without restarting the runtime', async () => {
      await memberPage.goto('/settings?tab=integrations', { waitUntil: 'domcontentloaded' })
      await expect(memberPage.getByTestId(`connector-app-connection-${slug}`)).toBeVisible({
        timeout: TIMEOUT,
      })
      await screenshot(memberPage, '24-member-marketplace-json', `connector-app-connection-${slug}`)
      const result = await client.call(`${slug}__${tool}`, { text: '42' })
      expect(result.status()).toBe(200)
      expect(await result.json()).toMatchObject({
        is_error: false,
        content: [{ type: 'text', text: '42' }],
      })
    })
  } finally {
    await memberPage.close()
    await deactivateProfiles(admin, member, active)
  }
})

test('an administrator imports, upgrades and rolls back live pieces for a member', async ({
  page,
  browser,
  request,
  baseURL,
}) => {
  const { admin, member, client, other, memberPage } = await participants(
    browser,
    request,
    baseURL!
  )
  const active = new Map<string, string>()
  const suffix = randomUUID().slice(0, 8)
  const json = `ap-json-${suffix}`
  const github = `ap-github-${suffix}`
  const secrets = [`synthetic-${randomUUID()}`, `synthetic-${randomUUID()}`]
  const mobile = { width: 390, height: 844 }

  async function connect(index: number, tool: string, before: string, form: string, after: string) {
    expect((await client.discover(github)).status()).toBe(401)
    const revision = await checkCredentials(member, 'disconnected', secrets, github)
    await memberPage.goto('/settings?tab=integrations', { waitUntil: 'domcontentloaded' })
    await expect(memberPage.getByTestId(`connector-app-connection-${json}`)).toContainText(
      'JSON Parser',
      { timeout: TIMEOUT }
    )
    await expect(memberPage.getByTestId(`edit-connector-credentials-${github}`)).toBeEnabled({
      timeout: TIMEOUT,
    })
    await expect(memberPage.getByTestId(`disconnect-connector-app-${github}`)).toBeHidden({
      timeout: TIMEOUT,
    })
    await screenshot(memberPage, before, `connector-app-connection-${github}`)
    await fillCredentials(memberPage, secrets[index], github, form)
    await submitCredentials(memberPage, secrets[index], revision, 200, github)
    await screenshot(memberPage, after, `disconnect-connector-app-${github}`)
    const saved = await checkCredentials(member, 'connected', secrets, github)
    expect(saved).not.toBe(revision)
    expect(await checkCredentials(admin, 'disconnected', secrets, github)).not.toBe(saved)
    expect((await other.discover(github)).status()).toBe(401)
    // Discover only. Never send a synthetic credential to a provider.
    const discovered = await client.discover(github)
    expect(discovered.status()).toBe(200)
    expect((await discovered.json()).tools).toEqual([
      expect.objectContaining({ name: `${github}__${tool}` }),
    ])
    return saved
  }

  try {
    const previous =
      await test.step('Publish into a running library and execute a newly imported JSON action', async () => {
        expect((await member.get(RELEASES)).status).toBe(403)
        const requests: string[] = []
        page.on('request', req => {
          const path = new URL(req.url()).pathname
          if (path.startsWith(RELEASES)) requests.push(path)
        })
        await page.setViewportSize({ width: 1440, height: 960 })
        await page.goto('/admin?tab=connector-apps', { waitUntil: 'domcontentloaded' })
        await expect(page.getByTestId(`connector-profile-${MATH}`)).toBeVisible({
          timeout: TIMEOUT,
        })
        await screenshot(page, '01-admin-profiles', 'open-connector-import')
        const local = publish('@activepieces/piece-json', jsonReview)
        const release = publish('piece-github-previous', githubReview)
        const detail = `${RELEASES}/${local.digest}`
        const selection = {
          slug: json,
          name: 'JSON Parser',
          ...jsonReview,
          auth_type: 'none',
          allowed_roles: [],
          revision: null,
        }
        expect((await member.get(detail)).status).toBe(403)
        expect((await member.post(`${detail}/import`, selection)).status).toBe(403)
        expect((await admin.post(`${detail}/import`, { ...selection, slug: MATH })).status).toBe(
          409
        )
        expect((await client.discover(json)).status()).toBe(404)
        expect(requests).toEqual([])
        await importRelease(page, active, local, json, 'convert_text_to_json', '03-admin-json')
        expect(requests).toEqual([RELEASES, detail, `${detail}/import`])
        expect((await other.discover(json)).status()).toBe(404)
        // The ordinary editor must never take ownership of a managed activation.
        const catalog = '/api/admin/connector-apps'
        const all = await admin.get<{ id: number; slug: string; managed?: boolean }[]>(catalog)
        expect(all.status).toBe(200)
        const installed = all.data!.find(app => app.slug === json)
        expect(installed?.managed).toBe(true)
        const editable = await admin.get<{ slug: string }[]>(catalog + '?editable=true')
        expect(editable.status).toBe(200)
        expect(editable.data!.some(app => app.slug === json)).toBe(false)
        const ordinary = `${catalog}/${installed!.id}`
        expect((await admin.patch(ordinary, { enabled: false })).status).toBe(409)
        expect((await admin.delete(ordinary)).status).toBe(409)
        await screenshot(page, '04-admin-json-enabled', `connector-profile-${json}`)
        const result = await client.call(`${json}__convert_text_to_json`, { text: '42' })
        expect(result.status()).toBe(200)
        expect(await result.json()).toMatchObject({
          is_error: false,
          content: [{ type: 'text', text: '42' }],
        })
        expect((await client.call(`${json}__convert_json_to_text`, {})).status()).toBe(403)
        return release
      })

    const initial = await test.step('Import one GitHub tool and save a private grant', async () => {
      await importRelease(page, active, previous, github, 'get_repository', '05-admin-github')
      await screenshot(page, '06-admin-github-enabled', `connector-profile-${github}`)
      return connect(
        0,
        'get_repository',
        '07-member-apps',
        '08-member-credential',
        '09-member-connected'
      )
    })

    const upgraded =
      await test.step('Select a newer version and another tool, then reconnect on mobile', async () => {
        const latest = publish('@activepieces/piece-github', githubReview)
        expect(latest.version).not.toBe(previous.version)
        expect((await client.discover(github)).status()).toBe(200)
        const revision = active.get(github)
        await importRelease(page, active, latest, github, 'get_issue_ai', '10-admin-upgrade')
        const stale = await admin.post(`${RELEASES}/${previous.digest}/import`, {
          slug: github,
          name: 'GitHub Insights',
          tools: ['get_repository'],
          auth_type: 'bearer',
          allowed_roles: [],
          revision,
        })
        expect(stale.status).toBe(409)
        await screenshot(page, '11-admin-upgraded', `connector-profile-${github}`)
        await memberPage.setViewportSize(mobile)
        return connect(
          1,
          'get_issue_ai',
          '12-mobile-apps',
          '13-mobile-credential',
          '14-mobile-connected'
        )
      })

    await test.step('Rollback on mobile never restores an old grant', async () => {
      await page.setViewportSize(mobile)
      await importRelease(page, active, previous, github, 'get_repository', '15-mobile-rollback')
      await screenshot(page, '16-mobile-rolled-back', `connector-profile-${github}`)
      expect((await client.discover(github)).status()).toBe(401)
      const fresh = await checkCredentials(member, 'disconnected', secrets, github)
      expect([initial, upgraded]).not.toContain(fresh)
      await memberPage.reload({ waitUntil: 'domcontentloaded' })
      await expect(memberPage.getByTestId(`edit-connector-credentials-${github}`)).toBeEnabled({
        timeout: TIMEOUT,
      })
      await expect(memberPage.getByTestId(`disconnect-connector-app-${github}`)).toBeHidden({
        timeout: TIMEOUT,
      })
      await screenshot(memberPage, '17-mobile-revoked', `connector-app-connection-${github}`)
    })

    await test.step('An existing runtime token follows disable and re-enable immediately', async () => {
      let revision = active.get(json)
      for (const enabled of [false, true]) {
        const response = await mutate(
          page,
          `toggle-connector-profile-${json}`,
          `${PROFILES}/${json}`
        )
        const profile = await response.json()
        expect(profile).toMatchObject({ slug: json, enabled, revision: expect.any(String) })
        expect(profile.revision).not.toBe(revision)
        revision = profile.revision
        if (enabled) active.set(json, profile.revision)
        else active.delete(json)
        expect((await client.discover(json)).status()).toBe(enabled ? 200 : 404)
        await screenshot(
          page,
          enabled ? '19-mobile-enabled' : '18-mobile-disabled',
          `connector-profile-${json}`
        )
      }
    })
  } finally {
    await memberPage.close()
    await deactivateProfiles(admin, member, active, github)
  }
})
