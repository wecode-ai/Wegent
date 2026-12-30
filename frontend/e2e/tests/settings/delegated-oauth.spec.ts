// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { ADMIN_USER, REGULAR_USER } from '../../config/test-users'
import { createApiClient } from '../../utils/api-client'
import { buildStorageState, getJwtExpiryMs } from '../../utils/auth-state'

const base = (process.env.E2E_API_URL || 'http://localhost:8000') + '/api'
const oauth = base + '/external/oauth/delegated'

test('model delegation requires approval and allows user withdrawal', async ({
  browser,
  request,
  baseURL,
}) => {
  const login = async (user: typeof REGULAR_USER) => {
    const response = await createApiClient(request).login(user.username, user.password)
    expect(response.data?.access_token).toBeTruthy()
    return response.data!.access_token
  }
  const developer = await login(REGULAR_USER)
  const admin = await login(ADMIN_USER)
  const headers = { Authorization: 'Bearer ' + developer }
  const userHeaders = { Authorization: 'Bearer ' + admin }
  const purpose = 'draft-' + randomBytes(8).toString('hex')
  const approve = async (id: number) => {
    const applied = await request.post(base + '/oauth-reviews', {
      headers,
      data: { client_kind_id: id, purpose },
    })
    expect(applied.ok(), await applied.text()).toBeTruthy()
    const list = await request.get(base + '/oauth-reviews', { headers })
    const review = (await list.json()).find(
      (item: { client_kind_id: number }) => item.client_kind_id === id
    )
    expect(review.status).toBe('pending')
    const approved = await request.post(base + '/admin/oauth-reviews/' + review.version, {
      headers: userHeaders,
      data: { approved: true },
    })
    expect(approved.ok(), await approved.text()).toBeTruthy()
    return review.version as string
  }
  const qualification = await approve(0)
  const callback = new URL('/login', baseURL).href
  let clientId: number | undefined
  try {
    const created = await request.post(base + '/oauth-clients', {
      headers,
      data: { name: purpose, client_type: 'public', redirect_uris: [callback] },
    })
    expect(created.ok(), await created.text()).toBeTruthy()
    const app = await created.json()
    clientId = app.id
    const origin = new URL(baseURL!).origin
    const ownerContext = await browser.newContext({
      storageState: buildStorageState(origin, developer, getJwtExpiryMs(developer)),
    })
    try {
      const center = await ownerContext.newPage()
      await center.goto(new URL('/developer', origin).href, { waitUntil: 'domcontentloaded' })
      await center.getByTestId(`oauth-select-${app.id}`).click({ timeout: 5000 })
      await expect(center.getByRole('heading', { name: purpose })).toBeVisible({ timeout: 3000 })
      await expect(center.getByTestId('oauth-grants')).toHaveCount(0)
      await center.getByTestId('oauth-security').click({ timeout: 3000 })
      await expect(center.getByText(callback, { exact: true })).toBeVisible({ timeout: 3000 })
      await center.getByTestId('oauth-reviews').click({ timeout: 3000 })
      await expect(center.getByTestId('oauth-apply')).toBeDisabled({ timeout: 3000 })
    } finally {
      await ownerContext.close()
    }
    await approve(app.id)
    const signIn = async (reuse = false) => {
      const verifier = randomBytes(48).toString('base64url')
      const state = randomBytes(24).toString('base64url')
      const params = {
        response_type: 'code',
        client_id: app.client_id,
        redirect_uri: callback,
        state,
        scope: 'userinfo.read models.invoke',
        code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      }
      const redirect = await request.get(oauth + '/authorize', { params, maxRedirects: 0 })
      expect(redirect.status()).toBe(302)
      const link = new URL(redirect.headers().location)
      const context = await browser.newContext({
        storageState: buildStorageState(link.origin, admin, getJwtExpiryMs(admin)),
      })
      try {
        const page = await context.newPage()
        const returning = page.waitForRequest(
          r => r.isNavigationRequest() && r.url().startsWith(callback + '?'),
          { timeout: 5000 }
        )
        await page.goto(link.href, { waitUntil: 'domcontentloaded' })
        if (!reuse) {
          const permissions = page.getByRole('list', { name: /申请权限|Permissions/i })
          await expect(
            permissions.getByText(/读取你的用户 ID 和用户名|Read your user ID and username/i)
          ).toBeVisible({ timeout: 5000 })
          await expect(permissions.getByText(/消耗你的模型额度|use your model quota/i)).toBeVisible(
            {
              timeout: 3000,
            }
          )
          await expect(permissions).not.toContainText(/userinfo\.read|models\.invoke|邮箱|email/i)
          await page.getByTestId('oauth-authorize-approve').click({ timeout: 3000 })
        }
        const result = new URL((await returning).url())
        expect(result.searchParams.get('state')).toBe(state)
        const exchanged = await request.post(oauth + '/token', {
          form: {
            grant_type: 'authorization_code',
            client_id: app.client_id,
            redirect_uri: callback,
            code_verifier: verifier,
            code: result.searchParams.get('code')!,
          },
        })
        expect(exchanged.status()).toBe(200)
        const bearer = { Authorization: 'Bearer ' + (await exchanged.json()).access_token }
        const profile = () => request.get(oauth + '/userinfo', { headers: bearer })
        expect((await (await profile()).json()).user_name).toBe(ADMIN_USER.username)
        return profile
      } finally {
        await context.close()
      }
    }
    const first = await signIn()
    const second = await signIn(true)
    expect((await first()).status()).toBe(200)
    const grants = await request.get(base + '/oauth-model-grants', { headers: userHeaders })
    expect(grants.ok()).toBeTruthy()
    const matches = (await grants.json()).items.filter((g: { name: string }) => g.name === purpose)
    expect(matches).toHaveLength(1)
    const personalContext = await browser.newContext({
      storageState: buildStorageState(origin, admin, getJwtExpiryMs(admin)),
    })
    try {
      const settings = await personalContext.newPage()
      await settings.goto(new URL('/settings?tab=authorized-apps', origin).href, {
        waitUntil: 'domcontentloaded',
      })
      await settings.getByTestId(`oauth-revoke-${matches[0].id}`).click({ timeout: 5000 })
      await expect(settings.getByTestId('oauth-client-create-button')).toHaveCount(0)
      await settings.getByTestId('oauth-revoke-cancel').click({ timeout: 3000 })
      expect((await first()).status()).toBe(200)
    } finally {
      await personalContext.close()
    }
    const revoked = await request.delete(base + '/oauth-model-grants/' + matches[0].id, {
      headers: userHeaders,
    })
    expect(revoked.ok()).toBeTruthy()
    expect((await first()).status()).toBe(401)
    expect((await second()).status()).toBe(401)
  } finally {
    if (clientId) await request.delete(base + '/oauth-clients/' + clientId, { headers })
    await request.post(base + '/admin/oauth-reviews/' + qualification, {
      headers: userHeaders,
      data: { approved: false },
    })
  }
})
