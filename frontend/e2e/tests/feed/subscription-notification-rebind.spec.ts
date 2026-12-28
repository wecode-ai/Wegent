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
type BindingConfig = {
  channel_id: number
  bind_private: boolean
  bind_group: boolean
  group_conversation_id?: string | null
  group_name?: string | null
}

type Binding = BindingConfig & {
  channel_binding_revision: number
  binding_session_id?: string | null
  notification_level: string
  notification_channel_ids: number[]
  channel_binding_configs: BindingConfig[]
  channel_ids?: number[]
}

async function fixture(
  history: HistoryAccount,
  subscriptionId: number | null,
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
      env: { ...process.env, PYTHONPATH: '../backend-rs/tests/.legacy:.:..' },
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
  history: HistoryAccount,
  channelCount = 1
): Promise<{ subscriptionId: number; channelIds: number[]; binding: Binding }> {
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
  const binding = (await fixture(history, subscription.id, {
    operation: 'prepare',
    channel_count: channelCount,
  })) as Binding
  return { subscriptionId: subscription.id, channelIds: binding.channel_ids!, binding }
}

async function prepareDraft(
  history: HistoryAccount
): Promise<{ channelId: number; channelIds: number[] }> {
  await history.teamWithModes('notification-draft', ['chat'])
  const prepared = (await fixture(history, null, {
    operation: 'prepare_draft',
  })) as { channel_id: number; channel_ids: number[] }
  return { channelId: prepared.channel_id, channelIds: prepared.channel_ids }
}

async function openEditor(
  page: Page,
  history: HistoryAccount,
  expectedGroups: Record<number, string>
) {
  await page.goto('/feed/subscriptions', { waitUntil: 'domcontentloaded' })
  await expect(page.getByText(`${history.prefix}-subscription`, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /^(编辑|edit)$/i }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const statuses = new Map<number, Locator>()
  for (const [channelId, expectedGroup] of Object.entries(expectedGroups)) {
    const status = dialog.getByTestId(`group-delivery-status-${channelId}`)
    await expect(status).toContainText(expectedGroup)
    statuses.set(Number(channelId), status)
  }
  return { dialog, statuses }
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
  const { subscriptionId, channelIds } = await prepare(history)
  const channelId = channelIds[0]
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
    const { dialog, statuses } = await openEditor(page, history, {
      [channelId]: 'Old E2E Group',
    })
    const status = statuses.get(channelId)!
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

    const confirmedEvent = groups.find(item => item.group_conversation_id === newGroup)!
    expect(confirmedEvent.notification_channel_ids).toEqual([channelId])
    expect(confirmedEvent.channel_binding_configs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          channel_id: channelId,
          bind_group: true,
          group_conversation_id: newGroup,
        }),
      ])
    )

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
    expect(await cancelled.json()).toMatchObject({ applied: true })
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
    await fixture(history, subscriptionId, {
      operation: 'cleanup',
      channel_ids: [channelId],
    })
    await history.api.delete(`/api/subscriptions/${subscriptionId}`)
  }
})

function configFor(binding: Binding, channelId: number): BindingConfig {
  const config = binding.channel_binding_configs.find(item => item.channel_id === channelId)
  expect(config, 'binding snapshot must include channel ' + channelId).toBeTruthy()
  return config!
}

