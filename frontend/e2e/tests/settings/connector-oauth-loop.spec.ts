import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test'
import { ADMIN_USER, REGULAR_USER } from '../../config/test-users'
import { createApiClient } from '../../utils/api-client'
import { buildStorageState, getJwtExpiryMs } from '../../utils/auth-state'
import { createAuthenticatedSocketClient } from '../../../../packages/chat-core/src/socket/authenticatedSocketClient'
import {
  configureToolScenario,
  getScenarioModelBodies,
  waitForTaskTerminal,
} from '../../utils/provider-native-test-support'
import {
  CONNECTOR_OAUTH_ALLOWED_TOOL,
  CONNECTOR_OAUTH_HIDDEN_TOOL,
  CONNECTOR_OAUTH_TOOL_RESULT,
} from '../../utils/mock-connector-oauth-provider'

/**
 * The administrator-published connector flow end to end: real RFC 9728/8414
 * discovery, dynamic client registration, PKCE, the browser redirect, the
 * stored grant, the administrator allowlist, and the refresh/re-authorization
 * states. These protocol integration tests use a simulated OAuth/MCP provider
 * over real HTTP. Compatibility with the live DingTalk service is unverified.
 */

const API_URL = process.env.E2E_API_URL || 'http://localhost:8000'
const MOCK_URL = process.env.MOCK_MODEL_SERVER_URL || 'http://localhost:9999'
const SLUG = `e2e-connector-oauth-${Date.now().toString(36)}`
const OAUTH_SUCCESS_RESULT = 'connector-oauth-result-success'

interface ConnectorConnectionView {
  status: string
  external_account_name: string | null
  last_error: string | null
  tool_count: number
}

interface InstalledAppView {
  slug: string
  callable: boolean
  connection: ConnectorConnectionView
  tool_summaries: Array<{ name: string; raw_tool_name: string | null }>
}

async function authorizeViaApi(
  request: APIRequestContext,
  token: string,
  slug: string
): Promise<void> {
  const started = await request.post(`${API_URL}/api/connector-apps/${slug}/oauth/sessions`, {
    headers: authHeaders(token),
  })
  expect(started.ok(), await started.text()).toBeTruthy()
  const session = (await started.json()) as { authorize_url: string }
  const consent = await request.get(session.authorize_url, { maxRedirects: 0 })
  expect(consent.status()).toBe(302)
  const callback = await request.get(consent.headers().location)
  expect(callback.ok(), await callback.text()).toBeTruthy()
  expect(await callback.text()).toContain(`data-testid="${OAUTH_SUCCESS_RESULT}"`)
}

async function connectorRuntimeToken(request: APIRequestContext, token: string): Promise<string> {
  const response = await request.post(`${API_URL}/api/connector-runtime/token`, {
    headers: authHeaders(token),
  })
  expect(response.ok(), await response.text()).toBeTruthy()
  return ((await response.json()) as { access_token: string }).access_token
}

async function loginToken(
  request: APIRequestContext,
  user: { username: string; password: string }
): Promise<string> {
  const client = createApiClient(request)
  const response = await client.login(user.username, user.password)
  expect(response.data?.access_token, `login failed for ${user.username}`).toBeTruthy()
  return response.data!.access_token
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
}

async function installedApp(
  request: APIRequestContext,
  token: string,
  compact = false
): Promise<InstalledAppView | undefined> {
  const response = await request.get(`${API_URL}/api/apps/installed`, {
    headers: { ...authHeaders(token), ...(compact ? { 'X-Connector-Loading': 'compact' } : {}) },
  })
  expect(response.ok(), await response.text()).toBeTruthy()
  const body = (await response.json()) as { apps: InstalledAppView[] }
  return body.apps.find(app => app.slug === SLUG)
}

async function providerControl(
  request: APIRequestContext,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const response = await request.post(`${MOCK_URL}/connector-oauth/_control`, { data: payload })
  expect(response.ok(), await response.text()).toBeTruthy()
  return (await response.json()) as Record<string, unknown>
}

async function openIntegrations(page: Page): Promise<void> {
  await page.goto('/settings?tab=integrations', { waitUntil: 'domcontentloaded' })
  await expect(page.getByTestId('connector-app-connections')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId(`connector-app-connection-${SLUG}`)).toBeVisible({
    timeout: 30_000,
  })
}

/** Click the card's authorize button and finish the provider consent page. */
async function authorizeThroughProvider(page: Page): Promise<void> {
  const popupPromise = page.waitForEvent('popup')
  await page.getByTestId(`authorize-connector-app-${SLUG}`).click()
  const popup = await popupPromise
  await popup.waitForURL(/\/api\/connector-apps\/oauth\/callback/, { timeout: 30_000 })
  await expect(popup.getByTestId(OAUTH_SUCCESS_RESULT)).toBeVisible({
    timeout: 30_000,
  })
  await popup.close()
}

const test = base.extend({
  request: async ({ playwright, extraHTTPHeaders }, use) => {
    // Playwright shares its HTTP pool across contexts. Close each fixture request
    // so a concurrent poll cannot inherit another test's expired idle socket.
    const request = await playwright.request.newContext({
      extraHTTPHeaders: { ...extraHTTPHeaders, Connection: 'close' },
    })
    try {
      await use(request)
    } finally {
      await request.dispose()
    }
  },
})

test.describe.configure({ mode: 'serial' })

