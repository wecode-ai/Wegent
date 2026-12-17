// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, type Locator, type Page } from '@playwright/test'
import { createAuthenticatedSocketClient } from '../../../../packages/chat-core/src/socket/authenticatedSocketClient'
import { checked, test, type HistoryAccount } from '../../fixtures/recent-team-history'

const API_URL = process.env.E2E_API_URL || 'http://localhost:8000'
type Json = Record<string, unknown>
type Binding = {
  channel_id: number
  channel_binding_revision: number
  bind_group: boolean
  group_conversation_id?: string | null
  binding_session_id?: string | null
}

async function fixture(
  history: HistoryAccount,
  subscriptionId: number,
  data: Json
): Promise<unknown> {
  if (!process.env.DATABASE_URL) throw new Error('Rebind E2E requires the isolated DATABASE_URL')
  const child = promisify(execFile)(
    'uv',
    [
      'run',
      '--no-sync',
      '--no-env-file',
      'python',
      resolve(__dirname, '../../fixtures/subscription-notification-rebind-state.py'),
    ],
    {
      cwd: resolve(__dirname, '../../../../backend'),
      env: { ...process.env, PYTHONPATH: '.:..' },
      timeout: 45_000,
    }
  )
  child.child.stdin!.end(
    JSON.stringify({ prefix: history.prefix, subscription_id: subscriptionId, ...data })
  )
  const line = (await child).stdout.split('\n').find(row => row.startsWith('REBIND_E2E_STATE '))
  expect(line, 'The real binding fixture must return persisted state').toBeTruthy()
  return JSON.parse(line!.slice('REBIND_E2E_STATE '.length))
}

async function prepare(
  history: HistoryAccount
): Promise<{ subscriptionId: number; channelId: number }> {
  const team = await history.teamWithModes('notification-rebind', ['chat'])
  const subscription = checked(
    await history.api.post<{ id: number }>('/api/subscriptions', {
      name: `${history.prefix}-subscription`,
      display_name: `${history.prefix}-subscription`,
      team_id: team.id,
      trigger_type: 'cron',
      trigger_config: { expression: '0 9 1 1 *', timezone: 'Asia/Shanghai' },
      prompt_template: 'Reply with a short notification rebind confirmation.',
      enabled: false,
    }),
    201
  )
  const binding = (await fixture(history, subscription.id, { operation: 'prepare' })) as Binding
  return { subscriptionId: subscription.id, channelId: binding.channel_id }
}

