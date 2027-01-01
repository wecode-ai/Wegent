// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import {
  expect,
  test as base,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from '@playwright/test'
import { createAuthenticatedSocketClient } from '../../../../packages/chat-core/src/socket/authenticatedSocketClient'
import { ADMIN_USER, REGULAR_USER } from '../../config/test-users'
import { DataBuilders } from '../../fixtures/data-builders'
import { createApiClient, type ApiClient } from '../../utils/api-client'
import { buildStorageState, getJwtExpiryMs } from '../../utils/auth-state'

const accountMenu = (page: Page) =>
  page.getByTestId('task-sidebar').getByTestId('user-floating-menu-toggle')

async function openSignedInChat(page: Page, username: string) {
  await page.addInitScript(() => localStorage.setItem('user_onboarding_completed', 'true'))
  await page.goto('/chat', { waitUntil: 'domcontentloaded' })
  await expect(accountMenu(page), 'Signed-in account in the task sidebar').toContainText(username, {
    timeout: 8000,
  })
}

async function openAccountDialog(page: Page) {
  await accountMenu(page).click({ timeout: 3000 })
  await page
    .getByTestId('task-sidebar')
    .getByTestId('user-floating-menu-accounts')
    .click({ timeout: 3000 })
}

async function switchAndReturn(page: Page, targetId: number, target: string, actor: string) {
  await page.getByTestId(`account-switch-${targetId}`).click({ timeout: 5000 })
  await expect(page.getByTestId('impersonation-banner'), 'Temporary identity notice').toContainText(
    target,
    { timeout: 8000 }
  )
  await expect(accountMenu(page), 'Server confirmed the target identity').toContainText(target, {
    timeout: 8000,
  })
  await expect(page.getByTestId('user-floating-menu-accounts')).toHaveCount(0)
  await page.getByTestId('impersonation-exit').click({ timeout: 3000 })
  await expect(accountMenu(page), 'Original identity restored after exit').toContainText(actor, {
    timeout: 8000,
  })
  await expect(page.getByTestId('impersonation-banner')).toHaveCount(0)
}

// Let both operations finish registering resources before fixture teardown on failure.
async function prepareNextActor<T>(setup: Promise<T>, identityCheck: Promise<void>) {
  const [actor, check] = await Promise.allSettled([setup, identityCheck])
  if (actor.status === 'rejected') throw actor.reason
  if (check.status === 'rejected') throw check.reason
  return actor.value
}

async function createBotAccount(page: Page, name: string, ownerId: number, created: number[]) {
  await page.getByTestId('bot-account-name').fill(name, { timeout: 3000 })
  const response = page.waitForResponse(
    r =>
      r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/users/bot-accounts'),
    { timeout: 8000 }
  )
  await page.getByTestId('bot-account-create').click({ timeout: 3000 })
  const result = await response
  expect(result.status()).toBe(201)
  const bot = (await result.json()) as { id: number; owner_id: number }
  created.push(bot.id)
  expect(bot.owner_id).toBe(ownerId)
  await expect(page.getByTestId(`account-row-${bot.id}`)).toContainText(name, { timeout: 5000 })
  return bot.id
}

async function findMember(page: Page, username: string) {
  await page.getByTestId('bot-member-name').fill(username, { timeout: 3000 })
  await page.getByTestId('bot-member-search').click({ timeout: 3000 })
  await expect(page.getByTestId('bot-member-result')).toHaveText(username, { timeout: 5000 })
}

async function transferBot(owner: Page, botId: number, name: string, username: string) {
  await findMember(owner, username)
  await owner.getByTestId('bot-transfer').click({ timeout: 3000 })
  const confirmation = owner.getByTestId('bot-access-panel').getByRole('heading', { level: 3 })
  await expect(confirmation).toContainText(name)
  await expect(confirmation).toContainText(username)
  const transfer = owner.waitForResponse(
    response =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname.endsWith(`/users/bot-accounts/${botId}/transfer`),
    { timeout: 5000 }
  )
  await owner.getByTestId('bot-transfer-confirm').click({ timeout: 3000 })
  expect((await transfer).status()).toBe(204)
}