test.describe('Connector app OAuth loop', () => {
  let adminToken = ''
  let appId = 0

  test.beforeAll(async ({ request }) => {
    adminToken = await loginToken(request, ADMIN_USER)
    await providerControl(request, {
      tokenTtlSeconds: 3600,
      rejectRefresh: false,
      revokeAll: true,
    })
    await providerControl(request, { rejectRefresh: false })
    const created = await request.post(`${API_URL}/api/admin/connector-apps`, {
      headers: authHeaders(adminToken),
      data: {
        slug: SLUG,
        name: 'E2E Connector OAuth',
        description: 'Provider-backed connector used by the OAuth loop E2E.',
        transport: 'streamable-http',
        mcp_url: `${MOCK_URL}/connector-oauth/mcp`,
        auth_type: 'oauth2',
        oauth_scope: 'mcp.read',
        tool_allowlist: [CONNECTOR_OAUTH_ALLOWED_TOOL],
      },
    })
    expect(created.ok(), await created.text()).toBeTruthy()
    appId = ((await created.json()) as { id: number }).id
  })

  test.afterAll(async ({ request }) => {
    if (appId) {
      await request.delete(`${API_URL}/api/admin/connector-apps/${appId}`, {
        headers: authHeaders(adminToken),
      })
    }
    await providerControl(request, { rejectRefresh: false, revokeAll: true })
  })

  test('a regular user cannot publish an insecure personal MCP endpoint', async ({ request }) => {
    const token = await loginToken(request, REGULAR_USER)
    const response = await request.post(`${API_URL}/api/connector-apps/personal`, {
      headers: authHeaders(token),
      data: { url: 'http://example.org/mcp' },
      timeout: 5000,
    })
    expect(response.status()).toBe(400)
    expect(await response.text()).toContain('public HTTPS')
  })

  test('sharing a connector reference leaves authorization and disconnect per user', async ({
    request,
  }) => {
    const recipient = await loginToken(request, REGULAR_USER)
    const reference = { 'X-Connector-App': SLUG }
    const connection = `${API_URL}/api/connector-apps/${SLUG}/connection`
    const disconnect = (token: string) =>
      request.delete(connection, { headers: authHeaders(token), timeout: 5000 })
    const call = (runtime: string) =>
      request.post(`${API_URL}/api/connector-runtime/call`, {
        headers: { ...authHeaders(runtime), ...reference },
        data: { name: `${SLUG}__${CONNECTOR_OAUTH_ALLOWED_TOOL}`, arguments: {} },
        timeout: 10000,
      })
    try {
      await authorizeViaApi(request, adminToken, SLUG)
      const ownerRuntime = await connectorRuntimeToken(request, adminToken)
      const recipientRuntime = await connectorRuntimeToken(request, recipient)
      const scoped = await request.get(`${API_URL}/api/connector-apps`, {
        headers: { ...authHeaders(recipient), ...reference },
        timeout: 5000,
      })
      expect(scoped.ok()).toBeTruthy()
      const apps = (await scoped.json()) as InstalledAppView[]
      expect(apps.map(app => app.slug)).toEqual([SLUG])
      expect(apps[0].connection.status).not.toBe('connected')
      expect((await call(recipientRuntime)).status()).toBe(401)
      await authorizeViaApi(request, recipient, SLUG)
      const granted = await call(recipientRuntime)
      expect(granted.ok()).toBeTruthy()
      expect(await granted.text()).toContain(CONNECTOR_OAUTH_TOOL_RESULT)
      expect((await disconnect(recipient)).ok()).toBeTruthy()
      expect((await call(recipientRuntime)).status()).toBe(401)
      const retained = await call(ownerRuntime)
      expect(retained.ok()).toBeTruthy()
      expect(await retained.text()).toContain(CONNECTOR_OAUTH_TOOL_RESULT)
    } finally {
      await disconnect(adminToken)
      await disconnect(recipient)
    }
  })

  test('does not cache the OAuth result served through the web proxy', async ({ request }) => {
    const connectorUrl = `${API_URL}/api/connector-apps/${SLUG}`
    const headers = authHeaders(adminToken)
    try {
      const started = await request.post(`${connectorUrl}/oauth/sessions`, {
        headers,
        timeout: 10_000,
      })
      expect(started.ok(), await started.text()).toBeTruthy()
      const session = (await started.json()) as { authorize_url: string }
      const consent = await request.get(session.authorize_url, { maxRedirects: 0, timeout: 10_000 })
      expect(consent.status()).toBe(302)
      const redirect = new URL(consent.headers().location)
      const callback = await request.get(redirect.pathname + redirect.search, {
        headers: { 'Sec-Fetch-Site': 'cross-site' },
        timeout: 10_000,
      })
      expect(callback.status()).toBe(200)
      expect(await callback.text()).toContain(`data-testid="${OAUTH_SUCCESS_RESULT}"`)
      expect(callback.headers()['cache-control']).toBe('no-store')
    } finally {
      const disconnected = await request.delete(`${connectorUrl}/connection`, {
        headers,
        timeout: 10_000,
      })
      expect(disconnected.status()).toBe(204)
    }
  })

  test('prechecks and authorizes a custom connector from an external app', async ({
    browser,
    request,
  }) => {
    const regularToken = await loginToken(request, REGULAR_USER)
    const createdKey = await request.post(`${API_URL}/api/api-keys`, {
      headers: authHeaders(regularToken),
      data: { name: 'External connector OAuth E2E' },
    })
    expect(createdKey.status()).toBe(201)
    const key = (await createdKey.json()) as { id: number; key: string }
    const path = `${API_URL}/api/external/connector-apps/${SLUG}`
    const headers = { 'X-API-Key': key.key }
    const precheck = async () => {
      const response = await request.get(`${path}/authorization`, { headers, timeout: 10_000 })
      expect(response.status(), 'Connector precheck returns a status').toBe(200)
      return response.json()
    }

    try {
      expect(await precheck()).toEqual({ slug: SLUG, status: 'authorization_required' })
      const started = await request.post(`${path}/oauth/start`, { headers, timeout: 10_000 })
      expect(started.status()).toBe(200)
      const { authorize_url: authorizeUrl } = (await started.json()) as { authorize_url: string }
      const link = new URL(authorizeUrl)
      const ticket = new URLSearchParams(link.hash.slice(1)).get('ticket')
      expect(ticket).toBeTruthy()
      const wrongUser = await request.post(`${API_URL}/api/connector-apps/${SLUG}/oauth/sessions`, {
        headers: authHeaders(adminToken),
        data: { authorization_ticket: ticket },
        timeout: 10_000,
      })
      expect(wrongUser.status(), 'A different signed-in user cannot use the link').toBe(403)

      const expiry = getJwtExpiryMs(regularToken)
      expect(expiry, 'The target user has a valid Wegent browser session').toBeGreaterThan(
        Date.now()
      )
      const context = await browser.newContext({
        storageState: buildStorageState(link.origin, regularToken, expiry),
      })
      try {
        const page = await context.newPage()
        await page.goto(authorizeUrl, { waitUntil: 'domcontentloaded' })
        const authorize = page.getByTestId('authorize-external-connector')
        await expect(authorize, 'Wegent shows the external connector consent page').toBeVisible({
          timeout: 10_000,
        })
        const popupPromise = page.waitForEvent('popup', { timeout: 10_000 })
        await authorize.click()
        const popup = await popupPromise
        await expect(
          popup.getByTestId(OAUTH_SUCCESS_RESULT),
          'Wegent accepted the provider OAuth callback'
        ).toBeVisible({ timeout: 20_000 })
        await Promise.all([
          popup.waitForEvent('close', { timeout: 5_000 }),
          popup
            .getByTestId('connector-oauth-close-window')
            .click({ timeout: 5_000 })
            .catch((error: unknown) => {
              // The popup can close before Playwright acknowledges the click.
              if (
                !(error instanceof Error) ||
                !error.message.startsWith(
                  'locator.click: Target page, context or browser has been closed'
                )
              ) {
                throw error
              }
            }),
        ])
        await expect(
          page.getByTestId('external-connector-authorized'),
          'The authorization page reports the stored grant'
        ).toBeVisible({ timeout: 10_000 })
      } finally {
        await context.close()
      }
      expect(await precheck()).toEqual({ slug: SLUG, status: 'authorized' })
    } finally {
      const disconnected = await request.delete(
        `${API_URL}/api/connector-apps/${SLUG}/connection`,
        {
          headers: authHeaders(regularToken),
        }
      )
      expect(disconnected.status()).toBe(204)
      const removed = await request.delete(`${API_URL}/api/api-keys/${key.id}`, {
        headers: authHeaders(regularToken),
      })
      expect(removed.status()).toBe(204)
    }
  })

  test('distinguishes unsupported Bearer credentials from no authorization', async ({
    request,
  }) => {
    const slug = `${SLUG}-auth-types`
    const adminHeaders = authHeaders(adminToken)
    const created = await request.post(`${API_URL}/api/admin/connector-apps`, {
      headers: adminHeaders,
      data: {
        slug,
        name: 'E2E Connector authentication types',
        mcp_url: `${MOCK_URL}/connector-oauth/mcp`,
        auth_type: 'bearer',
      },
      timeout: 10_000,
    })
    expect(created.status(), 'The Connector catalog supports Bearer credentials').toBe(201)
    const { id } = (await created.json()) as { id: number }
    const appUrl = `${API_URL}/api/admin/connector-apps/${id}`
    const keyUrl = `${API_URL}/api/api-keys`
    const externalUrl = `${API_URL}/api/external/connector-apps/${slug}`
    try {
      const keyResponse = await request.post(keyUrl, {
        headers: adminHeaders,
        data: { name: 'External connector authentication types E2E' },
        timeout: 10_000,
      })
      expect(keyResponse.status()).toBe(201)
      const key = (await keyResponse.json()) as { id: number; key: string }
      const options = { headers: { 'X-API-Key': key.key }, timeout: 10_000 }
      try {
        const precheck = await request.get(`${externalUrl}/authorization`, options)
        expect(precheck.status(), 'Bearer cannot be checked as an OAuth grant').toBe(422)
        const start = await request.post(`${externalUrl}/oauth/start`, options)
        expect(start.status(), 'Bearer must not receive an OAuth consent link').toBe(422)
        expect(await start.json()).toEqual({ detail: 'Connector app does not use OAuth' })

        const updated = await request.patch(appUrl, {
          headers: adminHeaders,
          data: { auth_type: 'none' },
          timeout: 10_000,
        })
        expect(updated.status()).toBe(200)
        const openPrecheck = await request.get(`${externalUrl}/authorization`, options)
        const openStart = await request.post(`${externalUrl}/oauth/start`, options)
        for (const response of [openPrecheck, openStart]) {
          expect(response.status()).toBe(200)
          expect(await response.json()).toEqual({ slug, status: 'not_required' })
        }
      } finally {
        await request.delete(`${keyUrl}/${key.id}`, { headers: adminHeaders, timeout: 10_000 })
      }
    } finally {
      await request.delete(appUrl, { headers: adminHeaders, timeout: 10_000 })
    }
  })

  test('keeps a connector disconnected when an older external consent returns', async ({
    request,
  }) => {
    const token = await loginToken(request, REGULAR_USER)
    const headers = authHeaders(token)
    const createdKey = await request.post(`${API_URL}/api/api-keys`, {
      headers,
      data: { name: 'External connector disconnect E2E' },
    })
    expect(createdKey.status()).toBe(201)
    const key = (await createdKey.json()) as { id: number; key: string }
    const externalHeaders = { 'X-API-Key': key.key }
    const externalPath = `${API_URL}/api/external/connector-apps/${SLUG}`
    const connectionPath = `${API_URL}/api/connector-apps/${SLUG}/connection`
    try {
      const started = await request.post(`${externalPath}/oauth/start`, {
        headers: externalHeaders,
        timeout: 10_000,
      })
      expect(started.status()).toBe(200)
      const { authorize_url: link } = (await started.json()) as { authorize_url: string }
      const ticket = new URLSearchParams(new URL(link).hash.slice(1)).get('ticket')
      expect(ticket).toBeTruthy()
      const pending = await request.post(`${API_URL}/api/connector-apps/${SLUG}/oauth/sessions`, {
        headers,
        data: { authorization_ticket: ticket },
        timeout: 10_000,
      })
      expect(pending.status()).toBe(200)
      const { authorize_url: providerUrl } = (await pending.json()) as { authorize_url: string }
      const consent = await request.get(providerUrl, { maxRedirects: 0, timeout: 10_000 })
      expect(consent.status()).toBe(302)

      await authorizeViaApi(request, token, SLUG)
      const disconnected = await request.delete(connectionPath, { headers, timeout: 10_000 })
      expect(disconnected.status()).toBe(204)

      const late = await request.get(consent.headers().location, { timeout: 10_000 })
      expect(late.status(), 'An older callback must respect the disconnect').toBe(409)
      const status = await request.get(`${externalPath}/authorization`, {
        headers: externalHeaders,
        timeout: 10_000,
      })
      expect(status.status()).toBe(200)
      expect(await status.json()).toEqual({ slug: SLUG, status: 'authorization_required' })
    } finally {
      await request.delete(connectionPath, { headers, timeout: 10_000 })
      const removed = await request.delete(`${API_URL}/api/api-keys/${key.id}`, { headers })
      expect(removed.status()).toBe(204)
    }
  })

  test('authorizes through the provider and exposes only allowlisted tools', async ({
    page,
    request,
  }) => {
    await openIntegrations(page)
    await authorizeThroughProvider(page)

    // The card reflects the stored grant without a reload.
    await expect(page.getByTestId(`authorize-connector-app-${SLUG}`)).toHaveCount(0, {
      timeout: 30_000,
    })
    await expect(page.getByTestId(`disconnect-connector-app-${SLUG}`)).toBeVisible()

    // The stored surface proves the allowlist filtered a real `tools/list`.
    const installed = await installedApp(request, adminToken)
    expect(installed?.connection.status).toBe('connected')
    expect((installed?.tool_summaries ?? []).map(tool => tool.raw_tool_name)).toEqual([
      CONNECTOR_OAUTH_ALLOWED_TOOL,
    ])

    // An actual call reaches the upstream with the stored credential.
    const allowed = await request.post(`${API_URL}/api/admin/connector-apps/${appId}/tools/test`, {
      headers: authHeaders(adminToken),
      data: { name: CONNECTOR_OAUTH_ALLOWED_TOOL, arguments: { value: 'payload' } },
    })
    expect(allowed.ok(), await allowed.text()).toBeTruthy()
    expect(await allowed.text()).toContain(CONNECTOR_OAUTH_TOOL_RESULT)

    const blocked = await request.post(`${API_URL}/api/admin/connector-apps/${appId}/tools/test`, {
      headers: authHeaders(adminToken),
      data: { name: CONNECTOR_OAUTH_HIDDEN_TOOL, arguments: {} },
    })
    expect(blocked.status()).toBe(403)
    expect(await blocked.text()).toContain('disabled')

    const provider = (await (await request.get(`${MOCK_URL}/connector-oauth/_state`)).json()) as {
      toolCalls: Array<{ name: string }>
    }
    expect(provider.toolCalls.map(call => call.name)).toContain(CONNECTOR_OAUTH_ALLOWED_TOOL)
    expect(provider.toolCalls.map(call => call.name)).not.toContain(CONNECTOR_OAUTH_HIDDEN_TOOL)
  })

  test('keeps another user without the caller grant', async ({ request }) => {
    const regularToken = await loginToken(request, REGULAR_USER)

    // `/api/apps/installed` only publishes apps the caller can use, so the
    // second user sees no entry until they authorize the app themselves.
    const installed = await installedApp(request, regularToken)
    expect(installed).toBeUndefined()

    // The admin's own grant survives the second caller's read.
    const admin = await installedApp(request, adminToken)
    expect(admin?.connection.status).toBe('connected')
  })

  test('requires consent after client reset even with an unexpired access token', async ({
    page,
    request,
  }) => {
    const headers = authHeaders(adminToken)
    await providerControl(request, { tokenTtlSeconds: 3600, rejectRefresh: false })
    await authorizeViaApi(request, adminToken, SLUG)
    const issued = await request.post(`${API_URL}/api/users/me/wegent-runtime-token`, { headers })
    expect(issued.ok(), await issued.text()).toBeTruthy()
    const { auth_token: runtimeToken } = (await issued.json()) as { auth_token: string }
    const call = async () => {
      const response = await request.post(`${API_URL}/api/mcp/connectors/sse`, {
        headers: {
          ...authHeaders(runtimeToken),
          Accept: 'application/json, text/event-stream',
          'X-Connector-App': SLUG,
        },
        data: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: `${SLUG}__${CONNECTOR_OAUTH_ALLOWED_TOOL}`, arguments: {} },
        },
        timeout: 10_000,
      })
      expect(response.ok(), await response.text()).toBeTruthy()
      return (await response.json()).result
    }
    expect(JSON.stringify(await call())).toContain(CONNECTOR_OAUTH_TOOL_RESULT)
    const reset = await request.patch(`${API_URL}/api/admin/connector-apps/${appId}`, {
      headers,
      data: { clear_oauth_client: true },
      timeout: 10_000,
    })
    expect(reset.ok(), await reset.text()).toBeTruthy()
    const before = await providerControl(request, {})

    const blocked = await call()
    expect(blocked.isError).toBe(true)
    expect(JSON.stringify(blocked.content)).toContain('connector_auth_required')
    for (const compact of [false, true]) {
      expect(await installedApp(request, adminToken, compact)).toMatchObject({
        connection: { status: 'expired' },
        callable: false,
        tool_summaries: [],
      })
    }
    const refresh = await request.post(`${API_URL}/api/connector-apps/${SLUG}/connection/refresh`, {
      headers,
      timeout: 10_000,
    })
    expect(await providerControl(request, {})).toMatchObject({
      authenticatedMcpRequests: before.authenticatedMcpRequests,
      refreshAttempts: before.refreshAttempts,
    })
    expect(refresh.status()).toBe(404)

    await openIntegrations(page)
    await expect(page.getByTestId(`authorize-connector-app-${SLUG}`)).toBeVisible()
    await expect(page.getByTestId(`retry-connector-app-${SLUG}`)).toHaveCount(0)
    await authorizeThroughProvider(page)
    await expect(page.getByTestId(`disconnect-connector-app-${SLUG}`)).toBeVisible({
      timeout: 10_000,
    })
    expect(JSON.stringify(await call())).toContain(CONNECTOR_OAUTH_TOOL_RESULT)
    expect((await providerControl(request, {})).registrationRequests).toBe(
      Number(before.registrationRequests) + 1
    )
  })

  for (const [mutation, change, expectedStatus] of [
    [
      'metadata edit',
      { name: 'Edited during registration', tool_allowlist: [CONNECTOR_OAUTH_ALLOWED_TOOL] },
      200,
    ],
    ['resource replacement', { mcp_url: `${MOCK_URL}/connector-oauth/sse` }, 409],
  ] as const) {
    test(`keeps a concurrent ${mutation} when registration completes`, async ({ request }) => {
      const slug = `${SLUG}-registration-${expectedStatus}`
      const created = await request.post(`${API_URL}/api/admin/connector-apps`, {
        headers: authHeaders(adminToken),
        data: {
          slug,
          name: 'Original registration app',
          transport: 'streamable-http',
          mcp_url: `${MOCK_URL}/connector-oauth/mcp`,
          auth_type: 'oauth2',
        },
      })
      expect(created.ok(), await created.text()).toBeTruthy()
      const id = ((await created.json()) as { id: number }).id
      let started: ReturnType<APIRequestContext['post']> | undefined
      try {
        await providerControl(request, { holdRegistrations: true })
        started = request.post(`${API_URL}/api/connector-apps/${slug}/oauth/sessions`, {
          headers: authHeaders(adminToken),
        })
        await expect
          .poll(async () => {
            const response = await request.get(`${MOCK_URL}/connector-oauth/_state`)
            expect(response.ok(), await response.text()).toBeTruthy()
            return (await response.json()).pendingRegistrations
          })
          .toBe(1)

        const edited = await request.patch(`${API_URL}/api/admin/connector-apps/${id}`, {
          headers: authHeaders(adminToken),
          data: change,
        })
        expect(edited.ok(), await edited.text()).toBeTruthy()
        await providerControl(request, { holdRegistrations: false })
        const completed = await started
        expect(completed.status(), await completed.text()).toBe(expectedStatus)

        const reloaded = await request.get(`${API_URL}/api/admin/connector-apps/${id}`, {
          headers: authHeaders(adminToken),
        })
        expect(reloaded.ok(), await reloaded.text()).toBeTruthy()
        expect(await reloaded.json()).toMatchObject({
          ...change,
          oauth_client_registered: expectedStatus === 200,
        })
      } finally {
        await providerControl(request, { holdRegistrations: false })
        await started?.catch(() => undefined)
        await request.delete(`${API_URL}/api/admin/connector-apps/${id}`, {
          headers: authHeaders(adminToken),
        })
      }
    })
  }

  test('refreshes an expired grant and asks for authorization after revocation', async ({
    page,
    request,
  }) => {
    /** Re-authorize with a grant that expires almost immediately. */
    const authorizeShortLivedGrant = async () => {
      await request.delete(`${API_URL}/api/connector-apps/${SLUG}/connection`, {
        headers: authHeaders(adminToken),
      })
      await providerControl(request, { tokenTtlSeconds: 1, rejectRefresh: false })
      await openIntegrations(page)
      await authorizeThroughProvider(page)
      // The grant is deliberately short-lived: wait for the expiry the refresh
      // assertion depends on instead of racing the card's connected state.
      await page.waitForTimeout(2_000)
    }

    // An expired grant is renewed from the stored refresh token.
    await authorizeShortLivedGrant()
    await providerControl(request, { tokenTtlSeconds: 3600, rejectRefresh: false })
    const refreshed = await request.post(
      `${API_URL}/api/connector-apps/${SLUG}/connection/refresh`,
      { headers: authHeaders(adminToken) }
    )
    expect(refreshed.ok(), await refreshed.text()).toBeTruthy()
    const refreshedBody = (await refreshed.json()) as ConnectorConnectionView
    expect(refreshedBody.status).toBe('connected')
    expect(refreshedBody.last_error).toBeNull()
    const afterRefresh = (await (
      await request.get(`${MOCK_URL}/connector-oauth/_state`)
    ).json()) as { refreshes: number }
    expect(afterRefresh.refreshes).toBeGreaterThan(0)

    // A revoked grant keeps the connection unusable and reopens authorization.
    await authorizeShortLivedGrant()
    await providerControl(request, { rejectRefresh: true })
    const rejected = await request.post(
      `${API_URL}/api/connector-apps/${SLUG}/connection/refresh`,
      { headers: authHeaders(adminToken) }
    )
    // A revoked grant is a rejected request: the handler keeps the stored
    // connection but reports the rejection instead of pretending to recover.
    expect(rejected.status()).toBe(400)
    expect(await rejected.text()).toContain('rejected')
    const revoked = await installedApp(request, adminToken)
    expect(revoked?.connection.status).toBe('expired')

    await openIntegrations(page)
    await expect(page.getByTestId(`authorize-connector-app-${SLUG}`)).toBeVisible({
      timeout: 30_000,
    })
    await expect(page.getByTestId(`disconnect-connector-app-${SLUG}`)).toHaveCount(0)
  })

  test('refreshes from Integrations and offers authorization after refresh is rejected', async ({
    page,
    request,
  }) => {
    const row = page.getByTestId(`connector-app-connection-${SLUG}`)
    const refresh = row.getByTestId(`retry-connector-app-${SLUG}`)
    const authorize = row.getByTestId(`authorize-connector-app-${SLUG}`)
    const disconnect = row.getByTestId(`disconnect-connector-app-${SLUG}`)
    const clickRefresh = async () => {
      const [response] = await Promise.all([
        page.waitForResponse(
          response =>
            response.request().method() === 'POST' &&
            new URL(response.url()).pathname.endsWith(
              `/api/connector-apps/${SLUG}/connection/refresh`
            ),
          { timeout: 15_000 }
        ),
        refresh.click({ timeout: 5_000 }),
      ])
      return response
    }

    const openWithExpiredGrant = async () => {
      const removed = await request.delete(`${API_URL}/api/connector-apps/${SLUG}/connection`, {
        headers: authHeaders(adminToken),
      })
      expect(removed.ok(), await removed.text()).toBeTruthy()
      await providerControl(request, { tokenTtlSeconds: 1, rejectRefresh: false })
      await openIntegrations(page)
      await authorizeThroughProvider(page)
      // The installed-apps endpoint can renew expired grants during tool discovery.
      // Read the same catalog as Integrations to observe expiry without renewing.
      await expect
        .poll(
          async () => {
            const catalog = await request.get(`${API_URL}/api/connector-apps`, {
              headers: authHeaders(adminToken),
              timeout: 5_000,
            })
            expect(catalog.ok(), await catalog.text()).toBeTruthy()
            const apps = (await catalog.json()) as Array<
              Pick<InstalledAppView, 'slug' | 'connection'> & { can_refresh: boolean }
            >
            return apps.find(app => app.slug === SLUG)
          },
          {
            message: 'Wait for the connector grant to expire with a refresh token',
            timeout: 10_000,
          }
        )
        .toMatchObject({ connection: { status: 'expired' }, can_refresh: true })
      await openIntegrations(page)
      await expect(refresh).toBeEnabled()
      await expect(authorize).toHaveCount(0)
    }

    await test.step('Keep refresh disabled until the updated catalog is displayed', async () => {
      await openWithExpiredGrant()
      await providerControl(request, { tokenTtlSeconds: 3600 })
      const catalogPath = /\/api\/connector-apps(?:\?.*)?$/
      let releaseCatalog!: () => void
      const catalogGate = new Promise<void>(resolve => {
        releaseCatalog = resolve
      })
      // Hold the browser's catalog reload so the pending state can be asserted.
      await page.route(
        catalogPath,
        async route => {
          await catalogGate
          await route.continue()
        },
        { times: 1 }
      )
      try {
        const [, response] = await Promise.all([
          page.waitForRequest(req => req.method() === 'GET' && catalogPath.test(req.url()), {
            timeout: 15_000,
          }),
          clickRefresh(),
        ])
        expect(response.status()).toBe(200)
        await expect(page.getByText(/^(Connection refreshed|连接已刷新)$/)).toBeVisible({
          timeout: 5_000,
        })
        await expect(refresh).toBeDisabled({ timeout: 5_000 })
        await expect(disconnect).toBeDisabled({ timeout: 5_000 })
      } finally {
        releaseCatalog()
      }

      await expect(row.getByText(/^(Authorized|已授权)$/)).toBeVisible({ timeout: 10_000 })
      await expect(disconnect).toBeEnabled()
      await expect(refresh).toHaveCount(0)
      await expect(authorize).toHaveCount(0)
    })

    await test.step('Offer re-authorization when the provider rejects refresh', async () => {
      await openWithExpiredGrant()
      await providerControl(request, { rejectRefresh: true })
      const response = await clickRefresh()
      expect(response.status()).toBe(400)
      expect(await response.text()).toContain('rejected')
      await expect(authorize).toBeVisible({ timeout: 10_000 })
      await expect(authorize).toBeEnabled()
      await expect(refresh).toHaveCount(0)
      await expect(disconnect).toHaveCount(0)
    })
  })

  test('rejects duplicate callbacks while successful polling remains idempotent', async ({
    request,
  }) => {
    await providerControl(request, { tokenTtlSeconds: 3600, rejectRefresh: false })
    const started = await request.post(`${API_URL}/api/connector-apps/${SLUG}/oauth/sessions`, {
      headers: authHeaders(adminToken),
    })
    expect(started.ok(), await started.text()).toBeTruthy()
    const session = (await started.json()) as {
      authorize_url: string
      session_id: string
      poll_token: string
    }
    const consent = await request.get(session.authorize_url, { maxRedirects: 0 })
    expect(consent.status()).toBe(302)
    const callbackUrl = consent.headers().location
    expect(callbackUrl).toBeTruthy()
    const callback = await request.get(callbackUrl)
    expect(callback.ok(), await callback.text()).toBeTruthy()
    expect(await callback.text()).toContain(`data-testid="${OAUTH_SUCCESS_RESULT}"`)

    const replay = await request.get(callbackUrl)
    expect(replay.status()).toBe(409)
    const pollUrl = `${API_URL}/api/connector-apps/oauth/sessions/${session.session_id}/poll`
    const views = await Promise.all(
      [1, 2].map(async () => {
        const response = await request.get(pollUrl, {
          headers: authHeaders(adminToken),
          params: { poll_token: session.poll_token },
        })
        expect(response.ok(), await response.text()).toBeTruthy()
        return response.json()
      })
    )
    for (const view of views) {
      expect(view.status).toBe('success')
      expect(view.connection.status).toBe('connected')
    }
    expect(views[0]).toEqual(views[1])
  })

  test('publishes the default enabled DingTalk apps after backend startup', async ({ request }) => {
    const response = await request.get(`${API_URL}/api/admin/connector-apps`, {
      headers: authHeaders(adminToken),
    })
    expect(response.ok(), await response.text()).toBeTruthy()
    const apps = (await response.json()) as Array<{
      slug: string
      enabled: boolean
      auth_type: string
      tool_loading_mode: string
    }>
    for (const slug of ['dingtalk_docs', 'dingtalk_sheet', 'dingtalk_aitable', 'dingtalk_wiki']) {
      const app = apps.find(item => item.slug === slug)
      expect(app, `missing startup app ${slug}`).toBeDefined()
      expect(app?.enabled).toBe(true)
      expect(app?.auth_type).toBe('oauth2')
      expect(app?.tool_loading_mode).toBe('lazy')
    }
  })

  test('discovers and calls a legacy SSE connector without requiring a user grant', async ({
    request,
  }) => {
    const slug = `${SLUG}-sse`
    let id = 0
    try {
      const created = await request.post(`${API_URL}/api/admin/connector-apps`, {
        headers: authHeaders(adminToken),
        data: {
          slug,
          name: 'Legacy SSE protocol connector',
          transport: 'sse',
          mcp_url: `${MOCK_URL}/connector-oauth/sse`,
          auth_type: 'none',
          tool_allowlist: [CONNECTOR_OAUTH_ALLOWED_TOOL],
        },
      })
      expect(created.ok(), await created.text()).toBeTruthy()
      id = ((await created.json()) as { id: number }).id
      const regularToken = await loginToken(request, REGULAR_USER)
      const installed = await request.get(`${API_URL}/api/apps/installed`, {
        headers: authHeaders(regularToken),
      })
      expect(installed.ok(), await installed.text()).toBeTruthy()
      const app = ((await installed.json()) as { apps: InstalledAppView[] }).apps.find(
        item => item.slug === slug
      )
      expect(app?.connection.status).toBe('connected')
      expect(app?.callable).toBe(true)
      expect(app?.tool_summaries.map(tool => tool.raw_tool_name)).toEqual([
        CONNECTOR_OAUTH_ALLOWED_TOOL,
      ])
      const token = await connectorRuntimeToken(request, regularToken)
      const called = await request.post(`${API_URL}/api/connector-runtime/call`, {
        headers: authHeaders(token),
        data: { name: `${slug}__echo`, arguments: { value: slug } },
      })
      expect(called.ok(), await called.text()).toBeTruthy()
      expect(await called.text()).toContain(CONNECTOR_OAUTH_TOOL_RESULT)
      const blocked = await request.post(`${API_URL}/api/connector-runtime/call`, {
        headers: authHeaders(token),
        data: { name: `${slug}__${CONNECTOR_OAUTH_HIDDEN_TOOL}`, arguments: {} },
      })
      expect(blocked.status()).toBe(403)
      const provider = await request.get(`${MOCK_URL}/connector-oauth/_state`)
      expect(provider.ok(), await provider.text()).toBeTruthy()
      const calls = (
        (await provider.json()) as {
          toolCalls: Array<{ name: string; arguments: { value?: string } }>
        }
      ).toolCalls.filter(call => call.arguments.value === slug)
      expect(calls).toEqual([{ name: 'echo', arguments: { value: slug } }])
    } finally {
      if (id) {
        const removed = await request.delete(`${API_URL}/api/admin/connector-apps/${id}`, {
          headers: authHeaders(adminToken),
        })
        expect(removed.status()).toBe(204)
      }
    }
  })

  test('Chat invokes static and lazy SSE tools without keyword preloading', async ({ request }) => {
    test.setTimeout(90_000)
    const slug = `${SLUG}-chat`
    const resources: Array<{ path: string; status: number }> = []
    const client = createAuthenticatedSocketClient({
      socketBaseUrl: () => API_URL,
      getToken: () => adminToken,
      namespace: '/chat',
    })
    const post = async (path: string, data: unknown) => {
      const response = await request.post(`${API_URL}${path}`, {
        headers: authHeaders(adminToken),
        data,
      })
      expect(response.status(), await response.text()).toBe(201)
      return response.json()
    }
    try {
      const app = await post('/api/admin/connector-apps', {
        slug,
        name: 'Chat connector protocol fixture',
        transport: 'sse',
        mcp_url: `${MOCK_URL}/connector-oauth/sse`,
        auth_type: 'none',
        tool_allowlist: [CONNECTOR_OAUTH_ALLOWED_TOOL],
        keywords: [],
      })
      resources.push({ path: `/api/admin/connector-apps/${app.id}`, status: 204 })
      await post('/api/v1/namespaces/default/models', {
        kind: 'Model',
        metadata: { name: slug, namespace: 'default' },
        spec: {
          modelConfig: {
            env: {
              model: 'openai',
              model_id: 'mock-connector-chat',
              api_key: 'mock-api-key',
              base_url: `${MOCK_URL}/v1`,
            },
          },
        },
      })
      resources.push({ path: `/api/v1/namespaces/default/models/${slug}`, status: 200 })
      const bot = await post('/api/bots', {
        name: slug,
        namespace: 'default',
        shell_name: 'Chat',
        agent_config: { bind_model: slug, bind_model_type: 'user' },
        system_prompt: 'Discover and invoke the requested connector tool.',
      })
      resources.push({ path: `/api/bots/${bot.id}`, status: 200 })
      const team = await post('/api/teams', {
        name: slug,
        namespace: 'default',
        bind_mode: ['chat'],
        requires_workspace: false,
        bots: [{ bot_id: bot.id, bot_prompt: '', role: 'worker' }],
      })
      resources.push({ path: `/api/v1/namespaces/default/teams/${slug}`, status: 200 })
      await client.ensureConnected()
      for (const mode of ['static', 'lazy'] as const) {
        const updated = await request.patch(`${API_URL}/api/admin/connector-apps/${app.id}`, {
          headers: authHeaders(adminToken),
          data: { tool_loading_mode: mode },
        })
        expect(updated.ok(), await updated.text()).toBe(true)
        const compact = await request.get(`${API_URL}/api/apps/installed`, {
          headers: { ...authHeaders(adminToken), 'X-Connector-Loading': 'compact' },
        })
        expect(compact.ok(), await compact.text()).toBe(true)
        const installed = ((await compact.json()) as { apps: InstalledAppView[] }).apps.find(
          item => item.slug === slug
        )
        expect(installed?.callable).toBe(true)
        if (mode === 'lazy') expect(installed?.tool_summaries).toEqual([])
        const prompt = `Invoke the connector for ${slug}-${mode}.`
        const marker = `CHAT_CONNECTOR_COMPLETED_${mode}_${slug}`
        const load =
          mode === 'lazy'
            ? [
                {
                  toolCalls: [
                    {
                      toolName: 'load_skill',
                      arguments: { skill_name: `wegent-connector-${slug}` },
                    },
                  ],
                },
              ]
            : []
        await configureToolScenario(request, prompt, [
          ...load,
          { toolCalls: [{ toolName: `${slug}__echo`, arguments: { value: prompt } }] },
          { responseContent: marker },
        ])
        const ack = (await client.getRawSocket()!.timeout(10_000).emitWithAck('chat:send', {
          team_id: team.id,
          task_type: 'chat',
          message: prompt,
        })) as { task_id: number; error?: string }
        expect(ack.error).toBeUndefined()
        expect(ack.task_id).toBeGreaterThan(0)
        resources.push({ path: `/api/tasks/${ack.task_id}`, status: 200 })
        await waitForTaskTerminal(adminToken, ack.task_id, /^COMPLETED$/)
        const bodies = await getScenarioModelBodies(request, prompt)
        expect(bodies.length).toBeGreaterThanOrEqual(mode === 'lazy' ? 3 : 2)
        if (mode === 'lazy') {
          expect(JSON.stringify(bodies[0])).not.toContain(`${slug}__echo`)
          expect(JSON.stringify(bodies[1])).toContain(`${slug}__echo`)
        } else {
          expect(JSON.stringify(bodies[0])).toContain(`${slug}__echo`)
        }
        const provider = await request.get(`${MOCK_URL}/connector-oauth/_state`)
        expect(provider.ok(), await provider.text()).toBe(true)
        const calls = (
          (await provider.json()) as {
            toolCalls: Array<{ name: string; arguments: { value?: string } }>
          }
        ).toolCalls.filter(call => call.arguments.value === prompt)
        expect(calls).toEqual([{ name: 'echo', arguments: { value: prompt } }])
        const task = await request.get(`${API_URL}/api/tasks/${ack.task_id}`, {
          headers: authHeaders(adminToken),
        })
        expect(task.ok(), await task.text()).toBe(true)
        expect(await task.text()).toContain(marker)
      }
    } finally {
      client.disconnect()
      for (const resource of resources.reverse()) {
        const response = await request.delete(`${API_URL}${resource.path}`, {
          headers: authHeaders(adminToken),
        })
        expect(response.status(), `${resource.path}: ${await response.text()}`).toBe(
          resource.status
        )
      }
    }
  })

  test('refreshes HTTP definitions without executing a tool, then calls with the stored grant', async ({
    request,
  }) => {
    const slug = `${SLUG}-http`
    let id = 0
    const definition = {
      name: 'lookup',
      description: 'Read one record through real HTTP',
      method: 'GET',
      path: '/records/{id}',
      input_schema: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string' }, detail: { type: 'string' } },
      },
      argument_locations: { id: 'path', detail: 'query' },
    }
    const httpCalls = async () => {
      const response = await request.get(`${MOCK_URL}/connector-oauth/_state`)
      expect(response.ok(), await response.text()).toBeTruthy()
      return (
        (await response.json()) as {
          httpCalls: Array<{ method: string; path: string; query: Record<string, string> }>
        }
      ).httpCalls
    }
    try {
      const created = await request.post(`${API_URL}/api/admin/connector-apps`, {
        headers: authHeaders(adminToken),
        data: {
          slug,
          name: 'HTTP OAuth operations',
          transport: 'http',
          mcp_url: `${MOCK_URL}/connector-oauth/mcp`,
          auth_type: 'oauth2',
          http_tools: [definition],
          tool_allowlist: ['lookup'],
        },
      })
      expect(created.ok(), await created.text()).toBeTruthy()
      id = ((await created.json()) as { id: number }).id
      await authorizeViaApi(request, adminToken, slug)
      const before = await httpCalls()
      const updated = await request.patch(`${API_URL}/api/admin/connector-apps/${id}`, {
        headers: authHeaders(adminToken),
        data: {
          http_tools: [{ ...definition, name: 'lookup_current' }],
          tool_allowlist: ['lookup_current'],
        },
      })
      expect(updated.ok(), await updated.text()).toBeTruthy()
      const refreshed = await request.post(
        `${API_URL}/api/connector-apps/${slug}/connection/refresh`,
        { headers: authHeaders(adminToken) }
      )
      expect(refreshed.ok(), await refreshed.text()).toBeTruthy()
      expect(await refreshed.json()).toMatchObject({
        status: 'connected',
        tool_count: 1,
        last_error: null,
      })
      expect(await httpCalls()).toEqual(before)
      const runtimeToken = await connectorRuntimeToken(request, adminToken)
      const call = async (name: string, args: Record<string, unknown>) =>
        request.post(`${API_URL}/api/connector-runtime/call`, {
          headers: authHeaders(runtimeToken),
          data: { name: `${slug}__${name}`, arguments: args },
        })
      expect((await call('lookup_current', {})).status()).toBe(422)
      expect((await call('lookup', { id: 'a/b' })).status()).toBe(403)
      expect(await httpCalls()).toEqual(before)
      const called = await call('lookup_current', { id: 'a/b', detail: 'full' })
      expect(called.ok(), await called.text()).toBeTruthy()
      expect(await called.text()).toContain(CONNECTOR_OAUTH_TOOL_RESULT)
      expect((await httpCalls()).slice(before.length)).toEqual([
        {
          method: 'GET',
          path: '/connector-oauth/mcp/records/a%2Fb',
          query: { detail: 'full' },
        },
      ])
      await providerControl(request, { rejectHttp: true })
      expect((await call('lookup_current', { id: 'a/b' })).status()).toBe(401)
      await providerControl(request, { rejectRefresh: true })
      const rejected = await request.post(
        `${API_URL}/api/connector-apps/${slug}/connection/refresh`,
        { headers: authHeaders(adminToken) }
      )
      expect(rejected.status()).toBe(400)
      const installed = await request.get(`${API_URL}/api/apps/installed`, {
        headers: authHeaders(adminToken),
      })
      expect(installed.ok(), await installed.text()).toBeTruthy()
      const expired = ((await installed.json()) as { apps: InstalledAppView[] }).apps.find(
        app => app.slug === slug
      )
      // An expired grant is projected from the refresh cache, not live inline
      // discovery. This distinguishes a fresh cache from the old definition.
      expect(expired?.connection.status).toBe('expired')
      expect(expired?.tool_summaries.map(tool => tool.raw_tool_name)).toEqual(['lookup_current'])
      expect(expired?.callable).toBe(false)
      const disconnected = await request.delete(
        `${API_URL}/api/connector-apps/${slug}/connection`,
        { headers: authHeaders(adminToken) }
      )
      expect(disconnected.status()).toBe(204)
      expect((await call('lookup_current', { id: 'a/b' })).status()).toBe(401)
      expect((await httpCalls()).length).toBe(before.length + 1)
    } finally {
      await providerControl(request, { rejectHttp: false, rejectRefresh: false })
      if (id) {
        const removed = await request.delete(`${API_URL}/api/admin/connector-apps/${id}`, {
          headers: authHeaders(adminToken),
        })
        expect(removed.status()).toBe(204)
      }
    }
  })

  test('does not restore disabled cached tools and enforces current visibility with an issued token', async ({
    page,
    request,
  }) => {
    const slug = `${SLUG}-policy`
    let id = 0
    const readInstalled = async () => {
      const response = await request.get(`${API_URL}/api/apps/installed`, {
        headers: authHeaders(adminToken),
      })
      expect(response.ok(), await response.text()).toBeTruthy()
      return ((await response.json()) as { apps: InstalledAppView[] }).apps.find(
        app => app.slug === slug
      )
    }
    try {
      const created = await request.post(`${API_URL}/api/admin/connector-apps`, {
        headers: authHeaders(adminToken),
        data: {
          slug,
          name: 'Policy-controlled connector',
          transport: 'streamable-http',
          mcp_url: `${MOCK_URL}/connector-oauth/mcp`,
          auth_type: 'oauth2',
          tool_allowlist: [CONNECTOR_OAUTH_ALLOWED_TOOL],
        },
      })
      expect(created.ok(), await created.text()).toBeTruthy()
      id = ((await created.json()) as { id: number }).id
      await authorizeViaApi(request, adminToken, slug)
      expect((await readInstalled())?.tool_summaries.map(tool => tool.raw_tool_name)).toEqual([
        CONNECTOR_OAUTH_ALLOWED_TOOL,
      ])
      const runtimeToken = await connectorRuntimeToken(request, adminToken)
      const call = () =>
        request.post(`${API_URL}/api/connector-runtime/call`, {
          headers: authHeaders(runtimeToken),
          data: { name: `${slug}__${CONNECTOR_OAUTH_ALLOWED_TOOL}`, arguments: {} },
        })
      const edit = async (data: Record<string, unknown>) => {
        const response = await request.patch(`${API_URL}/api/admin/connector-apps/${id}`, {
          headers: authHeaders(adminToken),
          data,
        })
        expect(response.ok(), await response.text()).toBeTruthy()
      }
      await providerControl(request, { toolNames: [] })
      const empty = await readInstalled()
      expect(empty?.connection.status).toBe('connected')
      expect(empty?.tool_summaries).toEqual([])
      expect(empty?.callable).toBe(false)
      await providerControl(request, {
        toolNames: [CONNECTOR_OAUTH_ALLOWED_TOOL, CONNECTOR_OAUTH_HIDDEN_TOOL],
      })
      // No upstream tool matches this new allowlist. The cache still contains
      // echo, so an unfiltered fallback incorrectly makes the app callable.
      await edit({ tool_allowlist: ['not_served_by_upstream'] })
      const filtered = await readInstalled()
      expect(filtered?.connection.status).toBe('connected')
      expect(filtered?.tool_summaries).toEqual([])
      expect(filtered?.callable).toBe(false)
      expect((await call()).status()).toBe(403)

      await edit({ tool_allowlist: [CONNECTOR_OAUTH_ALLOWED_TOOL], enabled: false })
      expect(await readInstalled()).toBeUndefined()
      expect((await call()).status()).toBe(404)
      await page.goto('/settings?tab=integrations', { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('connector-app-connections')).toBeVisible()
      await expect(page.getByTestId(`connector-app-connection-${SLUG}`)).toBeVisible()
      await expect(page.getByTestId(`connector-app-connection-${slug}`)).toHaveCount(0)

      await edit({ enabled: true, visibility: 'roles', allowed_roles: ['user'] })
      expect(await readInstalled()).toBeUndefined()
      expect((await call()).status()).toBe(404)
      await edit({ visibility: 'all' })
      expect((await readInstalled())?.callable).toBe(true)
      const called = await call()
      expect(called.ok(), await called.text()).toBeTruthy()
      expect(await called.text()).toContain(CONNECTOR_OAUTH_TOOL_RESULT)
    } finally {
      await providerControl(request, {
        toolNames: [CONNECTOR_OAUTH_ALLOWED_TOOL, CONNECTOR_OAUTH_HIDDEN_TOOL],
      })
      if (id) {
        const removed = await request.delete(`${API_URL}/api/admin/connector-apps/${id}`, {
          headers: authHeaders(adminToken),
        })
        expect(removed.status()).toBe(204)
      }
    }
  })

  for (const mutation of ['delete-recreate', 'change-resource'] as const) {
    test(`rejects pending consent after ${mutation}`, async ({ request }) => {
      const slug = `${SLUG}-${mutation}`
      const payload = {
        slug,
        name: 'Pending consent replacement',
        transport: 'streamable-http',
        mcp_url: `${MOCK_URL}/connector-oauth/mcp`,
        auth_type: 'oauth2',
      }
      let replacementId = 0
      const create = async () => {
        const response = await request.post(`${API_URL}/api/admin/connector-apps`, {
          headers: authHeaders(adminToken),
          data: payload,
        })
        expect(response.ok(), await response.text()).toBeTruthy()
        replacementId = ((await response.json()) as { id: number }).id
        return replacementId
      }
      try {
        const originalId = await create()
        const started = await request.post(`${API_URL}/api/connector-apps/${slug}/oauth/sessions`, {
          headers: authHeaders(adminToken),
        })
        expect(started.ok(), await started.text()).toBeTruthy()
        const session = (await started.json()) as {
          authorize_url: string
          session_id: string
          poll_token: string
        }
        const consent = await request.get(session.authorize_url, { maxRedirects: 0 })
        expect(consent.status()).toBe(302)
        if (mutation === 'delete-recreate') {
          const removed = await request.delete(
            `${API_URL}/api/admin/connector-apps/${originalId}`,
            {
              headers: authHeaders(adminToken),
            }
          )
          expect(removed.status()).toBe(204)
          const missing = await request.get(`${API_URL}/api/admin/connector-apps/${originalId}`, {
            headers: authHeaders(adminToken),
          })
          expect(missing.status()).toBe(404)
          expect(await create()).not.toBe(originalId)
        } else {
          const updated = await request.patch(`${API_URL}/api/admin/connector-apps/${originalId}`, {
            headers: authHeaders(adminToken),
            data: { mcp_url: `${payload.mcp_url}?replacement=1` },
          })
          expect(updated.ok(), await updated.text()).toBeTruthy()
          expect((await updated.json()).oauth_client_registered).toBe(false)
        }

        const callback = await request.get(consent.headers().location)
        expect(callback.status()).toBe(mutation === 'delete-recreate' ? 404 : 409)
        const poll = await request.get(
          `${API_URL}/api/connector-apps/oauth/sessions/${session.session_id}/poll`,
          { headers: authHeaders(adminToken), params: { poll_token: session.poll_token } }
        )
        expect(poll.ok(), await poll.text()).toBeTruthy()
        expect((await poll.json()).status).toBe('failed')
        const installed = await request.get(`${API_URL}/api/apps/installed`, {
          headers: authHeaders(adminToken),
        })
        expect(installed.ok(), await installed.text()).toBeTruthy()
        const apps = ((await installed.json()) as { apps: InstalledAppView[] }).apps
        expect(apps.find(app => app.slug === slug)).toBeUndefined()
      } finally {
        if (replacementId) {
          const removed = await request.delete(
            `${API_URL}/api/admin/connector-apps/${replacementId}`,
            { headers: authHeaders(adminToken) }
          )
          expect(removed.status()).toBe(204)
        }
      }
    })
  }
  test('routes colliding app and upstream names through discovery and real HTTP', async ({
    request,
  }) => {
    const regularToken = await loginToken(request, REGULAR_USER)
    const runtimeToken = await connectorRuntimeToken(request, regularToken)
    const prefix = SLUG + '-identity'
    const targets = [
      { slug: prefix, raw: 'archive__lookup', name: prefix + '__archive__lookup', id: 0 },
      { slug: prefix + '__archive', raw: 'lookup', name: prefix + '_u_uarchive__lookup', id: 0 },
    ]
    const httpCalls = async () => {
      const response = await request.get(MOCK_URL + '/connector-oauth/_state')
      expect(response.ok(), await response.text()).toBeTruthy()
      return ((await response.json()) as { httpCalls: Array<{ path: string }> }).httpCalls
    }
    const invoke = async (name: string, id: string) =>
      request.post(API_URL + '/api/connector-runtime/call', {
        headers: authHeaders(runtimeToken),
        data: { name, arguments: { id } },
      })
    try {
      // Create the longer slug first: it must work without a prefix app present.
      for (const target of [...targets].reverse()) {
        const created = await request.post(API_URL + '/api/admin/connector-apps', {
          headers: authHeaders(adminToken),
          data: {
            slug: target.slug,
            name: target.slug,
            auth_type: 'oauth2',
            transport: 'http',
            mcp_url: MOCK_URL + '/connector-oauth/mcp',
            tool_allowlist: [target.raw],
            http_tools: [
              {
                name: target.raw,
                method: 'GET',
                path: '/records/' + target.slug + '/{id}',
                input_schema: {
                  type: 'object',
                  required: ['id'],
                  properties: { id: { type: 'string' } },
                },
                argument_locations: { id: 'path' },
              },
            ],
          },
        })
        expect(created.ok(), await created.text()).toBeTruthy()
        target.id = ((await created.json()) as { id: number }).id
        await authorizeViaApi(request, regularToken, target.slug)
        const called = await invoke(target.name, target.slug)
        expect(called.ok(), await called.text()).toBeTruthy()
        expect(await called.text()).toContain(target.slug)
      }
      const listed = await request.get(API_URL + '/api/connector-runtime/tools', {
        headers: authHeaders(runtimeToken),
      })
      expect(listed.ok(), await listed.text()).toBeTruthy()
      const tools = (
        (await listed.json()) as { tools: Array<{ name: string; connector_slug: string }> }
      ).tools
      expect(
        tools
          .filter(tool => targets.some(target => target.slug === tool.connector_slug))
          .map(tool => tool.name)
          .sort()
      ).toEqual(targets.map(target => target.name).sort())
      const installed = await request.get(API_URL + '/api/apps/installed', {
        headers: authHeaders(regularToken),
      })
      expect(installed.ok(), await installed.text()).toBeTruthy()
      const apps = ((await installed.json()) as { apps: InstalledAppView[] }).apps
      for (const target of targets) {
        expect(apps.find(app => app.slug === target.slug)?.tool_summaries).toEqual([
          expect.objectContaining({ name: target.name, raw_tool_name: target.raw }),
        ])
      }
      const before = await httpCalls()
      for (const target of targets) {
        const called = await invoke(target.name, target.slug)
        expect(called.ok(), await called.text()).toBeTruthy()
        expect(await called.text()).toContain(target.slug)
      }
      expect((await httpCalls()).slice(before.length).map(call => call.path)).toEqual(
        targets.map(target => '/connector-oauth/mcp/records/' + target.slug + '/' + target.slug)
      )
      const foreignRuntime = await connectorRuntimeToken(request, adminToken)
      const unauthorized = await request.post(API_URL + '/api/connector-runtime/call', {
        headers: authHeaders(foreignRuntime),
        data: { name: targets[1].name, arguments: { id: 'foreign' } },
      })
      expect(unauthorized.status()).toBe(401)
      expect((await httpCalls()).length).toBe(before.length + targets.length)
    } finally {
      for (const target of targets) {
        if (!target.id) continue
        const removed = await request.delete(API_URL + '/api/admin/connector-apps/' + target.id, {
          headers: authHeaders(adminToken),
        })
        expect(removed.status()).toBe(204)
      }
    }
  })
})
