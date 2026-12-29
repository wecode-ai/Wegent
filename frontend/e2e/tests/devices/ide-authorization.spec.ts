// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { expect, test } from '@playwright/test'
import { REGULAR_USER } from '../../config/test-users'
import { LoginPage } from '../../pages/auth/login.page'

test.use({ storageState: { cookies: [], origins: [] } })

test('an IDE bookmark survives login and stops when the device is gone', async ({ page }) => {
  const device = `removed-${crypto.randomUUID()}`
  const target = `/ide/authorize?device=${device}&folder=L3dvcmtzcGFjZQ`
  await page.goto(target, { waitUntil: 'domcontentloaded' })
  await expect(page, 'Login must retain the IDE recovery target').toHaveURL(
    url => url.pathname === '/login' && url.searchParams.get('redirect') === target,
    { timeout: 10000 }
  )
  const login = new LoginPage(page)
  await login.fillCredentials(REGULAR_USER.username, REGULAR_USER.password)
  const denied = page.waitForResponse(
    response =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/devices/${device}/code-server`,
    { timeout: 10000 }
  )
  await login.clickLogin()
  const response = await denied
  expect(response.request().postDataJSON()).toEqual({ path: '/workspace' })
  expect(response.status(), 'Backend must reject a missing device').toBe(400)
  await expect(
    page.getByTestId('retry-ide-authorization'),
    'Recovery must stop after denial'
  ).toBeVisible({ timeout: 5000 })
  expect(new URL(page.url()).pathname).toBe('/ide/authorize')
})
