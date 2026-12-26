import { readFile, stat } from 'node:fs/promises'
import {
  ACTIVE_WORKBENCH_SELECTOR,
  CHECKPOINT_TASK_COMPLETION_TEXT,
  CHECKPOINT_TASK_PROMPT,
  CLOUD_DEVICE_ID,
  CLOUD_DEVICE_LIFECYCLE_LATEST_VERSION,
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_PUBLIC_MODEL_OPTIONS,
  DEFAULT_STEP_TIMEOUT_MS,
  MODEL_REQUEST_TIMEOUT_MS,
  REMOTE_DOCKER_DEVICE_ID as SANDBOX_SIBLING_ID,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  fetchJson,
  join,
  mkdir,
  writeFile,
} from './shared.mjs'
import { ensureExperimentalFeaturesEnabled } from './preferences-automation-flows.mjs'
import { CLOUD_DEVICE_LIFECYCLE_THRESHOLD, MANAGED_CLOUD_SANDBOX_ID } from './cloud-environment.mjs'
import { waitForSnapshot } from './conversation-layout.mjs'
import { sendPrompt } from './conversation-navigation.mjs'
import { captureVerificationScreenshot } from './workspace-flows.mjs'

const BUSY_PROMPT = 'Keep this cloud restart E2E task running until the sandbox is restarted.'
const BUSY_MODEL_SCENARIO = 'cloud_device_restart_busy'
const RESTART_DIALOG = '[data-testid="confirm-restart-device-dialog"]'
const UPGRADE_REMINDER = '[data-testid="cloud-device-upgrade-reminder"]'
const TERMINAL_PANEL = '[data-testid="settings-device-terminal-panel"]'
const CONFIRM_RESTART = '[data-testid="confirm-restart-device-button"]'
const CANCEL_RESTART = '[data-testid="cancel-restart-device-button"]'
const WAITING_ONLINE = /处于离线状态|is restarting and offline/i
const RECOVERED = /重新在线|back online/i

const CLOUD_WORK_LOADING_TEST_IDS = ['cloud-work-devices-loading', 'cloud-work-projects-loading']

export async function observeWithoutCloudWorkLoading(
  control,
  { selector = '[data-testid="cloud-work-page"]', label },
  action
) {
  await control.command('startTestIdPresenceObserver', selector, {
    value: JSON.stringify(CLOUD_WORK_LOADING_TEST_IDS),
  })
  let stopped = false
  try {
    await action()
    stopped = true
    const result = JSON.parse(await control.command('stopTestIdPresenceObserver', 'body'))
    assert.equal(
      result.connected,
      true,
      `Cloud Work loading observer root detached during ${label}`
    )
    assert.deepEqual(
      result.matchedTestIds,
      [],
      `Cloud Work unexpectedly flashed loading status (${result.matchedTestIds.join(', ')}) during ${label}`
    )
  } finally {
    if (!stopped) {
      await control.command('stopTestIdPresenceObserver', 'body').catch(() => undefined)
    }
  }
}

