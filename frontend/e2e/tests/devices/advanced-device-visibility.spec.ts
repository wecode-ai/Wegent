import { expect, test, type APIRequestContext } from '@playwright/test'

import { buildStorageState, getJwtExpiryMs } from '../../utils/auth-state'
import { createApiClient, type ApiClient } from '../../utils/api-client'
import {
  createAuthenticatedSocketClient,
  type AuthenticatedSocketClient,
} from '../../../../packages/chat-core/src/socket/authenticatedSocketClient'

const API_BASE_URL = process.env.E2E_API_URL || 'http://localhost:8000'
const APP_BASE_URL = process.env.E2E_BASE_URL || 'http://localhost:3000'

type BindShell = 'claudecode' | 'openclaw'
type RegisterAck = {
  success?: boolean
  device_id?: string
  device_route_id?: string
  server_time_ms?: number
  device_record_id?: number
  device_type?: string
  error?: string
}

async function registerDevice(
  apiClient: ApiClient,
  token: string,
  deviceId: string,
  name: string,
  bindShell: BindShell
): Promise<AuthenticatedSocketClient> {
  const client = createAuthenticatedSocketClient({
    socketBaseUrl: () => API_BASE_URL,
    getToken: () => token,
    namespace: '/local-executor',
  })

  try {
    await client.connect(token)
    await expect.poll(() => client.getState().isConnected).toBe(true)

    const acknowledgement = await new Promise<RegisterAck>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Timed out registering ${deviceId}`)),
        10_000
      )
      client.socket.emit(
        'device:register',
        {
          device_id: deviceId,
          name,
          device_type: 'local',
          bind_shell: bindShell,
          executor_version: 'e2e',
        },
        (response: RegisterAck) => {
          clearTimeout(timeout)
          resolve(response)
        }
      )
    })

    const registered = await apiClient.get<{
      items: Array<{ id: number; device_id: string; name: string; device_type: string }>
    }>('/api/devices')
    expect(registered.status).toBe(200)
    const records = registered.data?.items.filter(device => device.device_id === deviceId) || []
    expect(records).toHaveLength(1)
    expect(records[0].name).toBe(name)
    expect(records[0].device_type).toBe('local')
    expect(acknowledgement).toEqual({
      success: true,
      server_time_ms: expect.any(Number),
      device_id: deviceId,
      device_route_id: deviceId,
      device_record_id: records[0].id,
      device_type: 'local',
    })
    return client
  } catch (error) {
    client.dispose()
    throw error
  }
}

async function waitForDevices(
  apiClient: ApiClient,
  expectedDevices: Array<{ deviceId: string; bindShell: BindShell }>
): Promise<void> {
  await expect
    .poll(async () => {
      const response = await apiClient.get<{
        items?: Array<{ device_id: string; status: string; bind_shell?: string }>
      }>('/api/devices')
      expect(response.status).toBe(200)
      const devices = response.data?.items || []
      return expectedDevices.every(expected =>
        devices.some(
          device =>
            device.device_id === expected.deviceId &&
            device.bind_shell === expected.bindShell &&
            device.status === 'online'
        )
      )
    })
    .toBe(true)
}

async function deleteDevice(request: APIRequestContext, token: string, deviceId: string) {
  // Disposing a socket does not synchronously complete backend disconnection.
  await expect
    .poll(async () => {
      const response = await request.get(`${API_BASE_URL}/api/devices`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(response.status()).toBe(200)
      const { items } = (await response.json()) as {
        items: Array<{ device_id: string; status: string }>
      }
      return items.find(device => device.device_id === deviceId)?.status ?? 'offline'
    })
    .toBe('offline')
  const response = await request.delete(
    `${API_BASE_URL}/api/devices/${encodeURIComponent(deviceId)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  )
  expect([200, 404]).toContain(response.status())
}

test('gates OpenClaw behind advanced mode and keeps ordinary chat on Executor', async ({
  browser,
  page: authenticatedAdminPage,
  request,
}) => {
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const userName = `e2e-device-visibility-${runId}`
  const userPassword = 'E2E-device-visibility-123!'
  const executorId = `e2e-executor-${runId}`
  const openClawId = `e2e-openclaw-${runId}`
  const executorName = `E2E Executor ${runId}`
  const openClawName = `E2E OpenClaw ${runId}`
  const deviceClients: AuthenticatedSocketClient[] = []
  let browserContext: Awaited<ReturnType<typeof browser.newContext>> | null = null
  let userId: number | null = null
  let token: string | null = null
  let apiClient: ApiClient | null = null

  const adminStorageState = await authenticatedAdminPage.context().storageState()
  const adminToken =
    adminStorageState.origins
      .flatMap(origin => origin.localStorage)
      .find(item => item.name === 'auth_token')?.value ||
    adminStorageState.cookies.find(cookie => cookie.name === 'auth_token')?.value
  expect(adminToken).toBeTruthy()
  if (!adminToken) throw new Error('Authenticated E2E admin storage did not include a token')
  const adminClient = createApiClient(request, API_BASE_URL, adminToken)

  try {
    const createdUser = await adminClient.adminCreateUser({
      user_name: userName,
      password: userPassword,
      role: 'user',
      auth_source: 'password',
    })
    expect(createdUser.status).toBe(201)
    userId = (createdUser.data as { id?: number } | null)?.id ?? null
    expect(userId).toEqual(expect.any(Number))

    apiClient = createApiClient(request)
    const login = await apiClient.login(userName, userPassword)
    expect(login.status).toBe(200)
    token = login.data?.access_token || null
    expect(token).toBeTruthy()
    if (!token) throw new Error('Isolated E2E login did not return an access token')

    deviceClients.push(
      await registerDevice(apiClient, token, executorId, executorName, 'claudecode')
    )
    deviceClients.push(await registerDevice(apiClient, token, openClawId, openClawName, 'openclaw'))
    await waitForDevices(apiClient, [
      { deviceId: executorId, bindShell: 'claudecode' },
      { deviceId: openClawId, bindShell: 'openclaw' },
    ])

    const updateDefault = await apiClient.put('/api/users/me', {
      preferences: { default_execution_target: openClawId },
    })
    expect(updateDefault.status).toBe(200)

    const tokenExpiryMs = getJwtExpiryMs(token)
    expect(tokenExpiryMs).not.toBeNull()
    if (!tokenExpiryMs) throw new Error('Regular E2E token does not include an expiry')
    const storageState = buildStorageState(APP_BASE_URL, token, tokenExpiryMs)
    storageState.origins[0]?.localStorage.push({
      name: 'user_onboarding_completed',
      value: 'true',
    })
    browserContext = await browser.newContext({ storageState })
    const page = await browserContext.newPage()

    await test.step('hide OpenClaw by default and persist the advanced-mode opt in', async () => {
      await page.goto(`${APP_BASE_URL}/devices`)
      await expect(page.getByText(executorName, { exact: true })).toBeVisible()
      await expect(page.getByText(openClawName, { exact: true })).toHaveCount(0)

      const advancedModeToggle = page.getByTestId('show-advanced-devices-toggle')
      await expect(advancedModeToggle).toHaveAttribute('data-state', 'unchecked')
      await advancedModeToggle.click()
      await expect(advancedModeToggle).toHaveAttribute('data-state', 'checked')
      await expect(page.getByText(openClawName, { exact: true })).toBeVisible()

      await page.reload()
      await expect(page.getByTestId('show-advanced-devices-toggle')).toHaveAttribute(
        'data-state',
        'checked'
      )
      await expect(page.getByText(openClawName, { exact: true })).toBeVisible()
    })

    await test.step('ignore an OpenClaw account default for an ordinary device chat', async () => {
      await page.goto(`${APP_BASE_URL}/devices/chat`)
      const targetSelect = page.getByTestId('device-chat-target-select')
      await expect(targetSelect).toHaveValue(executorId)
      await expect(targetSelect.locator(`option[value="${openClawId}"]`)).toHaveCount(1)
    })

    await test.step('preserve an explicit OpenClaw conversation when advanced mode is off', async () => {
      await page.evaluate(() => localStorage.setItem('wegent_show_advanced_devices', 'false'))
      await page.goto(`${APP_BASE_URL}/devices/chat?deviceId=${encodeURIComponent(openClawId)}`)
      const targetSelect = page.getByTestId('device-chat-target-select')
      await expect(targetSelect).toHaveValue(openClawId)
      await expect(targetSelect.locator(`option[value="${openClawId}"]`)).toHaveCount(1)

      await page.goto(`${APP_BASE_URL}/devices/chat`)
      await expect(targetSelect).toHaveValue(executorId)
      await expect(targetSelect.locator(`option[value="${openClawId}"]`)).toHaveCount(0)
    })
  } finally {
    await browserContext?.close()
    deviceClients.forEach(client => client.dispose())
    if (token) {
      await Promise.all([
        deleteDevice(request, token, executorId),
        deleteDevice(request, token, openClawId),
      ])
    }
    if (userId) {
      const deletedUser = await adminClient.adminDeleteUser(userId)
      expect(deletedUser.status).toBe(204)
    }
  }
})

test('opens the task list on a narrow device task link with the conversation tools visible', async ({
  page,
  request,
}) => {
  const storageState = await page.context().storageState()
  const token =
    storageState.origins
      .flatMap(origin => origin.localStorage)
      .find(item => item.name === 'auth_token')?.value ||
    storageState.cookies.find(cookie => cookie.name === 'auth_token')?.value
  if (!token) throw new Error('Authenticated E2E storage did not include a token')
  const api = createApiClient(request, API_BASE_URL, token)
  const deviceId = `e2e-mobile-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const deviceName = 'E2E Executor with a long device name for the mobile conversation toolbar'
  const title = `Mobile device ${deviceId.slice(-6)}`
  const prompt = `Persisted message for ${title}`
  const device = await registerDevice(api, token, deviceId, deviceName, 'claudecode')
  const taskIds: number[] = []

  try {
    const teams = await api.get<{ items: Array<{ id: number; bots: unknown[] }> }>(
      '/api/teams?page=1&limit=100&scope=all'
    )
    expect(teams.status).toBe(200)
    const team = teams.data?.items.find(item => item.bots.length > 0)
    expect(team).toBeTruthy()

    // Seed real history and bind it to the registered device through the task fork API.
    const created = await api.post<{ id: number }>('/api/tasks/create', {
      team_id: team!.id,
      task_type: 'task',
      title: `${title} source`,
      prompt,
    })
    expect(created.status, JSON.stringify(created.data)).toBe(201)
    const sourceId = created.data!.id
    taskIds.push(sourceId)
    const completed = await api.put(`/api/tasks/${sourceId}`, { status: 'COMPLETED' })
    expect(completed.status, JSON.stringify(completed.data)).toBe(200)
    const forked = await api.post<{ task_id: number }>(`/api/tasks/${sourceId}/fork`, {
      target: { type: 'device', device_id: deviceId },
    })
    expect(forked.status, JSON.stringify(forked.data)).toBe(200)
    const taskId = forked.data!.task_id
    taskIds.push(taskId)
    const renamed = await api.put(`/api/tasks/${taskId}`, { title })
    expect(renamed.status, JSON.stringify(renamed.data)).toBe(200)

    await page.addInitScript(() => localStorage.setItem('user_onboarding_completed', 'true'))
    await page.setViewportSize({ width: 320, height: 720 })
    const taskUrl = `${APP_BASE_URL}/devices/chat?taskId=${taskId}`
    await page.goto(taskUrl)

    const header = page.getByRole('banner')
    const target = header.getByTestId('device-chat-target-select')
    const messages = page.getByTestId('messages-container')
    await expect(page).toHaveURL(taskUrl)
    await expect(messages).toContainText(prompt)
    await expect(target).toHaveValue(deviceId)
    await expect(target).toBeDisabled()
    await expect(target.locator('option:checked')).toContainText(deviceName)

    const more = header.getByRole('button', { name: /^(More Actions|更多操作)$/ })
    await more.click()
    const exportPdf = page.getByRole('menuitem', { name: /^(Export PDF|导出 PDF)$/ })
    await expect(exportPdf).toBeVisible()
    await expect(page.getByRole('menuitem', { name: /^(Share Link|链接分享)$/ })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(exportPdf).toBeHidden()

    const toggle = header.getByRole('button', { name: /^(Open sidebar|打开侧边栏)$/ })
    await expect(toggle).toBeInViewport({ ratio: 1 })
    await toggle.click()
    const drawer = page.getByRole('dialog')
    await expect(drawer.getByText(title, { exact: true })).toBeVisible()
    await expect(page).toHaveURL(taskUrl)
    const close = drawer.getByRole('button', { name: /^(Close sidebar|关闭侧边栏)$/ })
    await expect(close).toBeInViewport({ ratio: 1 })
    await close.click()
    await expect(drawer).toHaveCount(0)

    await expect(page).toHaveURL(taskUrl)
    await expect(messages).toContainText(prompt)
    await expect(target).toHaveValue(deviceId)
    await expect(target).toBeDisabled()
    await header.getByRole('button', { name: title, exact: true }).click()
    await expect(page.getByRole('menuitem', { name: title, exact: true })).toBeVisible()
  } finally {
    device.dispose()
    await Promise.all([
      deleteDevice(request, token, deviceId),
      ...taskIds.map(async taskId => {
        const deleted = await api.deleteTask(String(taskId))
        expect(deleted.status).toBe(200)
      }),
    ])
  }
})