async function loginApi(request: APIRequestContext, username: string, password: string) {
  const api = createApiClient(request)
  const result = await api.login(username, password, 1)
  expect(result.status).toBe(200)
  return { api, token: result.data!.access_token }
}

interface AccountResources {
  admin: ApiClient
  userIds: number[]
  botIds: number[]
  contexts: BrowserContext[]
  clients: ReturnType<typeof createAuthenticatedSocketClient>[]
}

// Playwright tears this fixture down before disposing the request used to delete accounts.
const test = base.extend<{ accounts: AccountResources }>({
  accounts: async ({ request }, use) => {
    const { api: admin } = await loginApi(request, ADMIN_USER.username, ADMIN_USER.password)
    const accounts: AccountResources = { admin, userIds: [], botIds: [], contexts: [], clients: [] }
    try {
      await use(accounts)
    } finally {
      for (const client of accounts.clients) client.dispose()
      for (const context of accounts.contexts) await context.close()
      for (const id of accounts.botIds) expect((await admin.adminDeleteUser(id)).status).toBe(204)
      for (const id of accounts.userIds) expect((await admin.adminDeleteUser(id)).status).toBe(204)
    }
  },
})

test('transferring a bot preserves other maintainers until the new owner removes them', async ({
  page,
  browser,
  baseURL,
  request,
  accounts,
}) => {
  const { admin, userIds, botIds, contexts, clients } = accounts

  async function openChat(token: string) {
    const client = createAuthenticatedSocketClient({
      socketBaseUrl: () => process.env.E2E_API_URL || 'http://localhost:8000',
      getToken: () => token,
      namespace: '/chat',
      timeout: 5000,
    })
    clients.push(client)
    await client.ensureConnected()
    const socket = client.getRawSocket()!
    let closed: string | undefined
    socket.once('disconnect', reason => {
      closed = reason
      client.disconnect()
    })
    return {
      socket,
      expectRevoked: (message: string) =>
        expect.poll(() => closed, { message, timeout: 3000 }).toBe('io server disconnect'),
    }
  }

  async function createUser() {
    const user = DataBuilders.user()
    const created = await admin.adminCreateUser(user)
    expect(created.status).toBe(201)
    const id = (created.data as { id: number }).id
    userIds.push(id)
    return { ...user, id }
  }
  async function signIn(username: string, password: string) {
    const { api, token } = await loginApi(request, username, password)
    const context = await browser.newContext({
      baseURL,
      storageState: buildStorageState(baseURL!, token, getJwtExpiryMs(token)),
    })
    contexts.push(context)
    const page = await context.newPage()
    await openSignedInChat(page, username)
    return { page, api }
  }

  const user = await createUser()
  const ownerId = user.id
  await openSignedInChat(page, ADMIN_USER.username)
  await openAccountDialog(page)
  const search = page.getByTestId('account-search')
  await search.fill(user.user_name, { timeout: 5000 })
  await page.getByTestId(`account-owner-${ownerId}`).click({ timeout: 5000 })
  const name = `e2e-bot-${ownerId}`
  const botId = await createBotAccount(page, name, ownerId, botIds)
  await search.fill(user.user_name, { timeout: 3000 })

  // Open each dialog only after the corresponding grant so it reads current access.
  const { page: owner, api: ownerApi } = await prepareNextActor(
    signIn(user.user_name, user.password),
    switchAndReturn(page, ownerId, user.user_name, ADMIN_USER.username)
  )
  await openAccountDialog(owner)
  await expect(owner.getByTestId(`account-row-${botId}`)).toContainText(name, { timeout: 5000 })
  await expect(owner.getByTestId('account-search')).toHaveCount(0)
  await expect(owner.locator('[data-testid^="account-owner-"]')).toHaveCount(0)
  const ownId = await createBotAccount(owner, `e2e-own-bot-${ownerId}`, ownerId, botIds)

  const { page: maintainer, api: memberApi } = await prepareNextActor(
    signIn(REGULAR_USER.username, REGULAR_USER.password),
    switchAndReturn(owner, botId, name, user.user_name)
  )
  const member = await memberApi.get<{ id: number }>('/api/users/me')
  expect(member.status).toBe(200)
  const manage = `bot-manage-${botId}`
  const membership = `bot-maintainer-${member.data!.id}`
  await openAccountDialog(owner)
  await owner.getByTestId(manage).click({ timeout: 5000 })
  await expect(owner.getByTestId('bot-current-owner')).toContainText(user.user_name)
  await findMember(owner, REGULAR_USER.username)
  await owner.getByTestId('bot-maintainer-add').click({ timeout: 3000 })
  await expect(owner.getByTestId(membership)).toContainText(REGULAR_USER.username)

  await openAccountDialog(maintainer)
  await expect(maintainer.getByTestId(`account-row-${botId}`)).toContainText(name)
  await expect(maintainer.getByTestId(manage)).toHaveCount(0)
  const other = await prepareNextActor(
    createUser(),
    switchAndReturn(maintainer, botId, name, REGULAR_USER.username)
  )
  const botPath = `/api/users/bot-accounts/${botId}`
  const grant = `${botPath}/maintainers/${other.id}`
  const transfer = { expected_owner_id: ownerId, owner_id: other.id }
  expect((await memberApi.post(`${botPath}/transfer`, transfer)).status).toBe(403)
  expect((await memberApi.put(grant)).status).toBe(403)
  expect((await admin.put(grant)).status).toBe(204)
  expect((await memberApi.delete(grant)).status).toBe(403)

  // Keep this maintainer's delegated session open across both changes of authority.
  const { api: otherApi } = await loginApi(request, other.user_name, other.password)
  const switchToBot = () =>
    otherApi.post<{ access_token: string }>('/api/auth/impersonate', { user_id: botId })
  const session = await switchToBot()
  expect(session.status).toBe(200)
  const botSession = createApiClient(request, undefined, session.data!.access_token)

  const prior = await ownerApi.post<{ access_token: string }>('/api/auth/impersonate', {
    user_id: botId,
  })
  expect(prior.status).toBe(200)
  const [priorChat, retainedChat] = await Promise.all([
    openChat(prior.data!.access_token),
    openChat(session.data!.access_token),
  ])
  await transferBot(owner, botId, name, REGULAR_USER.username)
  await priorChat.expectRevoked('Transfer closes the previous owner’s existing chat session')
  await expect(owner.getByTestId(`account-row-${ownId}`)).toBeVisible()
  await expect(owner.getByTestId(`account-row-${botId}`)).toHaveCount(0)
  expect((await ownerApi.post('/api/auth/impersonate', { user_id: botId })).status).toBe(403)
  await openAccountDialog(maintainer)
  await maintainer.getByTestId(manage).click({ timeout: 5000 })
  await expect(maintainer.getByTestId('bot-current-owner')).toContainText(REGULAR_USER.username)
  await expect(maintainer.getByTestId(membership)).toHaveCount(0)
  const retained = maintainer.getByTestId(`bot-maintainer-${other.id}`)
  await expect(retained).toContainText(other.user_name)
  const current = await botSession.get<{ id: number }>('/api/users/me')
  expect(current.status).toBe(200)
  expect(current.data?.id).toBe(botId)
  expect((await switchToBot()).status).toBe(200)

  expect(retainedChat.socket.connected, 'Other maintainer stays connected after transfer').toBe(
    true
  )
  await maintainer.getByTestId(`bot-maintainer-remove-${other.id}`).click({ timeout: 3000 })
  await expect(retained).toHaveCount(0, { timeout: 5000 })
  await retainedChat.expectRevoked('Removal closes the maintainer’s existing chat session')
  expect((await botSession.getCurrentUser()).status).toBe(401)
  expect((await switchToBot()).status).toBe(403)
})