async function openEditor(page: Page, history: HistoryAccount, channelId: number) {
  await page.goto('/feed/subscriptions', { waitUntil: 'domcontentloaded' })
  await expect(page.getByText(`${history.prefix}-subscription`, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /^(编辑|edit)$/i }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const status = dialog.getByTestId(`group-delivery-status-${channelId}`)
  await expect(status).toContainText('Old E2E Group')
  return { dialog, status }
}

async function save(dialog: Locator) {
  await dialog.getByRole('button', { name: /^(保存|save)$/i }).click()
}

function settingsPath(id: number) {
  return `/api/subscriptions/${id}/developer/notification-settings`
}

function bindingPath(id: number, action: 'start' | 'cancel') {
  return `/api/subscriptions/${id}/developer/binding/${action}`
}

test('rebind ignores a stale event and unbind persists after the pending session cleared', async ({
  page,
  history,
}) => {
  const { subscriptionId, channelId } = await prepare(history)
  const observer = createAuthenticatedSocketClient({
    socketBaseUrl: () => API_URL,
    getToken: () => history.token,
    namespace: '/chat',
  })
  const groups: Json[] = []
  observer.socket.on('subscription:group_info_received', payload => groups.push(payload as Json))
  let releaseStart!: () => void
  let startReleased = false
  const startGate = new Promise<void>(resolve => {
    releaseStart = resolve
  })
  const releaseStartOnce = () => {
    if (startReleased) return
    startReleased = true
    releaseStart()
  }
  let fetched!: () => void
  const fetchedStart = new Promise<void>(resolve => {
    fetched = resolve
  })
  let startBody: { session_id: string } | undefined
  let startRouteStarted = false
  let finishStartRoute!: () => void
  let startRouteFinishedFlag = false
  const startRouteFinished = new Promise<void>(resolve => {
    finishStartRoute = resolve
  })
  const finishStartRouteOnce = () => {
    if (startRouteFinishedFlag) return
    startRouteFinishedFlag = true
    finishStartRoute()
  }
  const startPath = bindingPath(subscriptionId, 'start')
  const isStart = (url: URL) => url.pathname === startPath
  await page.route(isStart, async route => {
    startRouteStarted = true
    try {
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      startBody = (await response.json()) as { session_id: string }
      fetched()
      await startGate
      await route.fulfill({ response })
    } finally {
      finishStartRouteOnce()
    }
  })

  const settleStartRoute = async () => {
    releaseStartOnce()
    if (!startRouteStarted) finishStartRouteOnce()
    await startRouteFinished
    await page.unroute(isStart).catch(() => undefined)
  }

  try {
    await observer.ensureConnected()
    const { dialog, status } = await openEditor(page, history, channelId)
    await dialog
      .getByTestId(`notification-channel-config-${channelId}`)
      .getByRole('button', { name: /rebind|re-bind|重新绑定/i })
      .click()
    await fetchedStart
    const waiting = (await fixture(history, subscriptionId, {
      operation: 'snapshot',
      channel_id: channelId,
    })) as Binding
    expect(waiting).toMatchObject({
      bind_group: false,
      group_conversation_id: null,
      binding_session_id: startBody!.session_id,
    })

    const newGroup = `new-e2e-group-${history.prefix}`
    const confirmed = (await fixture(history, subscriptionId, {
      operation: 'confirm',
      channel_id: channelId,
      group_conversation_id: newGroup,
      group_name: 'New E2E Group',
      session_id: startBody!.session_id,
    })) as { snapshot: Binding }
    expect(confirmed.snapshot).toMatchObject({ bind_group: true, group_conversation_id: newGroup })
    await fixture(history, subscriptionId, {
      operation: 'emit_stale',
      channel_id: channelId,
      session_id: `${startBody!.session_id}-stale`,
    })
    await expect
      .poll(() => groups.map(item => item.group_conversation_id), { timeout: 10_000 })
      .toEqual(expect.arrayContaining([newGroup, 'stale-e2e-group']))

    await settleStartRoute()
    await expect(status).toContainText('New E2E Group')
    await expect(status).not.toContainText('Stale E2E Group')

    const cancelResponse = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === bindingPath(subscriptionId, 'cancel')
    )
    await dialog
      .getByTestId(`notification-channel-config-${channelId}`)
      .getByRole('button', { name: /unbind|解除绑定/i })
      .click()
    const cancelled = await cancelResponse
    expect(cancelled.status()).toBe(200)
    expect(await cancelled.json()).toMatchObject({ applied: false })
    await expect(status).toContainText(/尚未绑定|not bound/i)

    const put = page.waitForResponse(
      response =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === settingsPath(subscriptionId)
    )
    await save(dialog)
    expect((await put).status()).toBe(200)
    await expect(dialog).toBeHidden()
    expect(
      await fixture(history, subscriptionId, { operation: 'snapshot', channel_id: channelId })
    ).toMatchObject({ bind_group: false, group_conversation_id: null })
  } finally {
    await settleStartRoute()
    observer.dispose()
    await fixture(history, subscriptionId, { operation: 'cleanup', channel_id: channelId })
    await history.api.delete(`/api/subscriptions/${subscriptionId}`)
  }
})

test('a stale edit gets a real 409 then retries without restoring the other page unbind', async ({
  page,
  history,
}) => {
  const { subscriptionId, channelId } = await prepare(history)
  const secondPage = await page.context().newPage()
  try {
    const first = await openEditor(page, history, channelId)
    const second = await openEditor(secondPage, history, channelId)
    const secondCancel = secondPage.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === bindingPath(subscriptionId, 'cancel')
    )
    await second.dialog
      .getByTestId(`notification-channel-config-${channelId}`)
      .getByRole('button', { name: /unbind|解除绑定/i })
      .click()
    expect((await secondCancel).status()).toBe(200)
    await expect(second.status).toContainText(/尚未绑定|not bound/i)
    const secondPut = secondPage.waitForResponse(
      response =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === settingsPath(subscriptionId)
    )
    await save(second.dialog)
    expect((await secondPut).status()).toBe(200)
    await expect(second.dialog).toBeHidden()
    expect(
      await fixture(history, subscriptionId, { operation: 'snapshot', channel_id: channelId })
    ).toMatchObject({ bind_group: false, group_conversation_id: null })

    const stale = page.waitForResponse(
      response =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === settingsPath(subscriptionId)
    )
    await save(first.dialog)
    expect((await stale).status()).toBe(409)
    await expect(first.dialog).toBeVisible()
    await expect(
      page
        .locator('[data-sonner-toast], [role="status"]')
        .filter({ hasText: /failed to save|保存.*失败/i })
        .first()
    ).toBeVisible()
    expect(
      await fixture(history, subscriptionId, { operation: 'snapshot', channel_id: channelId })
    ).toMatchObject({ bind_group: false, group_conversation_id: null })

    const retry = page.waitForResponse(
      response =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === settingsPath(subscriptionId)
    )
    await save(first.dialog)
    expect((await retry).status()).toBe(200)
    await expect(first.dialog).toBeHidden()
    expect(
      await fixture(history, subscriptionId, { operation: 'snapshot', channel_id: channelId })
    ).toMatchObject({ bind_group: false, group_conversation_id: null })
  } finally {
    await secondPage.close()
    await fixture(history, subscriptionId, { operation: 'cleanup', channel_id: channelId })
    await history.api.delete(`/api/subscriptions/${subscriptionId}`)
  }
})