test('two pages retain full settings while rebinding a second channel', async ({
  page,
  history,
}) => {
  const { subscriptionId, channelIds } = await prepare(history, 2)
  const [firstChannel, secondChannel] = channelIds
  const secondPage = await page.context().newPage()
  try {
    const firstPageState = await openEditor(page, history, {
      [firstChannel]: 'Old E2E Group',
    })
    const secondPageState = await openEditor(secondPage, history, {
      [firstChannel]: 'Old E2E Group',
    })
    await expect(
      firstPageState.dialog.getByTestId('notification-channel-card-' + secondChannel)
    ).toBeVisible()
    await expect(
      secondPageState.dialog.getByTestId('notification-channel-card-' + secondChannel)
    ).toBeVisible()

    const cancelFirst = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === bindingPath(subscriptionId, 'cancel')
    )
    await firstPageState.dialog
      .getByTestId('notification-channel-config-' + firstChannel)
      .getByRole('button', { name: /unbind|解除绑定/i })
      .click()
    const cancelBody = (await (await cancelFirst).json()) as Binding
    expect(cancelBody.notification_channel_ids).toEqual([firstChannel])
    expect(configFor(cancelBody, firstChannel)).toMatchObject({
      bind_group: false,
      group_conversation_id: null,
    })
    expect(configFor(cancelBody, secondChannel).bind_group).toBe(true)
    await expect(firstPageState.statuses.get(firstChannel)!).toContainText(/尚未绑定|not bound/i)

    const secondCard = secondPageState.dialog.getByTestId(
      'notification-channel-card-' + secondChannel
    )
    await secondCard.getByRole('button').click()
    const startSecond = secondPage.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === bindingPath(subscriptionId, 'start')
    )
    await secondPageState.dialog
      .getByTestId('notification-channel-config-' + secondChannel)
      .getByRole('button', { name: /rebind|re-bind|重新绑定/i })
      .click()
    const startBody = (await (await startSecond).json()) as Binding & {
      session_id: string
    }
    expect(startBody.notification_channel_ids).toEqual([firstChannel])
    expect(configFor(startBody, firstChannel)).toMatchObject({
      bind_group: false,
      group_conversation_id: null,
    })

    const secondGroup = 'second-channel-group-' + history.prefix
    await fixture(history, subscriptionId, {
      operation: 'confirm',
      channel_id: secondChannel,
      group_conversation_id: secondGroup,
      group_name: 'Second E2E Group',
      session_id: startBody.session_id,
    })
    const secondStatus = secondPageState.dialog.getByTestId(
      'group-delivery-status-' + secondChannel
    )
    await expect(secondStatus).toContainText('Second E2E Group')

    const secondSave = secondPage.waitForResponse(
      response =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === settingsPath(subscriptionId)
    )
    await save(secondPageState.dialog)
    expect((await secondSave).status()).toBe(200)
    await expect(secondPageState.dialog).toBeHidden()
    const afterSecondSave = (await fixture(history, subscriptionId, {
      operation: 'snapshot',
      channel_id: secondChannel,
    })) as Binding
    expect(afterSecondSave.notification_channel_ids).toEqual([firstChannel, secondChannel])
    expect(configFor(afterSecondSave, firstChannel)).toMatchObject({
      bind_group: false,
      group_conversation_id: null,
    })
    expect(configFor(afterSecondSave, secondChannel)).toMatchObject({
      bind_group: true,
      group_conversation_id: secondGroup,
    })

    const staleSave = page.waitForResponse(
      response =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === settingsPath(subscriptionId)
    )
    await save(firstPageState.dialog)
    const staleResponse = await staleSave
    expect(staleResponse.status()).toBe(409)
    const conflict = (await staleResponse.json()) as {
      detail: {
        notification_channel_ids: number[]
        channel_binding_configs: BindingConfig[]
      }
    }
    expect(conflict.detail.notification_channel_ids).toEqual([firstChannel, secondChannel])
    expect(
      conflict.detail.channel_binding_configs.find(item => item.channel_id === secondChannel)
    ).toMatchObject({ bind_group: true, group_conversation_id: secondGroup })
    await expect(firstPageState.dialog).toBeVisible()

    const retry = page.waitForResponse(
      response =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === settingsPath(subscriptionId)
    )
    await save(firstPageState.dialog)
    expect((await retry).status()).toBe(200)
    await expect(firstPageState.dialog).toBeHidden()
    const finalBinding = (await fixture(history, subscriptionId, {
      operation: 'snapshot',
      channel_id: secondChannel,
    })) as Binding
    expect(finalBinding.notification_channel_ids).toEqual([firstChannel, secondChannel])
    expect(configFor(finalBinding, firstChannel)).toMatchObject({
      bind_group: false,
      group_conversation_id: null,
    })
    expect(configFor(finalBinding, secondChannel)).toMatchObject({
      bind_group: true,
      group_conversation_id: secondGroup,
    })
  } finally {
    await secondPage.close()
    await fixture(history, subscriptionId, {
      operation: 'cleanup',
      channel_ids: channelIds,
    })
    await history.api.delete('/api/subscriptions/' + subscriptionId)
  }
})