async function verifyDeviceRenameWithoutLoadingFlicker(control, deviceId, originalName) {
  const renamed = `${originalName}-renamed`
  const renameButton = `[data-testid="connection-rename-button-${deviceId}"]`
  const renameInput = `[data-testid="connection-rename-input-${deviceId}"]`
  const renameSave = `[data-testid="connection-rename-save-${deviceId}"]`
  const deviceSelect = `[data-testid="cloud-work-select-${deviceId}"]`
  const waitForExactName = expected =>
    waitForCondition(
      async () => (await control.command('getText', deviceSelect)).trim() === expected,
      DEFAULT_STEP_TIMEOUT_MS,
      `Device name did not update to "${expected}"`
    )
  await observeWithoutCloudWorkLoading(control, { label: 'cloud-device-rename' }, async () => {
    await control.command('clickWhenEnabled', renameButton)
    await control.command('fill', renameInput, { value: renamed })
    await control.command('clickWhenEnabled', renameSave)
    await control.command('waitFor', renameInput, {
      visible: false,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await waitForExactName(renamed)
    await control.command('clickWhenEnabled', renameButton)
    await control.command('fill', renameInput, { value: originalName })
    await control.command('clickWhenEnabled', renameSave)
    await control.command('waitFor', renameInput, {
      visible: false,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await waitForExactName(originalName)
  })
}

async function useTerminal(control, deviceId = CLOUD_DEVICE_ID) {
  await control.command('clickWhenEnabled', '[data-testid="cloud-work-select-' + deviceId + '"]')
  await control.command('click', `[data-testid="connection-terminal-button-${deviceId}"]`)
  await control.command('waitFor', TERMINAL_PANEL, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
}

async function closeTerminal(control) {
  await control.command('click', '[data-testid="settings-device-terminal-close-button"]')
}

async function readWorkbenchState(control) {
  const snapshot = await control.command('getWorkbenchDebugSnapshot', 'body', {
    value: 'state-only',
  })
  return JSON.parse(snapshot).workbench
}

async function simulateNextReminderDay(control) {
  const { apiBaseUrl, user } = JSON.parse(
    await control.command('getLocalStorageItem', 'body', { value: 'wework.cloudConnection' })
  )
  assert.ok(apiBaseUrl && user?.id != null, 'Cloud reminder requires an authenticated device scope')
  const scope = JSON.stringify([apiBaseUrl, user.id])
  const key = `wework:cloud-upgrade-reminder:${JSON.stringify([scope, MANAGED_CLOUD_SANDBOX_ID])}`
  const previous = await control.command('getLocalStorageItem', 'body', { value: key })
  assert.match(previous, /^\d{4}-\d{1,2}-\d{1,2}$/, 'The previous reminder did not persist its day')
  await control.command('setLocalStorageItem', 'body', {
    value: JSON.stringify({ key, value: '2000-1-1' }),
  })
}

async function verifyUpgradeReminder(control, cloud) {
  const device = await cloud.device(CLOUD_DEVICE_ID)
  assert.equal(device.executor_version.replace(/^v/i, ''), CLOUD_DEVICE_LIFECYCLE_THRESHOLD)
  assert.deepEqual(device.cloud_upgrade_reminder, {
    target_version: CLOUD_DEVICE_LIFECYCLE_LATEST_VERSION,
  })
  const sibling = await cloud.device(SANDBOX_SIBLING_ID)
  assert.equal(
    sibling.update_available,
    true,
    'The newer sibling must still have an available update'
  )
  assert.equal(
    sibling.cloud_upgrade_reminder,
    undefined,
    'A version above the threshold must not prompt'
  )
  await control.command('waitFor', UPGRADE_REMINDER, { visible: false })

  await useTerminal(control, SANDBOX_SIBLING_ID)
  await control.command('waitFor', UPGRADE_REMINDER, { visible: false, stableMs: 250 })
  await closeTerminal(control)

  await useTerminal(control)
  await control.command('waitFor', UPGRADE_REMINDER, {
    text: CLOUD_DEVICE_LIFECYCLE_LATEST_VERSION,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.ok(
    (await control.command('getText', UPGRADE_REMINDER)).includes(CLOUD_DEVICE_LIFECYCLE_THRESHOLD)
  )
  await captureVerificationScreenshot(control, 'cloud-device-upgrade-reminder.png')
  await control.command('click', '[data-testid="cancel-restart-device-button"]')
  assert.equal(cloud.sandboxRestartRequestCount(), 1, 'Postponing must not restart the device')
  await closeTerminal(control)

  await control.command('navigate', 'body', { value: '/settings/general' })
  await control.command('navigate', 'body', { value: '/cloud-work' })
  await useTerminal(control)
  await control.command('waitFor', UPGRADE_REMINDER, { visible: false, stableMs: 250 })
  await control.command('clickWhenEnabled', '[data-testid="cloud-work-filter-offline"]')
  await control.command('waitFor', `[data-testid="connection-device-${CLOUD_DEVICE_ID}"]`, {
    visible: false,
  })
  await control.command('waitFor', TERMINAL_PANEL)
  await closeTerminal(control)
  await control.command('waitFor', TERMINAL_PANEL, { visible: false })
  await control.command('clickWhenEnabled', '[data-testid="cloud-work-filter-online"]')
}

async function verifyWorkspaceReminderActions(control, cloud, createProject) {
  const { composerSelector } = await createProject()
  await control.command('waitFor', UPGRADE_REMINDER, { visible: false, stableMs: 250 })

  await simulateNextReminderDay(control)
  control.setScenario('checkpoint_task')
  try {
    await sendPrompt(control, composerSelector, CHECKPOINT_TASK_PROMPT)
    await control.command('waitFor', UPGRADE_REMINDER, {
      text: CLOUD_DEVICE_LIFECYCLE_LATEST_VERSION,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('click', CANCEL_RESTART)
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
      {
        visible: true,
        text: CHECKPOINT_TASK_COMPLETION_TEXT,
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      }
    )
    const task = (await readWorkbenchState(control))?.currentRuntimeTask
    assert.equal(
      task?.deviceId,
      CLOUD_DEVICE_ID,
      'The submitted task must use the old cloud Executor'
    )
  } finally {
    control.setScenario('initial')
  }

  await simulateNextReminderDay(control)
  const marker = 'cloud-upgrade-reminder-evidence.txt'
  const markerContent = 'Cloud device reminder file fixture'
  await writeFile(join(cloud.workspacePath, marker), markerContent + '\n')
  await control.command('click', '[data-testid="toggle-right-workspace-panel-button"]')
  const panel = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  if (panel.testIds.includes('right-workspace-new-tab-button')) {
    await control.command('click', '[data-testid="right-workspace-new-tab-button"]')
  }
  await control.command('clickWhenEnabled', '[data-testid="right-workspace-file-option"]')
  await control.command('waitFor', UPGRADE_REMINDER, {
    text: CLOUD_DEVICE_LIFECYCLE_LATEST_VERSION,
  })
  await control.command('click', CANCEL_RESTART)
  await control.command('fill', '[data-testid="workspace-file-search-input"]', { value: marker })
  await control.command('clickWhenEnabled', `button[data-type="item"][aria-label="${marker}"]`)
  await control.command('waitFor', '[data-testid="workspace-file-editor-content"]', {
    text: markerContent,
  })
  assert.equal(
    cloud.sandboxRestartRequestCount(),
    1,
    'Deferring task and file reminders restarted the sandbox'
  )
  console.log(
    '[cloud-device-lifecycle] Submitting a cloud task and opening cloud files prompted on explicit use'
  )
}

async function verifyAssistantReminder(control, cloud) {
  const assistantUrl = cloud.backendUrl + '/api/v1/personal-assistant'
  const conversation = '[data-testid="stand-in-conversation"]'
  const composer = conversation + ' [data-testid="chat-message-input"]'
  const definition = {
    roleId: '@primary',
    name: 'Cloud upgrade assistant',
    prompt: 'Reply to the message.',
    executionDeviceId: CLOUD_DEVICE_ID,
    settings: {
      model: {
        runtime: 'codex',
        provider: 'openai',
        model_id: CLOUD_PUBLIC_MODEL_NAME,
        source: 'cloud',
        cloud_model: {
          name: CLOUD_PUBLIC_MODEL_NAME,
          type: 'public',
          namespace: 'default',
          resource_user_id: 0,
        },
      },
    },
  }
  const { assistant } = await fetchJson(
    assistantUrl,
    jsonPost(cloud.authToken, { definitions: [definition] })
  )
  assert.equal(
    assistant.definitions.find(item => item.roleId === '@primary').bot.spec.execution_policy
      .environment_id,
    CLOUD_DEVICE_ID,
    'The fixture assistant must run on the cloud device that requires an upgrade'
  )
  await ensureExperimentalFeaturesEnabled(control)
  await control.command('navigate', 'body', { value: '/stand-in' })
  await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('waitFor', UPGRADE_REMINDER, { visible: false })

  await control.command('waitFor', composer, { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  const before = cloud.sandboxRestartRequestCount()
  control.setScenario('checkpoint_task')
  try {
    await control.command('fill', composer, {
      value: CHECKPOINT_TASK_PROMPT,
    })
    await control.command(
      'clickWhenEnabled',
      conversation + ' [data-testid="send-message-button"]',
      {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )
    await control.command('waitFor', UPGRADE_REMINDER, {
      text: CLOUD_DEVICE_LIFECYCLE_LATEST_VERSION,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await captureVerificationScreenshot(control, 'cloud-assistant-default-upgrade.png')
    await control.command('click', CANCEL_RESTART)
    await control.command('waitFor', conversation, {
      text: CHECKPOINT_TASK_COMPLETION_TEXT,
      timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
    })
    assert.equal(
      cloud.sandboxRestartRequestCount(),
      before,
      'Deferring must leave the assistant running'
    )
  } finally {
    control.setScenario('initial')
  }
}

async function verifyBusyReminder(control, cloud) {
  // Native work is checked by the restart endpoint even when the list's legacy slots are idle.
  await useTerminal(control)
  await control.command('waitFor', UPGRADE_REMINDER, {
    text: CLOUD_DEVICE_LIFECYCLE_LATEST_VERSION,
  })
  await control.command('clickWhenEnabled', CONFIRM_RESTART)
  await waitForRestartStatus(
    control,
    `[data-testid="connection-device-restart-status-${CLOUD_DEVICE_ID}"]`,
    /Cloud device has running tasks/i,
    'Confirming the reminder did not surface the Backend busy-sandbox rejection'
  )
  assert.equal(
    cloud.sandboxRestartRequestCount(),
    0,
    'The busy reminder reached the restart provider'
  )
  assert.equal((await cloud.device(CLOUD_DEVICE_ID))?.status, 'online')
  assert.ok((await runtimeSettings(cloud, SANDBOX_SIBLING_ID)).active_tasks > 0)
  await captureVerificationScreenshot(control, 'cloud-device-reminder-busy.png')
  await closeTerminal(control)
  console.log('[cloud-device-lifecycle] Confirming the reminder preserved the active sibling task')
}

async function verifyReminderRestart(control, cloud) {
  const restartStatus = `[data-testid="connection-device-restart-status-${CLOUD_DEVICE_ID}"]`
  const terminalButton = `[data-testid="connection-terminal-button-${CLOUD_DEVICE_ID}"]`
  const target = CLOUD_DEVICE_LIFECYCLE_LATEST_VERSION
  await waitForCondition(
    async () => {
      const [primary, sibling] = await Promise.all([
        runtimeSettings(cloud, CLOUD_DEVICE_ID),
        runtimeSettings(cloud, SANDBOX_SIBLING_ID),
      ])
      return primary.active_tasks === 0 && sibling.active_tasks === 0
    },
    DEFAULT_STEP_TIMEOUT_MS,
    'The sandbox did not become idle before the reminder upgrade'
  )
  await control.command('navigate', 'body', { value: '/cloud-work' })
  await simulateNextReminderDay(control)
  await useTerminal(control)
  await control.command('waitFor', UPGRADE_REMINDER, { text: target })
  await control.command('waitFor', CONFIRM_RESTART, { enabled: true })

  const before = cloud.sandboxRestartRequestCount()
  const restart = cloud.armSandboxRestart()
  try {
    await control.command('click', CONFIRM_RESTART)
    assert.equal(
      (await cloud.waitForSandboxRestartRequest(before)).sandboxId,
      MANAGED_CLOUD_SANDBOX_ID
    )
    restart.allowShutdown()
    await waitForRestartStatus(
      control,
      restartStatus,
      WAITING_ONLINE,
      'The upgrade did not observe the cloud Executor going offline'
    )
    restart.allowStartup()
    await restart.finish()

    const old = await cloud.device(CLOUD_DEVICE_ID)
    assert.equal(old.status, 'online')
    assert.equal(old.executor_version.replace(/^v/i, ''), CLOUD_DEVICE_LIFECYCLE_THRESHOLD)
    await waitForCondition(
      async () => {
        const device = (await readWorkbenchState(control))?.devices.find(
          item => item.device_id === CLOUD_DEVICE_ID
        )
        return (
          device?.status === 'online' &&
          device.executor_version?.replace(/^v/i, '') === CLOUD_DEVICE_LIFECYCLE_THRESHOLD
        )
      },
      DEFAULT_STEP_TIMEOUT_MS,
      'The renderer did not consume the old-version online report'
    )
    assert.match(
      await control.command('getText', restartStatus),
      WAITING_ONLINE,
      'The old Executor version incorrectly completed the upgrade'
    )
    await assert.rejects(control.command('click', terminalButton), /disabled/)
    await captureVerificationScreenshot(control, 'cloud-device-reminder-old-version.png')

    const [statusResult, restartResult] = await Promise.allSettled([
      waitForRestartStatus(
        control,
        restartStatus,
        RECOVERED,
        'The upgrade did not recover on the published version'
      ),
      cloud.restartCloudExecutor({ version: target }),
    ])
    if (statusResult.status === 'rejected') throw statusResult.reason
    if (restartResult.status === 'rejected') throw restartResult.reason
    const upgraded = await cloud.device(CLOUD_DEVICE_ID)
    assert.equal(upgraded.status, 'online')
    assert.equal(upgraded.executor_version.replace(/^v/i, ''), target)
    assert.equal(upgraded.cloud_upgrade_reminder, undefined)
    await control.command('waitFor', terminalButton, { enabled: true })
    await captureVerificationScreenshot(control, 'cloud-device-reminder-target-version.png')
    assert.equal(
      cloud.sandboxRestartRequestCount(),
      before + 1,
      'Upgrade sent multiple restart requests'
    )
    console.log(
      '[cloud-device-lifecycle] Reminder restarted the sandbox and recovered only on the published version'
    )
  } finally {
    await restart.finish()
  }
}

async function waitForCondition(predicate, timeoutMs, message) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const result = await predicate()
    if (result) return result
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error(message)
}

function jsonPost(authToken, body) {
  return {
    method: 'POST',
    headers: {
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  }
}

async function createNonOwner(cloud) {
  const userName = `cloud-restart-non-owner-${process.pid}`
  const password = 'cloud-restart-e2e-password'
  await fetchJson(
    `${cloud.backendUrl}/api/admin/users`,
    jsonPost(cloud.authToken, {
      user_name: userName,
      password,
      role: 'user',
      auth_source: 'password',
    })
  )
  const login = await fetchJson(
    `${cloud.backendUrl}/api/auth/login`,
    jsonPost(null, { user_name: userName, password })
  )
  assert.ok(login.access_token, 'The non-owner must have a valid session')
  return login.access_token
}

function runtimeSettings(cloud, deviceId) {
  return fetchJson(
    `${cloud.backendUrl}/api/devices/${encodeURIComponent(deviceId)}/runtime-settings`,
    { headers: { Authorization: `Bearer ${cloud.authToken}` } }
  )
}

async function startBusySiblingTask(control, cloud) {
  const teams = await fetchJson(`${cloud.backendUrl}/api/teams?page=1&limit=100`, {
    headers: { Authorization: `Bearer ${cloud.authToken}` },
  })
  const teamId = teams.items?.[0]?.id
  assert.ok(teamId, 'The cloud lifecycle checkpoint requires an existing Team')
  const workspacePath = join(cloud.workspacePath, 'cloud-sandbox-restart-task')
  await mkdir(workspacePath, { recursive: true })
  const task = await fetchJson(
    `${cloud.backendUrl}/api/runtime-work/create`,
    jsonPost(cloud.authToken, {
      deviceId: SANDBOX_SIBLING_ID,
      workspacePath,
      teamId,
      runtime: 'codex',
      message: BUSY_PROMPT,
      title: 'Sandbox restart task protection',
      modelId: CLOUD_PUBLIC_MODEL_NAME,
      modelType: 'public',
      modelOptions: CLOUD_PUBLIC_MODEL_OPTIONS,
      modelSelection: {
        modelName: CLOUD_PUBLIC_MODEL_NAME,
        modelType: 'public',
        options: CLOUD_PUBLIC_MODEL_OPTIONS,
      },
    })
  )
  assert.equal(task.accepted, true, `The same-sandbox task was not accepted: ${task.error}`)
  assert.ok(task.taskId, 'The sibling executor did not return the runtime task ID')
  await control.awaitScenarioRequestCount(BUSY_MODEL_SCENARIO, 1, MODEL_REQUEST_TIMEOUT_MS)
  await waitForCondition(
    async () => {
      const [sibling, runtimeTask] = await Promise.all([
        runtimeSettings(cloud, SANDBOX_SIBLING_ID),
        cloud.runtimeTask(task.taskId),
      ])
      return (
        sibling.active_tasks > 0 &&
        (runtimeTask?.running === true || runtimeTask?.status === 'running')
      )
    },
    DEFAULT_STEP_TIMEOUT_MS,
    'The real sibling Executor did not report an active task and an occupied slot'
  )
  return task.taskId
}

async function expectUpgradeRejected(cloud, authToken, body, status, detail) {
  const response = await fetch(
    `${cloud.backendUrl}/api/devices/${encodeURIComponent(CLOUD_DEVICE_ID)}/upgrade`,
    jsonPost(authToken, body)
  )
  const payload = await response.json()
  assert.equal(response.status, status, JSON.stringify(payload))
  assert.match(payload.detail, detail)
}

async function waitForRestartStatus(control, selector, pattern, message) {
  await waitForCondition(
    async () => pattern.test(await control.command('getText', selector).catch(() => '')),
    DEFAULT_STEP_TIMEOUT_MS,
    message
  )
}

async function verifyUnconfiguredRestart(control, cloud, controls) {
  const { deviceCard, restartStatus, terminalButton, moreButton } = controls
  await expectUpgradeRejected(
    cloud,
    cloud.authToken,
    { force_stop_tasks: true },
    501,
    /device restart is not configured in this deployment/i
  )
  await control.command('click', '[data-testid="confirm-restart-device-button"]')
  await waitForRestartStatus(
    control,
    restartStatus,
    /重启请求发送失败|could not send the restart request/i,
    'The unconfigured public Backend did not surface a restart error'
  )
  const restartRetry = `[data-testid="connection-device-restart-retry-${CLOUD_DEVICE_ID}"]`
  for (const selector of [restartRetry, terminalButton, moreButton]) {
    await control.command('waitFor', selector, {
      enabled: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }
  const deviceStatus = await control.command(
    'getText',
    `${deviceCard} [data-testid="connection-device-status"]`
  )
  assert.match(deviceStatus, /在线|online/i, 'The rejected restart did not leave the UI online')
  assert.equal((await cloud.device(CLOUD_DEVICE_ID))?.status, 'online')
  assert.equal(cloud.sandboxRestartRequestCount(), 0, 'The unconfigured request reached a provider')
  await captureVerificationScreenshot(control, 'cloud-device-restart-unavailable.png')
  console.log(
    '[cloud-device-lifecycle] Unconfigured restart rejected; device stayed online and actions remained enabled'
  )
}

async function openRestartDialog(control) {
  await control.command(
    'clickWhenEnabled',
    '[data-testid="cloud-work-select-' + CLOUD_DEVICE_ID + '"]'
  )
  await control.command('click', `[data-testid="connection-more-button-${CLOUD_DEVICE_ID}"]`)
  await control.command('click', `[data-testid="connection-restart-menu-item-${CLOUD_DEVICE_ID}"]`)
}

export async function verifyCloudDeviceRestartFocus(control, cloud) {
  await openRestartDialog(control)
  const menuConfirmation = await control.command('getText', RESTART_DIALOG)
  assert.match(menuConfirmation, /短暂离线|temporarily go offline/i)
  assert.match(menuConfirmation, /终端|terminal/i)
  const focused = await waitForCondition(
    async () => {
      const id = await control.command('getActiveElementTestId', 'body')
      return ['confirm-restart-device-button', 'cancel-restart-device-button'].includes(id) && id
    },
    5_000,
    'Opening the restart dialog did not move focus to either action'
  )
  await control.command('nativePress', `[data-testid="${focused}"]`, { key: 'Escape' })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('confirm-restart-device-dialog'),
    'Escape did not dismiss the restart dialog',
    5_000
  )
  assert.equal(cloud.sandboxRestartRequestCount(), 0, 'Dismissing the dialog restarted the sandbox')
  assert.equal(focused, 'cancel-restart-device-button', 'Opening the dialog must focus Cancel')
  console.log('[cloud-device-lifecycle] Restart initially focused Cancel; Escape dismissed it')
}

async function verifyCodexAuthReplacement(control, cloud, primary, sibling, nonOwnerToken) {
  const base = cloud.backendUrl + '/api/users/me/runtime-configs/codex'
  const saved = JSON.stringify({ OPENAI_API_KEY: 'synthetic-cloud-replacement' })
  const stale = JSON.stringify({ OPENAI_API_KEY: 'synthetic-expired' })
  const target = join(cloud.remoteCodexHome, 'auth.json')
  const other = join(cloud.remoteDockerCodexHome, 'auth.json')
  const previous = await readFile(other, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  await writeFile(target, stale, { mode: 0o600 })
  const save = token => fetchJson(base + '/auth-json', jsonPost(token, { auth_json: saved }))
  const config = await save(cloud.authToken)
  const request = (device, digest = config.auth_json_sha256) => ({
    device_id: device.device_id,
    record_id: device.id,
    auth_json_sha256: digest,
  })
  const url = base + '/force-sync'
  const foreign = await save(nonOwnerToken)
  const rejected = await fetch(
    url,
    jsonPost(nonOwnerToken, request(primary, foreign.auth_json_sha256))
  )
  assert.equal(rejected.status, 404)
  const changed = await fetch(url, jsonPost(cloud.authToken, request(primary, '0'.repeat(64))))
  assert.equal(changed.status, 409)

  const click = id => control.command('clickWhenEnabled', '[data-testid="' + id + '"]')
  await control.command('navigate', 'body', { value: '/settings/personal/models' })
  await click('codex-account-details-toggle')
  await control.command('waitFor', '[data-testid="runtime-force-sync"]:disabled')
  await click('runtime-force-target')
  await click('runtime-force-device-' + primary.device_id)
  await click('runtime-force-sync')
  await control.command('waitFor', '#runtime-force-confirm-description', {
    text: primary.device_id,
  })
  await click('runtime-force-confirm-cancel-button')
  assert.equal(await readFile(target, 'utf8'), stale)
  await click('runtime-force-sync')
  await click('runtime-force-confirm')
  await control.command('waitFor', '[data-testid="runtime-config-notice"]')
  assert.match(
    await control.command('getText', '[data-testid="runtime-config-notice"]'),
    /已更新.*认证|Credentials updated/i
  )
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), JSON.parse(saved))
  assert.equal((await stat(target)).mode & 0o777, 0o600)
  async function assertOtherUnchanged() {
    if (previous === null) await assert.rejects(readFile(other), { code: 'ENOENT' })
    else
      assert.ok(
        (await readFile(other, 'utf8')) === previous,
        'Unselected device credentials changed'
      )
  }
  await assertOtherUnchanged()
  const busy = await fetchJson(url, jsonPost(cloud.authToken, request(sibling)))
  assert.equal(busy.status, 'busy')
  await assertOtherUnchanged()
  assert.ok((await runtimeSettings(cloud, sibling.device_id)).active_tasks > 0)
  await control.command('navigate', 'body', { value: '/cloud-work' })
  await control.command('waitFor', '[data-testid="connection-device-' + primary.device_id + '"]')
}

export async function verifyCloudDeviceLifecycleFlow(control, cloud, createProject) {
  const deviceCard = `[data-testid="connection-device-${CLOUD_DEVICE_ID}"]`
  const versionBadge = `[data-testid="connection-upgrade-badge-${CLOUD_DEVICE_ID}"]`
  const restartStatus = `[data-testid="connection-device-restart-status-${CLOUD_DEVICE_ID}"]`
  const terminalButton = `[data-testid="connection-terminal-button-${CLOUD_DEVICE_ID}"]`
  const moreButton = `[data-testid="connection-more-button-${CLOUD_DEVICE_ID}"]`
  const currentDevice = await cloud.device(CLOUD_DEVICE_ID)
  const sibling = await cloud.device(SANDBOX_SIBLING_ID)
  const testLatestVersion = CLOUD_DEVICE_LIFECYCLE_LATEST_VERSION
  for (const device of [currentDevice, sibling]) {
    assert.equal(device?.status, 'online', 'Both sandbox Executors must start online')
    assert.ok(device.runtime_instance_id, 'The Executor did not register a Runtime identity')
    assert.equal(device.cloud_config?.sandboxId, MANAGED_CLOUD_SANDBOX_ID)
  }
  assert.notEqual(currentDevice.runtime_instance_id, sibling.runtime_instance_id)
  assert.ok(currentDevice.executor_version, 'The lifecycle fixture has no Executor version')

  await control.command('navigate', 'body', { value: '/settings/general' })
  await waitForCondition(
    async () => (await cloud.device(CLOUD_DEVICE_ID))?.latest_version === testLatestVersion,
    DEFAULT_STEP_TIMEOUT_MS,
    'The lifecycle fixture did not expose the overridden latest Executor version'
  )
  await control.command('navigate', 'body', { value: '/cloud-work' })
  await control.command('waitFor', deviceCard, { timeoutMs: WORKBENCH_READY_TIMEOUT_MS })
  await control.command(
    'clickWhenEnabled',
    '[data-testid="cloud-work-select-' + CLOUD_DEVICE_ID + '"]'
  )
  await control.command('waitFor', versionBadge, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await captureVerificationScreenshot(control, 'cloud-device-01-online.png')
  assert.match(await control.command('getText', versionBadge), /有新版本|update available/i)
  await control.command(
    'waitFor',
    '[data-testid="cloud-work-projects-empty"], [data-testid^="cloud-work-project-"]',
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await verifyDeviceRenameWithoutLoadingFlicker(
    control,
    CLOUD_DEVICE_ID,
    currentDevice.name || CLOUD_DEVICE_ID
  )

  await verifyAssistantReminder(control, cloud)
  await simulateNextReminderDay(control)
  await observeWithoutCloudWorkLoading(
    control,
    { selector: 'body', label: 'cloud-work-revisit-available' },
    async () => {
      await control.command('navigate', 'body', { value: '/cloud-work' })
      await control.command('waitFor', deviceCard, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
      await verifyCloudDeviceRestartFocus(control, cloud)
    }
  )
  await openRestartDialog(control)
  if (cloud.usePublicSandboxController) {
    await verifyUnconfiguredRestart(control, cloud, {
      deviceCard,
      restartStatus,
      terminalButton,
      moreButton,
    })
    await cloud.configurePublicSandboxRestart()
  } else {
    await control.command('click', '[data-testid="cancel-restart-device-button"]')
  }

  const nonOwnerToken = await createNonOwner(cloud)
  const restart = cloud.armSandboxRestart()
  control.setScenario(BUSY_MODEL_SCENARIO)
  control.holdScenarioResponse(BUSY_MODEL_SCENARIO)
  try {
    const siblingTaskId = await startBusySiblingTask(control, cloud)
    await verifyCodexAuthReplacement(control, cloud, currentDevice, sibling, nonOwnerToken)
    assert.equal(
      (await runtimeSettings(cloud, CLOUD_DEVICE_ID)).active_tasks,
      0,
      'The restart target must be idle'
    )
    await expectUpgradeRejected(cloud, cloud.authToken, {}, 400, /cloud device has running tasks/i)
    console.log(
      '[cloud-device-lifecycle] Owner request rejected because its sandbox sibling is busy'
    )
    await expectUpgradeRejected(
      cloud,
      nonOwnerToken,
      { force_stop_tasks: true },
      404,
      /access denied/i
    )
    console.log('[cloud-device-lifecycle] Forced request rejected for a non-owner')
    assert.equal(cloud.sandboxRestartRequestCount(), 0, 'A rejected request reached the sandbox')
    await verifyBusyReminder(control, cloud)

    await control.command('click', versionBadge)
    await control.command('waitFor', RESTART_DIALOG, {
      text: testLatestVersion,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    const confirmation = await control.command('getText', RESTART_DIALOG)
    assert.ok(
      confirmation.includes(currentDevice.executor_version.replace(/^v/i, '')),
      'Current Executor version missing'
    )
    assert.ok(confirmation.includes(testLatestVersion), 'Latest Executor version missing')
    assert.match(confirmation, /短暂离线|temporarily go offline/i)
    await captureVerificationScreenshot(control, 'cloud-device-restart-confirmation.png')
    await observeWithoutCloudWorkLoading(
      control,
      { label: 'cloud-device-restart-polling' },
      async () => {
        await control.command('click', '[data-testid="confirm-restart-device-button"]')
        await waitForRestartStatus(
          control,
          restartStatus,
          /短暂离线|briefly go offline/i,
          'The forced request did not show the temporary offline reminder'
        )
        assert.equal(
          (await cloud.waitForSandboxRestartRequest()).sandboxId,
          MANAGED_CLOUD_SANDBOX_ID
        )
        assert.equal(cloud.sandboxRestartRequestCount(), 1)
        console.log('[cloud-device-lifecycle] Version badge confirmed a forced sandbox restart')
        await assert.rejects(control.command('click', terminalButton), /disabled/)
        await assert.rejects(control.command('click', moreButton), /disabled/)
        await captureVerificationScreenshot(control, 'cloud-device-restart-pending.png')

        restart.allowShutdown()
        await waitForRestartStatus(
          control,
          restartStatus,
          /处于离线状态|is restarting and offline/i,
          'Wework did not observe the real Executor going offline'
        )
        for (const deviceId of [CLOUD_DEVICE_ID, SANDBOX_SIBLING_ID]) {
          await cloud.waitForDeviceStatus(
            deviceId,
            'offline',
            deviceId === CLOUD_DEVICE_ID
              ? cloud.remoteExecutorLogPath
              : cloud.remoteDockerExecutorLogPath
          )
        }
        await assert.rejects(control.command('click', terminalButton), /disabled/)
        await assert.rejects(control.command('click', moreButton), /disabled/)
        await captureVerificationScreenshot(control, 'cloud-device-restart-offline.png')

        restart.allowStartup()
        await waitForRestartStatus(
          control,
          restartStatus,
          /重新在线|back online/i,
          'The cloud device card did not report recovery after the Executor reconnected'
        )
        await control.command('waitFor', terminalButton, {
          enabled: true,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        await control.command('waitFor', moreButton, {
          enabled: true,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        await captureVerificationScreenshot(control, 'cloud-device-restart-recovered.png')
      }
    )

    const completed = await restart.finish()
    assert.equal(completed?.sibling.status, 'online')
    assert.equal(completed?.sibling.runtime_instance_id, sibling.runtime_instance_id)
    const recoveredDevice = await cloud.device(CLOUD_DEVICE_ID)
    assert.equal(recoveredDevice?.status, 'online')
    assert.equal(
      recoveredDevice?.update_available,
      true,
      'Restart must preserve the available update'
    )
    assert.equal(recoveredDevice?.executor_version, currentDevice.executor_version)
    assert.equal(recoveredDevice?.runtime_instance_id, currentDevice.runtime_instance_id)
    console.log('[cloud-device-lifecycle] Both sandbox Executors went offline and recovered')
    const resumed = await control.awaitScenarioRequestCount(
      BUSY_MODEL_SCENARIO,
      2,
      MODEL_REQUEST_TIMEOUT_MS
    )
    assert.ok(
      JSON.stringify(resumed.body).includes(BUSY_PROMPT),
      'Expected the original sibling task to resume'
    )
    control.releaseScenarioResponse(BUSY_MODEL_SCENARIO)
    await waitForCondition(
      async () => (await cloud.runtimeTask(siblingTaskId))?.status === 'done',
      DEFAULT_STEP_TIMEOUT_MS,
      'The resumed sibling task did not finish after sandbox restart'
    )
    control.setScenario('initial')
    await simulateNextReminderDay(control)
    await verifyUpgradeReminder(control, cloud)
    await verifyWorkspaceReminderActions(control, cloud, createProject)
    await verifyReminderRestart(control, cloud)
  } finally {
    control.releaseScenarioResponse(BUSY_MODEL_SCENARIO)
    control.setScenario('initial')
    await restart.finish()
    await cloud.setExecutorLatestVersion(currentDevice.executor_version)
  }
}