test('a stale unbind adopts the replacement confirmation and preserves it', async ({
  page,
  history,
}) => {
  const { subscriptionId, channelIds } = await prepare(history)
  const channelId = channelIds[0]
  const secondPage = await page.context().newPage()
  try {
    const first = await openEditor(page, history, {
      [channelId]: 'Old E2E Group',
    })
    const second = await openEditor(secondPage, history, {
      [channelId]: 'Old E2E Group',
    })

    const firstStart = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === bindingPath(subscriptionId, 'start')
    )
    await first.dialog
      .getByTestId('notification-channel-config-' + channelId)
      .getByRole('button', { name: /rebind|re-bind|重新绑定/i })
      .click()
    const firstSession = ((await (await firstStart).json()) as { session_id: string }).session_id

    const secondStart = secondPage.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === bindingPath(subscriptionId, 'start')
    )
    await second.dialog
      .getByTestId('notification-channel-config-' + channelId)
      .getByRole('button', { name: /rebind|re-bind|重新绑定/i })
      .click()
    const secondSession = ((await (await secondStart).json()) as { session_id: string }).session_id
    expect(secondSession).not.toBe(firstSession)

    const replacementGroup = 'replacement-group-' + history.prefix
    await fixture(history, subscriptionId, {
      operation: 'confirm',
      channel_id: channelId,
      group_conversation_id: replacementGroup,
      group_name: 'Replacement E2E Group',
      session_id: secondSession,
    })
    await expect(second.statuses.get(channelId)!).toContainText('Replacement E2E Group')
    await expect(first.statuses.get(channelId)!).not.toContainText('Replacement E2E Group')
    await expect(first.statuses.get(channelId)!).toContainText(
      /binding in progress|waiting|等待绑定/i
    )
    const firstChannelPanel = first.dialog.getByTestId('notification-channel-config-' + channelId)
    await expect(firstChannelPanel.getByRole('button', { name: /^(cancel|取消)$/i })).toBeVisible()

    const staleCancel = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === bindingPath(subscriptionId, 'cancel')
    )
    await firstChannelPanel.getByRole('button', { name: /^(cancel|取消)$/i }).click()
    const staleResponse = await staleCancel
    expect(staleResponse.status()).toBe(200)
    const staleBody = (await staleResponse.json()) as Binding & { applied: boolean }
    expect(staleBody.applied).toBe(false)
    expect(staleBody.notification_channel_ids).toEqual([channelId])
    expect(configFor(staleBody, channelId)).toMatchObject({
      bind_group: true,
      group_conversation_id: replacementGroup,
    })
    await expect(first.statuses.get(channelId)!).toContainText('Replacement E2E Group')

    const saved = page.waitForResponse(
      response =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === settingsPath(subscriptionId)
    )
    await save(first.dialog)
    expect((await saved).status()).toBe(200)
    await expect(first.dialog).toBeHidden()
    const finalBinding = (await fixture(history, subscriptionId, {
      operation: 'snapshot',
      channel_id: channelId,
    })) as Binding
    expect(finalBinding.notification_channel_ids).toEqual([channelId])
    expect(configFor(finalBinding, channelId)).toMatchObject({
      bind_group: true,
      group_conversation_id: replacementGroup,
    })
  } finally {
    await secondPage.close()
    await fixture(history, subscriptionId, {
      operation: 'cleanup',
      channel_ids: channelIds,
    })
    await history.api.delete('/api/subscriptions/' + subscriptionId)
  }
})

test('a stale edit gets a real 409 then retries without restoring the other page unbind', async ({
  page,
  history,
}) => {
  const { subscriptionId, channelIds } = await prepare(history)
  const channelId = channelIds[0]
  const secondPage = await page.context().newPage()
  try {
    const first = await openEditor(page, history, { [channelId]: 'Old E2E Group' })
    const second = await openEditor(secondPage, history, {
      [channelId]: 'Old E2E Group',
    })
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
    await expect(second.statuses.get(channelId)!).toContainText(/尚未绑定|not bound/i)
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
    await fixture(history, subscriptionId, {
      operation: 'cleanup',
      channel_ids: [channelId],
    })
    await history.api.delete(`/api/subscriptions/${subscriptionId}`)
  }
})
test('detail page notification settings saves the loaded binding revision', async ({
  page,
  history,
}) => {
  const { subscriptionId, channelIds } = await prepare(history)
  try {
    await page.goto('/feed/subscriptions/' + subscriptionId, {
      waitUntil: 'domcontentloaded',
    })
    await expect(page.getByText(history.prefix + '-subscription', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: /notification settings|通知设置/i }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    const saveButton = dialog.getByRole('button', { name: /^(save|保存)$/i })
    await expect(saveButton).toBeEnabled()

    const saved = page.waitForResponse(
      response =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === settingsPath(subscriptionId)
    )
    await saveButton.click()
    expect((await saved).status()).toBe(200)
    await expect(dialog).toBeHidden()
  } finally {
    await fixture(history, subscriptionId, {
      operation: 'cleanup',
      channel_ids: channelIds,
    })
    await history.api.delete('/api/subscriptions/' + subscriptionId)
  }
})
test('new subscription draft removes its group target before the first save', async ({
  page,
  history,
}) => {
  const { channelId, channelIds } = await prepareDraft(history)
  const subscriptionName = history.prefix + '-draft-subscription'
  let createdSubscriptionId: number | undefined
  try {
    await page.goto('/feed/subscriptions', { waitUntil: 'domcontentloaded' })
    await page
      .getByRole('button', { name: /create subscription|新建订阅器/i })
      .first()
      .click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()

    await dialog.getByTestId('subscription-display-name').fill(subscriptionName)
    await dialog.getByTestId('subscription-prompt-template').fill('Draft binding E2E prompt')

    const teamSelect = dialog.getByTestId('subscription-team-select')
    await expect(teamSelect).toBeEnabled()
    await teamSelect.click()
    await page.getByRole('option', { name: history.prefix + '-notification-draft' }).click()

    const channelCard = dialog.getByTestId('notification-channel-card-' + channelId)
    await channelCard.getByRole('button').click()
    const channelPanel = dialog.getByTestId('notification-channel-config-' + channelId)
    await expect(channelPanel).toBeVisible()
    await channelPanel.getByRole('switch').nth(1).click()

    const started = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/subscriptions/developer/binding/start'
    )
    await page.getByTestId('group-binding-start-button').click()
    const startBody = (await (await started).json()) as { session_id: string }
    const groupId = 'draft-group-' + history.prefix
    await fixture(history, null, {
      operation: 'confirm_draft',
      channel_id: channelId,
      group_conversation_id: groupId,
      group_name: 'Draft E2E Group',
      session_id: startBody.session_id,
    })
    const progressDialog = page.getByRole('dialog', {
      name: /bind to group chat|绑定到群聊/i,
    })
    await expect(progressDialog).toContainText('Draft E2E Group')
    await progressDialog.getByRole('button', { name: /close|关闭/i }).click()
    await expect(progressDialog).toBeHidden()
    await expect(channelPanel.getByTestId('group-delivery-status-' + channelId)).toContainText(
      'Draft E2E Group'
    )

    const cancelled = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/subscriptions/developer/binding/cancel'
    )
    await channelPanel.getByRole('button', { name: /unbind|解除绑定/i }).click()
    expect((await cancelled).status()).toBe(200)
    await expect(channelPanel.getByTestId('group-delivery-status-' + channelId)).toContainText(
      /尚未绑定|not bound/i
    )

    const created = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/subscriptions'
    )
    const settingsSaved = page.waitForResponse(
      response =>
        response.request().method() === 'PUT' &&
        /\/api\/subscriptions\/\d+\/developer\/notification-settings$/.test(
          new URL(response.url()).pathname
        )
    )
    await dialog.getByRole('button', { name: /^(create|创建)$/i }).click()
    const createdResponse = await created
    expect(createdResponse.status()).toBe(201)
    createdSubscriptionId = ((await createdResponse.json()) as { id: number }).id

    const settingsResponse = await settingsSaved
    expect(settingsResponse.status()).toBe(200)
    const submitted = (await settingsResponse.request().postDataJSON()) as {
      notification_channel_ids: number[]
      channel_binding_configs: BindingConfig[]
    }
    expect(submitted.notification_channel_ids).toEqual([channelId])
    const submittedChannel = submitted.channel_binding_configs.find(
      item => item.channel_id === channelId
    )!
    expect(submittedChannel.bind_group).toBe(false)
    expect(submittedChannel.group_conversation_id ?? null).toBeNull()
    expect(submittedChannel.group_name ?? null).toBeNull()
    const readback = (await settingsResponse.json()) as {
      notification_channel_ids: number[]
      channel_binding_configs: BindingConfig[]
    }
    expect(readback.notification_channel_ids).toEqual([channelId])
    const readbackChannel = readback.channel_binding_configs.find(
      item => item.channel_id === channelId
    )!
    expect(readbackChannel.bind_group).toBe(false)
    expect(readbackChannel.group_conversation_id ?? null).toBeNull()
    expect(readbackChannel.group_name ?? null).toBeNull()
    await expect(dialog).toBeHidden()
  } finally {
    if (createdSubscriptionId) {
      await history.api.delete('/api/subscriptions/' + createdSubscriptionId)
    }
    await fixture(history, null, {
      operation: 'cleanup',
      channel_ids: channelIds,
    })
  }
})
