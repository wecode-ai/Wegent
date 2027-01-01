import { createStandInProposalRegression } from '../modules/stand-in-proposal-regression.mjs'
import { createDesktopScenario as createListConfirmation } from './stand-in-list-confirmation.scenario.mjs'
import { verifyCloudMemoryLifecycle } from '../modules/stand-in-cloud-memory.mjs'
import { respondToProfileMemoryTurn } from '../modules/stand-in-memory-context.mjs'
import { verifyCloudRoleArchive } from '../modules/stand-in-cloud-archive.mjs'
import { createNativeChatStory } from './stand-in-native-chat.scenario.mjs'
import { createRecallStory } from './stand-in-context.scenario.mjs'
import { readProfile, readConversationIssueState } from '../modules/stand-in-cloud-storage.mjs'
import { verifyProposalDeviceSwitchRecovery } from '../modules/stand-in-proposal-device-recovery.mjs'
import { verifyCloudTeamConversation } from '../modules/cloud-team-conversation.mjs'
import { createCloudDingTalkStory } from '../modules/stand-in-cloud-dingtalk-story.mjs'
import { createCloudEmailLifecycle } from '../modules/stand-in-cloud-email.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  configureAssistantModel,
  openStandInManualCreate,
  openStandInDetails,
  openStandInExamples,
  openStandInSettings,
} from '../modules/stand-in-profile-navigation.mjs'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  assertStandInAccountDevice,
  bindStandInDevice,
  bindStoppedStandIn,
  finishStandInOnboarding,
  readStandInBinding,
  stopBoundStandIn,
  verifyStandInDeviceTurn,
} from '../modules/stand-in-instance-flows.mjs'
import {
  findRuntimeWorkTask,
  readPersistedRuntimeWorkTask,
} from '../modules/runtime-task-evidence.mjs'
import { until } from '../modules/plugin-regression-fixture.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import {
  createStandInCloudPeerClient,
  PEER_CLOUD_PROMPT,
  PEER_CLOUD_COMPLETE,
  PEER_FALLBACK_PROMPT,
  PEER_FALLBACK_COMPLETE,
  OFFLINE_SWITCH_PROMPT,
  OFFLINE_SWITCH_COMPLETE,
} from '../modules/stand-in-cloud-peer-client.mjs'
import { CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID, fetchJson } from '../modules/shared.mjs'
import {
  createCloudColdStartModelHandler,
  createCloudDeviceRpcClient,
  verifyCloudDeviceKeySyncAndColdStart,
} from '../modules/stand-in-cloud-cold-start.mjs'
import {
  assistantMessage,
  createSse,
  mcpToolRequestEvents,
  modelMessageText,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import {
  prepareCloudConnectionExecutor,
  verifyCloudDingTalkConnection,
} from '../modules/stand-in-cloud-dingtalk.mjs'
import { verifyRetirementFailureRecovery } from '../modules/stand-in-retirement-recovery.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'

const USER = 1
const CLOUD_NAME = 'Cloud stand-in bound device'
const CHAT_MOVE_NAME = 'Chat device switch assistant'
const CHAT_MOVE_PROMPT = 'CHAT_MOVE_ROLE_TO_CLOUD_DEVICE'
const CHAT_MOVE_FOLLOWUP = 'CHAT_MOVE_ROLE_CLOUD_FOLLOWUP'
const CHAT_MOVE_FOLLOWUP_COMPLETE = 'CHAT_MOVE_ROLE_CLOUD_FOLLOWUP_COMPLETE'
const CHAT_RECOVER_NAME = 'Chat compensation retry assistant'
const CHAT_RECOVER_PROMPT = 'CHAT_RECOVER_COMPENSATED_ROLE_TO_CLOUD_DEVICE'
const CHAT_PARTIAL_DISMISS_PROMPT = 'CHAT_PARTIAL_COMMIT_EXPLICIT_DISMISS'
const PROMPT = 'CLOUD_STAND_IN_DEVICE_EXECUTION'
const COMPLETE = 'CLOUD_STAND_IN_DEVICE_EXECUTION_COMPLETE'
const REOPEN_PROMPT = 'CLOUD_STAND_IN_VERIFY_REOPENED_RELAY'
const REOPEN_COMPLETE = 'CLOUD_STAND_IN_REOPENED_RELAY_CONFIRMED'
const PREVIOUS_ADDRESS = 'https://previous-stand-in.example.invalid/api'
const CLOUD_HOLD = 'CLOUD_STAND_IN_STOP_RUNNING_CONVERSATION'
const LOCAL_HOLD = 'LOCAL_STAND_IN_STOP_RUNNING_CONVERSATION'
const ROLE_HOLD = 'SCOPED_STAND_IN_STOP_RUNNING_CONVERSATION'
const ROLE_SIBLING = 'SCOPED_STAND_IN_OTHER_ASSISTANT_WORK'
const ROLE_SIBLING_DONE = 'SCOPED_STAND_IN_OTHER_ASSISTANT_DONE'
const ROLE_QUEUED = 'SCOPED_STAND_IN_STOP_QUEUED_CONVERSATION'
const HELD_PROMPTS = [CLOUD_HOLD, LOCAL_HOLD, ROLE_HOLD]
const LOCAL_NAME = 'Signed-out local stand-in'
const LOCAL_PROMPT = 'LOCAL_STAND_IN_DEVICE_HISTORY'
const LOCAL_COMPLETE = 'LOCAL_STAND_IN_HISTORY_PRESERVED'
const LOCAL_REOPEN_PROMPT = 'LOCAL_STAND_IN_VERIFY_REOPENED_RELAY'
const LOCAL_REOPEN_COMPLETE = 'LOCAL_STAND_IN_REOPENED_RELAY_CONFIRMED'
const testId = id => `[data-testid=${JSON.stringify(id)}]`

const assistantComposer = `${testId('stand-in-conversation')} ${testId('chat-message-input')}`

// The existing cloud checkpoint owns binding, actual cancellation and offline recovery.
export function createDesktopScenario({
  resultDir,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
  modelResponseTimeoutMs,
  captureScreenshot,
  workspacePath,
}) {
  let cloud
  const appEnvironment = {}
  let faultProxy
  let electronUserDataDir
  const remoteClient = createCloudDeviceRpcClient({
    getCloud: () => cloud,
    deviceId: CLOUD_DEVICE_ID,
    timeoutMs: uiTimeoutMs,
  })
  const remoteRpc = (method, params) => remoteClient.call(method, params)
  const support = createCloudDingTalkStory(
    { resultDir, uiTimeoutMs, workbenchReadyTimeoutMs, modelResponseTimeoutMs, captureScreenshot },
    remoteRpc,
    USER
  )
  const cloudEmail = createCloudEmailLifecycle({
    resultDir,
    uiTimeoutMs,
    workbenchReadyTimeoutMs,
    modelResponseTimeoutMs,
    userId: USER,
  })
  let modelRequests = 0
  let roleQueueReachedModel = false
  let activeModelStory
  const coldStartModel = createCloudColdStartModelHandler()
  const heldTurns = new Map()
  let chatMoveRoleId = ''
  let chatRecoverRoleId = ''
  let chatMoveDevices = null
  const peerClient = createStandInCloudPeerClient({
    resultDir,
    workspacePath,
    uiTimeoutMs,
    workbenchReadyTimeoutMs,
    modelResponseTimeoutMs,
    userId: USER,
  })
  const rpc = (control, method, params) => requestExecutor(control, method, params, uiTimeoutMs)
  let captureDeviceStop = true
  const stop = async control => {
    const capture = captureDeviceStop ? name => captureScreenshot(control, name) : undefined
    await stopBoundStandIn(control, uiTimeoutMs, capture)
    captureDeviceStop = false
  }
  let captureDeviceResume = true
  const bind = async (control, user, device) => {
    const capture = captureDeviceResume ? name => captureScreenshot(control, name) : undefined
    await bindStoppedStandIn(control, user, device, uiTimeoutMs, cloud, capture)
    captureDeviceResume = false
  }
  const readCloudAssistant = (token = cloud.authToken) =>
    fetchJson(`${cloud.backendUrl}/api/v1/personal-assistant`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
  const readPrimaryDevice = async (token = cloud.authToken) =>
    (await readCloudAssistant(token)).assistant?.definitions?.find(
      entry => entry.roleId === '@primary'
    )?.bot?.spec?.execution_policy?.environment_id
  const setPrimaryDevice = async (deviceId, token = cloud.authToken) => {
    const current = (await readCloudAssistant(token)).assistant
    const definitions = current.definitions.map(entry => ({
      roleId: entry.roleId,
      name: entry.bot.metadata.displayName ?? '',
      prompt: entry.ghost.spec.systemPrompt,
      executionDeviceId:
        entry.roleId === '@primary' ? deviceId : entry.bot.spec?.execution_policy?.environment_id,
    }))
    return fetchJson(`${cloud.backendUrl}/api/v1/personal-assistant`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: current.revision, desired: { definitions } }),
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
  }
  async function restorePrimaryComposerDevice(control, deviceId) {
    const taskId = `stand-in-chat-${USER}-primary`
    const readLogs = async () =>
      JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body', { value: 'state-only' })
      ).logs
    const previousLogId = (await readLogs()).at(-1)?.id ?? 0
    await bind(control, USER, deviceId)
    await until(
      async () =>
        (await readLogs())
          .filter(
            ({ id, args }) => id > previousLogId && args[0] === '[Wework] Composer catalog bound'
          )
          .map(({ args }) => JSON.parse(args[1]))
          .findLast(binding => binding.taskId === taskId)?.deviceId,
      boundDevice => boundDevice === deviceId,
      `The primary assistant composer did not attach to restored device ${deviceId}`,
      uiTimeoutMs
    )
  }
  async function createRole(control, name, deviceId) {
    await openStandInManualCreate(control)
    await saveNewRole(control, name, deviceId)
  }
  async function createChatRole(control, name, deviceId) {
    await createRole(control, name, deviceId)
    const deviceRpc = deviceId === CLOUD_DEVICE_ID ? remoteRpc : rpc.bind(null, control)
    const profile = await deviceRpc('runtime.stand_in.personal.get', { userId: USER })
    const role = profile.roles.find(row => row.name === name)
    assert.equal(role?.executionDeviceId, deviceId)
    await control.command('clickWhenEnabled', testId(`stand-in-overview-role-${role.id}`), {
      timeoutMs: uiTimeoutMs,
    })
    // Model selection changes the profile version. Finish it before taking a proposal baseline.
    await configureAssistantModel(control, {
      chat: testId('stand-in-conversation'),
      role: true,
      deviceRpc,
      timeoutMs: uiTimeoutMs,
    })
  }
  async function saveNewRole(control, name, deviceId) {
    assert.equal(
      await control.command('getElementCount', testId('stand-in-device')),
      '0',
      'Role creation must not expose a primary binding switch'
    )
    await control.command('waitFor', testId('stand-in-role-device'))
    if (deviceId)
      await control.command('select', testId('stand-in-role-device'), { value: deviceId })
    await control.command('fill', testId('stand-in-role-name'), { value: name })
    await control.command('clickWhenEnabled', testId('stand-in-save'))
    await control.command('waitFor', testId('stand-in-profile-panel'), { visible: false })
  }
  async function chat(control, role, message) {
    await control.command('clickWhenEnabled', testId(`stand-in-overview-role-${role}`))
    await control.command('waitFor', testId('stand-in-conversation'))
    const selector = testId('stand-in-conversation')
    await sendChat(control, selector, message)
    return selector
  }
  async function sendChat(control, selector, message) {
    const composer = `${selector} [data-testid="chat-message-input"]`
    await control.command('waitFor', composer, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('fill', composer, { value: message })
    // Model selection can still disable submission while the composer is mounted.
    await control.command('clickWhenEnabled', `${selector} [data-testid="send-message-button"]`, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
  }
  async function verifyReopenedHistory(
    control,
    chatSelector,
    firstReply,
    followupReply,
    otherReply
  ) {
    const text = await control.command('getText', chatSelector)
    const firstIndex = text.indexOf(firstReply)
    assert.ok(firstIndex >= 0, 'The reopened role lost its original reply')
    assert.ok(
      text.indexOf(followupReply) > firstIndex,
      'The follow-up must follow its original reply'
    )
    assert.equal(text.includes(otherReply), false, 'The role rendered the other device’s reply')
  }

  async function verifyStoppedTurn(
    control,
    request,
    { taskId, threadId, roleId, holdPrompt, completedReply }
  ) {
    await until(
      () => heldTurns.has(holdPrompt),
      Boolean,
      `Codex must start the held turn: ${holdPrompt}`,
      modelResponseTimeoutMs
    )
    await stop(control)
    await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
    await openStandInSettings(control)
    const panel = testId('stand-in-profile-panel')
    const deviceSelect = `${panel} ${testId('personal-assistant-execution-device')}`
    const executionSettings = `${panel} ${testId('stand-in-primary-execution-toggle')}`
    await control.command('waitFor', `${deviceSelect}, ${executionSettings}`, {
      timeoutMs: uiTimeoutMs,
    })
    if (Number(await control.command('getElementCount', executionSettings))) {
      await control.command('clickWhenEnabled', executionSettings)
      await control.command('waitFor', executionSettings, {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
    }
    assert.equal(
      await control.command('getElementCount', `${deviceSelect}:enabled`),
      '0',
      'The stopped primary assistant must use device management to change devices'
    )
    await control.command('clickWhenEnabled', testId('stand-in-primary-profile-close'))
    // Reopen the role whose completed history is under test.
    const roleButton = testId(`stand-in-overview-role-${roleId}`)
    await control.command('clickWhenEnabled', roleButton, { timeoutMs: uiTimeoutMs })
    await control.command('waitFor', `${roleButton}[aria-current="page"]`, {
      timeoutMs: uiTimeoutMs,
    })
    const stoppedConversation = testId('stand-in-conversation')
    await control.command('waitFor', stoppedConversation, {
      text: completedReply,
      timeoutMs: uiTimeoutMs,
    })
    assert.equal(
      await control.command(
        'getElementCount',
        `${stoppedConversation} ${testId('chat-message-input')}`
      ),
      '0',
      'The stopped conversation must remain readable with its composer unavailable'
    )
    await captureScreenshot(control, 'device-flow-06-read-only-conversation.png')
    assert.equal(
      await control.command('getElementCount', testId('stand-in-instance-recovery-device')),
      '0',
      'Device selection must stay out of assistant conversations'
    )
    await control.command('waitFor', testId('stand-in-open-device-management'), {
      timeoutMs: uiTimeoutMs,
    })
    await until(
      () => heldTurns.get(holdPrompt)?.closed,
      Boolean,
      `Stopping must cancel the real model stream: ${holdPrompt}`,
      uiTimeoutMs
    )
    return until(
      () => request('runtime.tasks.get', { taskId }),
      result => {
        assert.equal(result.success, true, result.error)
        assert.equal(result.task.taskId, taskId)
        assert.equal(result.task.threadId, threadId)
        return result.task.status === 'cancelled' && result.task.running === false
      },
      `The real task must project its native cancelled outcome: ${holdPrompt}`,
      uiTimeoutMs
    )
  }

  async function verifyRoleScopedStop(control, request, roleId, taskId) {
    const { maxConcurrentStandInTasks } = await request('runtime.settings.get', {})
    await request('runtime.settings.update', { maxConcurrentStandInTasks: 1 })
    await chat(control, roleId, ROLE_HOLD)
    await until(
      () => heldTurns.has(ROLE_HOLD),
      Boolean,
      'The selected assistant must have a running conversation',
      modelResponseTimeoutMs
    )
    // A second conversation for the same assistant waits for the occupied slot.
    const queued = await request('runtime.stand_in.conversation', {
      userId: USER,
      roleId,
      message: ROLE_QUEUED,
      options: { conversationScope: 'collaboration' },
    })
    assert.equal(queued.taskId, taskId + '-collaboration')
    await until(
      () => request('runtime.tasks.get', { taskId: queued.taskId }),
      result => result.task?.status === 'queued',
      'The second conversation must wait for the occupied assistant slot',
      uiTimeoutMs
    )
    const placed = (await readCloudAssistant()).assistant.definitions.find(
      definition => definition.roleId === roleId
    )
    assert.equal(
      placed.executionDeviceHistory?.length,
      1,
      'Account should record the executor that accepted work for this assistant'
    )
    await openStandInSettings(control)
    await control.command('waitFor', testId('stand-in-role-stop'), { timeoutMs: uiTimeoutMs })
    await captureScreenshot(control, 'assistant-flow-01-settings.png')
    await control.command('clickWhenEnabled', testId('stand-in-role-stop'), {
      timeoutMs: uiTimeoutMs,
    })
    await captureScreenshot(control, 'assistant-flow-02-stop-confirmation.png')
    await control.command('clickWhenEnabled', testId('stand-in-role-stop-confirm'))
    await control.command('waitFor', testId('stand-in-role-start'), { timeoutMs: uiTimeoutMs })
    await captureScreenshot(control, 'assistant-flow-03-stopped-settings.png')
    await until(
      () => heldTurns.get(ROLE_HOLD)?.closed,
      Boolean,
      'Stopping the selected assistant must cancel its model stream',
      uiTimeoutMs
    )
    await until(
      () => request('runtime.tasks.get', { taskId }),
      result => result.task?.status === 'cancelled' && result.task.running === false,
      'Only the selected assistant task must reach cancelled',
      uiTimeoutMs
    )
    await until(
      () => request('runtime.tasks.get', { taskId: queued.taskId }),
      result => result.task?.status === 'cancelled' && result.task.running === false,
      'Stopping the selected assistant must cancel its queued conversation',
      uiTimeoutMs
    )
    await request('runtime.settings.update', { maxConcurrentStandInTasks })
    const stopped = (await readCloudAssistant()).assistant.definitions
    assert.equal(stopped.find(row => row.roleId === roleId).stopped, true)
    assert.equal(stopped.find(row => row.roleId === '@primary').stopped, undefined)
    await assert.rejects(
      request('runtime.stand_in.conversation', {
        userId: USER,
        roleId,
        message: ROLE_QUEUED,
      }),
      { rpcCode: 'stand_in_role_stopped' },
      'A stopped assistant must reject new work'
    )
    assert.equal(
      (await request('runtime.stand_in.personal.get', { userId: USER })).lifecycle,
      undefined,
      'Stopping one assistant must leave the device active'
    )
    await control.command('clickWhenEnabled', testId('stand-in-close'))
    await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
    await sendChat(control, testId('stand-in-conversation'), ROLE_SIBLING)
    await control.command('waitFor', testId('stand-in-conversation'), {
      text: ROLE_SIBLING_DONE,
      timeoutMs: modelResponseTimeoutMs,
    })
    await captureScreenshot(control, 'assistant-flow-04-sibling-stays-active.png')
    await control.command('clickWhenEnabled', testId(`stand-in-overview-role-${roleId}`))
    await openStandInSettings(control)
    await control.command('clickWhenEnabled', testId('stand-in-role-start'), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', testId('stand-in-role-stop'), { timeoutMs: uiTimeoutMs })
    await captureScreenshot(control, 'assistant-flow-05-restarted-settings.png')
    assert.equal(
      (await readCloudAssistant()).assistant.definitions.find(row => row.roleId === roleId).stopped,
      undefined
    )
    await control.command('clickWhenEnabled', testId('stand-in-close'))
    await control.command('waitFor', testId('stand-in-profile-panel'), { visible: false })
    const resumedQueue = await request('runtime.tasks.get', { taskId: queued.taskId })
    assert.equal(resumedQueue.task?.status, 'cancelled')
    assert.equal(
      roleQueueReachedModel,
      false,
      'Queued work must not restart after the assistant resumes'
    )
  }

  async function observeDevice(control, device, status, client = 'primary') {
    await control.command('navigate', 'body', { value: '/cloud-work' })
    if (status === '离线') {
      await control.command('clickWhenEnabled', testId('cloud-work-filter-offline'))
    }
    const selector = `${testId(`connection-device-${device}`)} [data-testid="connection-device-status"]`
    try {
      await control.command('waitFor', selector, {
        text: status,
        timeoutMs: workbenchReadyTimeoutMs,
      })
    } catch (error) {
      const [rendered, backend] = await Promise.allSettled([
        control.command('getText', selector, { timeoutMs: uiTimeoutMs }),
        fetchJson(`${cloud.backendUrl}/api/devices`, {
          headers: { Authorization: `Bearer ${cloud.authToken}` },
          signal: AbortSignal.timeout(uiTimeoutMs),
        }).then(({ items }) => items.find(item => item.device_id === device)?.status ?? 'missing'),
      ])
      console.warn('[stand-in-cloud-device] Device status did not converge', {
        client,
        device,
        expected: status,
        rendered: rendered.status === 'fulfilled' ? rendered.value : 'unavailable',
        backend: backend.status === 'fulfilled' ? backend.value : 'unavailable',
      })
      throw error
    }
    await control.command('navigate', 'body', { value: '/stand-in' })
  }
  async function verifyDefinitionBackupSettingsEntry(control) {
    const backup = testId('stand-in-download-definition-backups')
    assert.equal(await control.command('getElementCount', backup), '0')
    assert.equal(await control.command('getElementCount', testId('stand-in-migration-expand')), '0')
    assert.equal(await control.command('getElementCount', testId('stand-in-migration')), '0')
    await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
    await openStandInSettings(control)
    await control.command('waitFor', backup, { timeoutMs: uiTimeoutMs })
    await control.command('clickWhenEnabled', testId('stand-in-primary-profile-close'))
    await control.command('waitFor', backup, { visible: false, timeoutMs: uiTimeoutMs })
  }

  async function verifyUnreachableSourceInitialization(control, readAssistant) {
    const missingDevice = 'stand-in-unregistered-source'
    await setPrimaryDevice(missingDevice)
    await reloadMainWindow(control)
    // The reload receipt only confirms the control bridge. Device recovery starts
    // after the account workspace mounts in the new renderer.
    await control.command('waitFor', testId('personal-stand-in-workspace'), {
      timeoutMs: workbenchReadyTimeoutMs,
    })
    assert.equal(await control.command('getElementCount', testId('stand-in-migration')), '0')
    assert.equal(await control.command('getElementCount', testId('stand-in-conversation')), '0')
    assert.equal(await readPrimaryDevice(), missingDevice)
    const existing = (await readAssistant()).assistant
    await bindStandInDevice(control, USER, CLOUD_DEVICE_ID, uiTimeoutMs, cloud)
    await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
    await control.command('waitFor', testId('stand-in-conversation'), { timeoutMs: uiTimeoutMs })
    const saved = (await readAssistant()).assistant
    assert.deepEqual(
      saved.definitions.map(definition => [definition.roleId, definition.ghost.spec.systemPrompt]),
      existing.definitions.map(definition => [
        definition.roleId,
        definition.ghost.spec.systemPrompt,
      ])
    )
    assert.equal(
      saved.definitions.find(definition => definition.roleId === '@primary').bot.spec
        .execution_policy.environment_id,
      CLOUD_DEVICE_ID
    )
    await verifyDefinitionBackupSettingsEntry(control)
    await control.command('navigate', 'body', { value: '/stand-in' })
    await control.command('clickWhenEnabled', testId('stand-in-primary-open'), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', assistantComposer, {
      timeoutMs: uiTimeoutMs,
    })
    await stop(control)
    assert.equal(
      (await remoteRpc('runtime.stand_in.personal.get', { userId: USER })).lifecycle.status,
      'stopped'
    )
  }

  async function verifyRegularBinding(control, localDevice, previousTeamId) {
    const username = `stand-in-binding-${process.pid}`
    const credentials = { user_name: username, password: randomUUID() }
    const authRequest = (path, body, method = 'POST') =>
      fetchJson(`${cloud.backendUrl}/api${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${cloud.authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(uiTimeoutMs),
      })
    const member = await authRequest('/admin/users', {
      ...credentials,
      role: 'user',
      auth_source: 'password',
    })
    try {
      const session = await authRequest('/auth/login', credentials)
      // Prepare this account's local profile before entering the account initialization screen.
      await control.command('navigate', 'body', { value: '/cloud-work' })
      await control.command('setCloudSessionToken', 'body', { value: session.access_token })
      await rpc(control, 'runtime.stand_in.onboarding.complete', {
        userId: member.id,
        weeklyReview: false,
        language: 'zh-CN',
      })
      await rpc(control, 'runtime.stand_in.personal.lifecycle', {
        userId: member.id,
        operation: 'start',
      })
      const localProfile = await rpc(control, 'runtime.stand_in.personal.get', {
        userId: member.id,
      })
      const legacyPrompt = 'Check the source before answering.'
      await rpc(control, 'runtime.stand_in.personal.save', {
        userId: member.id,
        settings: {
          ...localProfile,
          primary: {
            enabled: true,
            preferences: '',
            ...localProfile.primary,
            prompt: legacyPrompt,
          },
        },
      })
      assert.equal((await readCloudAssistant(session.access_token)).assistant, null)
      await control.command('navigate', 'body', { value: '/stand-in' })
      await reloadMainWindow(control)
      const migrateConfirm = testId('personal-assistant-account-migrate-confirm')
      await control.command('waitFor', migrateConfirm, { timeoutMs: uiTimeoutMs })
      await captureScreenshot(control, 'personal-assistant-01-migration-confirmation.png')
      await control.command('clickWhenEnabled', testId('personal-assistant-account-migrate-cancel'))
      await control.command('waitFor', migrateConfirm, { visible: false, timeoutMs: uiTimeoutMs })
      assert.equal(
        (await readCloudAssistant(session.access_token)).assistant,
        null,
        'Cancel leaves the cloud account uninitialized'
      )
      const migrate = testId('personal-assistant-account-initialize')
      await control.command('waitFor', migrate)
      assert.equal(await control.command('getElementCount', testId('stand-in-conversation')), '0')
      await captureScreenshot(control, 'personal-assistant-02-migration-deferred.png')
      await control.command('clickWhenEnabled', migrate)
      await control.command('clickWhenEnabled', migrateConfirm)
      await control.command('waitFor', migrate, { visible: false, timeoutMs: uiTimeoutMs })
      await control.command('waitFor', testId('transient-notice'), {
        text: '云端助理已就绪',
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', testId('stand-in-overview'), { timeoutMs: uiTimeoutMs })
      await captureScreenshot(control, 'personal-assistant-03-migration-complete.png')
      const shared = (await readCloudAssistant(session.access_token)).assistant
      const primary = shared.definitions.find(definition => definition.roleId === '@primary')
      assert.deepEqual(primary.bot.spec.ghostRef, {
        name: primary.ghost.metadata.name,
        namespace: primary.ghost.metadata.namespace,
      })
      assert.equal(primary.ghost.spec.systemPrompt, legacyPrompt)
      assert.deepEqual(primary.bot.spec.execution_policy, {
        mode: 'fixed',
        environment_id: localDevice,
      })

      await control.command('clickWhenEnabled', testId('stand-in-teams-open'), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', testId('stand-in-team-create'), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        await control.command('getElementCount', testId(`stand-in-team-open-${previousTeamId}`)),
        '0'
      )
      await control.command('clickWhenEnabled', testId('stand-in-teams-dialog-close'))
      // A stopped default assistant leaves manual creation and other assistants available.
      await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
      await openStandInSettings(control)
      await control.command('clickWhenEnabled', testId('stand-in-role-stop'))
      await control.command('clickWhenEnabled', testId('stand-in-role-stop-confirm'))
      const start = testId('stand-in-role-start')
      await control.command('waitFor', start + ':not(:disabled)')
      await control.command('clickWhenEnabled', testId('stand-in-primary-profile-close'))
      const conversation = testId('stand-in-conversation')
      await control.command('waitFor', testId('stand-in-stopped-actions') + ' ' + start)
      assert.equal(
        await control.command(
          'getElementCount',
          conversation + ' [data-testid="chat-message-input"]'
        ),
        '0'
      )
      await control.command('clickWhenEnabled', testId('stand-in-create-role'))
      await control.command('waitFor', testId('stand-in-role-name'), { visible: true })
      await saveNewRole(control, 'Ordinary account stand-in')
      const profile = await rpc(control, 'runtime.stand_in.personal.get', { userId: member.id })
      const role = profile.roles.find(row => row.name === 'Ordinary account stand-in')
      assert.ok(role)
      const sharedRole = (
        await readCloudAssistant(session.access_token)
      ).assistant.definitions.find(definition => definition.roleId === role.id)
      assert.equal(
        sharedRole?.bot.metadata.displayName,
        role.name,
        'New roles are saved to the cloud'
      )
      await control.command('clickWhenEnabled', testId('stand-in-overview-role-' + role.id))
      const composer = conversation + ' [data-testid="chat-message-input"]'
      await control.command('waitFor', composer, { visible: true })
      const readPrimary = async () =>
        (await readCloudAssistant(session.access_token)).assistant.definitions.find(
          row => row.roleId === '@primary'
        )
      assert.equal((await readPrimary()).stopped, true)
      await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
      await control.command('clickWhenEnabled', testId('stand-in-stopped-actions') + ' ' + start)
      await control.command('waitFor', composer, { visible: true })
      const resumed = await readPrimary()
      assert.equal(resumed.stopped, undefined)
      assert.equal(resumed.startPending, undefined)
      assert.equal(resumed.ghost.spec.systemPrompt, legacyPrompt)
      const renamedUsername = `${username}-renamed`
      const renamed = await authRequest(
        `/admin/users/${member.id}`,
        { user_name: renamedUsername },
        'PUT'
      )
      assert.equal(renamed.id, member.id)
      assert.equal(renamed.user_name, renamedUsername)
      const renamedSession = await authRequest('/auth/login', {
        ...credentials,
        user_name: renamedUsername,
      })
      await control.command('setCloudSessionToken', 'body', { value: renamedSession.access_token })
      await reloadMainWindow(control)
      await control.command('waitFor', testId(`stand-in-overview-role-${role.id}`))
      assert.equal(await readPrimaryDevice(renamedSession.access_token), localDevice)

      // Navigating with an explicit notification userId for another account still guards mismatch,
      // while normal account switching opens the signed-in account directly.
      await control.command('navigate', 'body', {
        value: `/stand-in?${new URLSearchParams({ userId: String(USER), profileId: '@primary', deviceId: localDevice })}`,
      })
      await control.command('waitFor', testId('stand-in-route-error'), {
        text: '你无权访问链接中的助理或设备。',
      })
      assert.equal(await control.command('getElementCount', testId('stand-in-conversation')), '0')
      await control.command('navigate', 'body', { value: '/stand-in' })
      await control.command('waitFor', testId(`stand-in-overview-role-${role.id}`))
    } finally {
      await control.command('setCloudSessionToken', 'body', { value: cloud.authToken })
      const removed = await fetch(`${cloud.backendUrl}/api/admin/users/${member.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${cloud.authToken}` },
        signal: AbortSignal.timeout(uiTimeoutMs),
      })
      assert.equal(removed.status, 204, 'The renamed fixture account must be removed')
    }
  }
  return {
    requiresCloudEnvironment: true,
    appEnvironment,
    prepareRemoteExecutor: binary => prepareCloudConnectionExecutor(binary, resultDir),
    async prepareCloud(environment) {
      faultProxy = await new TransportFaultProxy(environment.backendUrl).start()
      appEnvironment.WEWORK_E2E_CLOUD_BACKEND_URL = faultProxy.url
    },
    setCloudEnvironment(value) {
      cloud = value
    },
    async prepareRemoteEnvironment(environment) {
      await support.prepareEnvironment(environment)
      await cloudEmail.prepareEnvironment(environment)
    },
    async prepareApp(context) {
      electronUserDataDir = context.appEnvironment.WEWORK_USER_DATA_DIR
      return peerClient.prepareApp(context)
    },
    async cleanup() {
      for (const { response } of heldTurns.values()) response.end()
      remoteClient.disconnect()
      await cloudEmail.cleanup()
      await peerClient.cleanup()
      await faultProxy?.stop()
    },
    async handleHttp(req, res, url) {
      if (activeModelStory) return activeModelStory.handleHttp(req, res, url)
      if (await support.handleHttp(req, res, url)) return true
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      const input = modelMessageText(body.input?.findLast(item => item.role === 'user'))
      if (input.includes(ROLE_QUEUED)) roleQueueReachedModel = true
      if (input.includes('MEMORY_VERIFY_'))
        return respondToProfileMemoryTurn(body, res, row =>
          row.content.startsWith('PROFILE_MEMORY_')
        )
      if (coldStartModel.tryRespond({ req, res, input })) return true
      const localReopened = input.includes(LOCAL_REOPEN_PROMPT)
      const reopened = input.includes(REOPEN_PROMPT) || localReopened
      const peerFallback = input.includes(PEER_FALLBACK_PROMPT)
      const peerCloud = input.includes(PEER_CLOUD_PROMPT)
      const offlineSwitch = input.includes(OFFLINE_SWITCH_PROMPT)
      const sibling = input.includes(ROLE_SIBLING)
      const holdPrompt = HELD_PROMPTS.find(prompt => input.includes(prompt))
      const chatMoveFollowup = input.includes(CHAT_MOVE_FOLLOWUP)
      const chatMove = !chatMoveFollowup && input.includes(CHAT_MOVE_PROMPT)
      const chatRecover = input.includes(CHAT_RECOVER_PROMPT)
      const chatPartialDismiss = input.includes(CHAT_PARTIAL_DISMISS_PROMPT)
      if (
        !reopened &&
        !peerFallback &&
        !peerCloud &&
        !offlineSwitch &&
        !chatMove &&
        !chatMoveFollowup &&
        !chatRecover &&
        !chatPartialDismiss &&
        !sibling &&
        !input.includes(PROMPT) &&
        !input.includes(LOCAL_PROMPT) &&
        !holdPrompt
      )
        return false
      modelRequests++
      const id = `cloud-stand-in-${modelRequests}`
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (chatMove) {
        const listDevicesCallId = 'chat-move-list-devices'
        const getProfileCallId = 'chat-move-get-profile'
        const proposeCallId = 'chat-move-propose-profile'
        let events
        if (!requestContainsToolOutput(body, listDevicesCallId)) {
          events = mcpToolRequestEvents(body, {
            toolName: 'list_devices',
            directToolName: 'mcp__wework_stand_in__list_devices',
            argumentsValue: {},
            searchCallId: 'chat-move-list-devices-search',
            toolCallId: listDevicesCallId,
          }).events
        } else if (!requestContainsToolOutput(body, getProfileCallId)) {
          chatMoveDevices = JSON.parse(readMcpToolOutput(body, listDevicesCallId))
          events = mcpToolRequestEvents(body, {
            toolName: 'get_profile',
            directToolName: 'mcp__wework_stand_in__get_profile',
            argumentsValue: {},
            searchCallId: 'chat-move-get-profile-search',
            toolCallId: getProfileCallId,
          }).events
        } else if (!requestContainsToolOutput(body, proposeCallId)) {
          const profile = JSON.parse(readMcpToolOutput(body, getProfileCallId))
          const nextSettings = {
            ...profile,
            roles: profile.roles.map(row =>
              row.id === chatMoveRoleId
                ? { ...row, enabled: true, executionDeviceId: CLOUD_DEVICE_ID }
                : row
            ),
          }
          events = mcpToolRequestEvents(body, {
            toolName: 'propose_profile',
            directToolName: 'mcp__wework_stand_in__propose_profile',
            argumentsValue: {
              summary: '切换助理到云设备并启用',
              settings: nextSettings,
            },
            searchCallId: 'chat-move-propose-search',
            toolCallId: proposeCallId,
          }).events
        } else {
          events = [assistantMessage('已提交切换云设备草稿，请确认。')]
        }
        res.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
        return true
      }
      if (chatRecover) {
        const getProfileCallId = 'chat-recover-get-profile'
        const proposeCallId = 'chat-recover-propose-profile'
        let events
        if (!requestContainsToolOutput(body, getProfileCallId)) {
          events = mcpToolRequestEvents(body, {
            toolName: 'get_profile',
            directToolName: 'mcp__wework_stand_in__get_profile',
            argumentsValue: {},
            searchCallId: 'chat-recover-get-profile-search',
            toolCallId: getProfileCallId,
          }).events
        } else if (!requestContainsToolOutput(body, proposeCallId)) {
          const profile = JSON.parse(readMcpToolOutput(body, getProfileCallId))
          const nextSettings = {
            ...profile,
            roles: profile.roles.map(row =>
              row.id === chatRecoverRoleId
                ? { ...row, enabled: true, executionDeviceId: CLOUD_DEVICE_ID }
                : row
            ),
          }
          events = mcpToolRequestEvents(body, {
            toolName: 'propose_profile',
            directToolName: 'mcp__wework_stand_in__propose_profile',
            argumentsValue: {
              summary: '补偿重试迁移助理到云设备',
              settings: nextSettings,
            },
            searchCallId: 'chat-recover-propose-search',
            toolCallId: proposeCallId,
          }).events
        } else {
          events = [assistantMessage('已提交补偿重试草稿，请确认。')]
        }
        res.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
        return true
      }
      if (chatPartialDismiss) {
        const getProfileCallId = 'chat-partial-get-profile'
        const proposeCallId = 'chat-partial-propose-profile'
        let events
        if (!requestContainsToolOutput(body, getProfileCallId)) {
          events = mcpToolRequestEvents(body, {
            toolName: 'get_profile',
            directToolName: 'mcp__wework_stand_in__get_profile',
            argumentsValue: {},
            searchCallId: 'chat-partial-get-profile-search',
            toolCallId: getProfileCallId,
          }).events
        } else if (!requestContainsToolOutput(body, proposeCallId)) {
          const profile = JSON.parse(readMcpToolOutput(body, getProfileCallId))
          events = mcpToolRequestEvents(body, {
            toolName: 'propose_profile',
            directToolName: 'mcp__wework_stand_in__propose_profile',
            argumentsValue: {
              summary: '切换默认助理到云设备',
              settings: profile,
              primaryExecutionDeviceId: CLOUD_DEVICE_ID,
            },
            searchCallId: 'chat-partial-propose-search',
            toolCallId: proposeCallId,
          }).events
        } else {
          events = [assistantMessage('已提交主设备切换草稿，请确认。')]
        }
        res.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
        return true
      }
      if (!reopened && !peerFallback && !peerCloud && !offlineSwitch && holdPrompt) {
        const turn = { response: res, closed: false }
        heldTurns.set(holdPrompt, turn)
        res.on('close', () => {
          turn.closed = true
        })
        res.write(createSse([responseCreated(id)]))
      } else {
        res.end(
          createSse([
            responseCreated(id),
            assistantMessage(
              chatMoveFollowup
                ? CHAT_MOVE_FOLLOWUP_COMPLETE
                : sibling
                  ? ROLE_SIBLING_DONE
                  : peerFallback
                    ? PEER_FALLBACK_COMPLETE
                    : peerCloud
                      ? PEER_CLOUD_COMPLETE
                      : offlineSwitch
                        ? OFFLINE_SWITCH_COMPLETE
                        : reopened
                          ? localReopened
                            ? LOCAL_REOPEN_COMPLETE
                            : REOPEN_COMPLETE
                          : input.includes(LOCAL_PROMPT)
                            ? LOCAL_COMPLETE
                            : COMPLETE
            ),
            responseCompleted(id),
          ])
        )
      }
      return true
    },
    async verify(control) {
      for (const userId of [0, USER]) {
        await rpc(control, 'runtime.stand_in.onboarding.complete', {
          userId,
          weeklyReview: false,
          language: 'zh-CN',
        })
      }

      const localIdentity = JSON.parse(await control.command('getLocalExecutorStatus', 'body'))
      const localDevice = localIdentity.deviceId
      const remoteHome = dirname(cloud.remoteCodexHome)
      await ensureExperimentalFeaturesEnabled(control)
      assert.equal((await readCloudAssistant()).assistant, null)
      await control.command('clickWhenEnabled', testId('personal-stand-in-button'))
      await control.command('waitFor', assistantComposer, { visible: true, timeoutMs: uiTimeoutMs })
      const beforeSetup = await readStandInBinding(control, uiTimeoutMs)
      assert.equal(beforeSetup.status, 'unbound')
      assert.equal(beforeSetup.target, null)
      const firstUseDevice = await readPrimaryDevice()
      assert.ok(
        [CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID].includes(firstUseDevice),
        'First use may select an available cloud device'
      )
      assert.equal(
        await control.command('getElementCount', testId('stand-in-device')),
        '0',
        'Account assistant must not expose the legacy binding switch'
      )
      await support.verify(control, firstUseDevice, cloud)
      assert.equal(await readPrimaryDevice(), firstUseDevice)
      const readInitialAssistant = () => readCloudAssistant()
      const initialAssistant = (await readInitialAssistant()).assistant
      assert.equal(initialAssistant.definitions[0].roleId, '@primary')
      assert.equal(initialAssistant.definitions[0].team.spec.collaborationModel, 'solo')
      // The nested DingTalk story finishes in a conversation unless rebinding remounts the overview.
      await control.command('clickIfPresent', testId('stand-in-back-to-assistants'))
      await control.command('waitFor', testId('stand-in-overview'), { visible: true })
      const executionDevice = testId('personal-assistant-execution-device')
      async function openExecutionSettings() {
        await openStandInDetails(control)
        assert.equal(await control.command('getElementCount', executionDevice), '0')
        await openStandInSettings(control)
        await control.command('clickWhenEnabled', testId('stand-in-primary-execution-toggle'))
      }
      async function reopenExecutionSettings(deviceId) {
        await assertStandInAccountDevice(USER, deviceId, uiTimeoutMs, cloud)
        // Account navigation remounts the overview when its execution device changes.
        await control.command('waitFor', testId('stand-in-profile-panel'), {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
        await openExecutionSettings()
        await control.command('waitFor', `${executionDevice}:not(:disabled)`, {
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(await control.command('getValue', executionDevice), deviceId)
      }
      assert.equal(await control.command('getElementCount', executionDevice), '0')
      await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
      const managedPackagesEvidence = await verifyCloudDingTalkConnection(control, uiTimeoutMs, {
        cloud,
        remoteRpc,
        resultDir,
      })
      await openExecutionSettings()
      await control.command('clickWhenEnabled', executionDevice)
      await control.command('waitFor', '[role="listbox"] [role="option"]', {
        text: '当前设备',
        timeoutMs: uiTimeoutMs,
      })
      await captureScreenshot(control, 'personal-assistant-05-execution-choices.png')
      await control.command(
        'clickWhenEnabled',
        `[role="listbox"] [role="option"][data-value=${JSON.stringify(localDevice)}]`
      )
      await reopenExecutionSettings(localDevice)
      await control.command('waitFor', executionDevice, {
        text: '当前设备',
        timeoutMs: uiTimeoutMs,
      })
      await captureScreenshot(control, 'personal-assistant-04-execution-device.png')
      await reloadMainWindow(control)
      await control.command('waitFor', testId('stand-in-overview'), {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
      await control.command('waitFor', testId('stand-in-conversation'))
      await sendChat(control, testId('stand-in-conversation'), LOCAL_PROMPT)
      await control.command('waitFor', testId('stand-in-conversation'), {
        text: LOCAL_COMPLETE,
        timeoutMs: modelResponseTimeoutMs,
      })
      const localTurn = await until(
        () => rpc(control, 'runtime.tasks.get', { taskId: `stand-in-chat-${USER}-primary` }),
        value => value.task?.status === 'done' && value.task.running !== true,
        'The selected local Executor must finish the primary conversation',
        modelResponseTimeoutMs
      )
      assert.ok(localTurn.task.threadId, 'The selected local Executor must own the conversation')
      assert.equal(
        await readPrimaryDevice(),
        localDevice,
        'Execution selection updates the cloud primary device directly without stopping'
      )

      // Conversational execution device switch with real durable recovery:
      // 1) Source-commit interrupted + target bumped -> reload -> resume -> cloud follow-up
      // 2) Real Rust writer compensation (version + role.version bump) -> UI retry succeeds
      // 3) Partial commit rejects plain dismiss and completes via explicit keep-changes dismiss
      await verifyProposalDeviceSwitchRecovery({
        control,
        rpc,
        remoteRpc,
        readCloudAssistant,
        readPrimaryDevice,
        createRole: createChatRole,
        chat,
        sendChat,
        captureScreenshot,
        remoteHome,
        userId: USER,
        localDevice,
        cloudDeviceId: CLOUD_DEVICE_ID,
        uiTimeoutMs,
        workbenchReadyTimeoutMs,
        modelResponseTimeoutMs,
        chatMoveName: CHAT_MOVE_NAME,
        chatMovePrompt: CHAT_MOVE_PROMPT,
        chatMoveFollowup: CHAT_MOVE_FOLLOWUP,
        chatMoveFollowupComplete: CHAT_MOVE_FOLLOWUP_COMPLETE,
        chatRecoverName: CHAT_RECOVER_NAME,
        chatRecoverPrompt: CHAT_RECOVER_PROMPT,
        chatPartialDismissPrompt: CHAT_PARTIAL_DISMISS_PROMPT,
        setChatMoveRoleId: id => {
          chatMoveRoleId = id
        },
        setChatRecoverRoleId: id => {
          chatRecoverRoleId = id
        },
        getChatMoveDevices: () => chatMoveDevices,
      })

      await openExecutionSettings()
      await control.command('clickWhenEnabled', executionDevice)
      await control.command(
        'clickWhenEnabled',
        `[role="listbox"] [role="option"][data-value=${JSON.stringify(firstUseDevice)}]`
      )
      await reopenExecutionSettings(firstUseDevice)
      await control.command('clickWhenEnabled', testId('stand-in-primary-profile-close'))
      await stop(control)
      if (firstUseDevice !== CLOUD_DEVICE_ID) {
        await bind(control, USER, CLOUD_DEVICE_ID)
        await finishStandInOnboarding(control)
        await stop(control)
      }
      await restorePrimaryComposerDevice(control, localDevice)
      await createChatRole(control, 'Account-local history', localDevice)
      const initial = await rpc(control, 'runtime.stand_in.personal.get', { userId: USER })
      const historyRole = initial.roles.find(row => row.name === 'Account-local history')
      assert.ok(historyRole)
      const localTaskId = `stand-in-chat-${USER}-role-${historyRole.id}`
      const localRpc = (method, params) => rpc(control, method, params)
      const verifyLocalTurn = (prompt, completion) =>
        verifyStandInDeviceTurn(
          localRpc,
          localTaskId,
          prompt,
          completion,
          'Local Executor',
          modelResponseTimeoutMs
        )
      const localChat = await chat(control, historyRole.id, LOCAL_PROMPT)
      await control.command('waitFor', localChat, {
        text: LOCAL_COMPLETE,
        timeoutMs: modelResponseTimeoutMs,
      })
      const localFirstTurn = await verifyLocalTurn(LOCAL_PROMPT, LOCAL_COMPLETE)
      await verifyRoleScopedStop(control, localRpc, historyRole.id, localTaskId)
      const localTeam = {
        id: randomUUID(),
        name: 'Local operators',
        leadId: historyRole.id,
        members: { [historyRole.id]: '' },
      }
      const localWithMigrationRole = await rpc(control, 'runtime.stand_in.personal.save', {
        userId: USER,
        settings: {
          ...initial,
          teams: [...(initial.teams ?? []), localTeam],
          roles: [...initial.roles, { ...historyRole, name: LOCAL_NAME, id: 'legacy-role' }],
        },
      })
      const localRole = localWithMigrationRole.roles.find(row => row.name === LOCAL_NAME)
      assert.ok(localRole, 'The existing local profile must retain its role')
      const memory = await rpc(control, 'runtime.stand_in.memory.save', {
        userId: USER,
        memory: {
          content: 'Keep local responsibilities local',
          scope: { kind: 'role', roleId: localRole.id },
        },
      })
      await control.command('navigate', 'body', { value: '/settings/connections' })
      await control.command('clickWhenEnabled', testId('settings-cloud-disconnect-button'))
      await control.command('waitFor', testId('settings-cloud-connect-button'))
      await control.command('navigate', 'body', { value: '/stand-in' })
      await control.command('waitFor', testId('personal-assistant-connect-cloud'))
      assert.equal(await control.command('getElementCount', testId('stand-in-conversation')), '0')
      await captureScreenshot(control, 'personal-assistant-cloud-disconnected.png')
      await control.command('clickWhenEnabled', testId('personal-assistant-connect-cloud'))
      await control.command('waitFor', testId('cloud-backend-url-input'))
      await control.command('clickWhenEnabled', testId('cloud-connection-close-button'))
      await control.command('waitFor', testId('cloud-connection-dialog'), { visible: false })
      await control.command('waitFor', testId('personal-assistant-connect-cloud'))
      await control.command('setCloudSessionToken', 'body', { value: cloud.authToken })
      await observeDevice(control, CLOUD_DEVICE_ID, '在线')
      await control.command('waitFor', testId('stand-in-overview'), { timeoutMs: uiTimeoutMs })
      await chat(control, historyRole.id, LOCAL_HOLD)
      const localCancelled = await verifyStoppedTurn(control, localRpc, {
        taskId: localTaskId,
        threadId: localFirstTurn.threadId,
        roleId: historyRole.id,
        holdPrompt: LOCAL_HOLD,
        completedReply: LOCAL_COMPLETE,
      })
      const stoppedAccount = await rpc(control, 'runtime.stand_in.personal.get', { userId: USER })
      assert.equal(stoppedAccount.lifecycle.status, 'stopped')
      assert.ok(stoppedAccount.roles.every(row => !row.enabled))
      assert.equal(
        await control.command('getElementCount', testId('stand-in-migration')),
        '0',
        'An existing cloud definition must not offer legacy migration'
      )
      assert.equal(readProfile(remoteHome, USER).lifecycle?.status, 'stopped')
      assert.equal(await readPrimaryDevice(), localDevice)
      assert.ok(
        (await rpc(control, 'runtime.stand_in.memory.list', { userId: USER })).items.some(
          row => row.id === memory.id
        ),
        'Stopping work with a cloud definition must preserve the source memory'
      )
      await restorePrimaryComposerDevice(control, CLOUD_DEVICE_ID)
      const cloudEmailEvidence = await cloudEmail.verify(control, {
        cloud,
        remoteClient,
        localRpc,
      })
      await createChatRole(control, CLOUD_NAME, CLOUD_DEVICE_ID)
      const role = readProfile(remoteHome, USER).roles.find(row => row.name === CLOUD_NAME)
      assert.ok(role, 'The bound real cloud Executor must persist the role')
      assert.equal(role.executionDeviceId, CLOUD_DEVICE_ID)
      const reopenTeam = await verifyCloudTeamConversation({
        control,
        role,
        localTeam,
        userId: USER,
        readCloudProfile: () => readProfile(remoteHome, USER),
        localRpc,
        remoteRpc,
        sendChat,
        prompt: PROMPT + '_TEAM',
        completion: COMPLETE,
        uiTimeoutMs,
        modelResponseTimeoutMs,
      })
      const taskId = `stand-in-chat-${USER}-role-${role.id}`
      const issuesBefore = readConversationIssueState(remoteHome, taskId)
      assert.deepEqual(issuesBefore.bindings, [])
      const remoteChat = await chat(control, role.id, PROMPT)
      await control.command('waitFor', remoteChat, {
        text: COMPLETE,
        timeoutMs: modelResponseTimeoutMs,
      })
      const verifyCloudTurn = (prompt, completion) =>
        verifyStandInDeviceTurn(
          remoteRpc,
          taskId,
          prompt,
          completion,
          'Cloud Executor',
          modelResponseTimeoutMs
        )
      const cloudFirstTurn = await verifyCloudTurn(PROMPT, COMPLETE)
      const threadId = readPersistedRuntimeWorkTask(remoteHome, taskId)?.thread_id
      assert.equal(threadId, cloudFirstTurn.threadId)
      const localTasks = await rpc(control, 'runtime.tasks.list', {})
      assert.equal(localTasks.coverage.authorized_index_complete, true)
      assert.equal(
        findRuntimeWorkTask(localTasks, taskId),
        undefined,
        'Remote conversations must not run on the local Executor'
      )
      await openStandInExamples(control)
      await control.command('clickWhenEnabled', testId('stand-in-onboarding-example-daily_brief'), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', testId('stand-in-onboarding'), {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      await control.command(
        'waitFor',
        `${testId(`stand-in-overview-role-${role.id}`)}[aria-current="page"]`,
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('waitFor', `${remoteChat} ${testId('chat-message-input')}`, {
        text: '综合我的邮件、日历和项目动态',
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', remoteChat, { text: COMPLETE, timeoutMs: uiTimeoutMs })
      await sendChat(control, remoteChat, CLOUD_HOLD)
      const cloudCancelled = await verifyStoppedTurn(control, remoteRpc, {
        taskId,
        threadId,
        roleId: role.id,
        holdPrompt: CLOUD_HOLD,
        completedReply: COMPLETE,
      })
      assert.equal(readProfile(remoteHome, USER).lifecycle.status, 'stopped')
      assert.ok(readProfile(remoteHome, USER).roles.every(row => !row.enabled))
      assert.deepEqual(
        readConversationIssueState(remoteHome, taskId),
        issuesBefore,
        'Ordinary identity conversation and cancellation must not create a business Issue'
      )

      // The stopped UI precedes the asynchronous shared marker clear. Wait for
      // its acknowledgement before restarting directly through the Executor RPC.
      await until(
        async () => (await readCloudAssistant()).assistant,
        account =>
          Boolean(
            account && !account.stopIntents?.some(intent => intent.deviceId === CLOUD_DEVICE_ID)
          ),
        'The completed cloud stop must clear its marker before restart',
        uiTimeoutMs
      )
      const staleBinding = await rpc(control, 'runtime.stand_in.binding', {
        operation: 'bind',
        version: (await readStandInBinding(control, uiTimeoutMs)).version,
        target: { userId: USER, deviceId: localDevice, backendUrl: PREVIOUS_ADDRESS },
      })
      await remoteRpc('runtime.stand_in.personal.lifecycle', { userId: USER, operation: 'start' })
      await reloadMainWindow(control)
      await control.command('waitFor', testId('stand-in-overview'), { timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', testId(`stand-in-overview-role-${role.id}`))
      await control.command('waitFor', remoteChat, { text: COMPLETE })
      await sendChat(control, remoteChat, REOPEN_PROMPT)
      await control.command('waitFor', remoteChat, {
        text: REOPEN_COMPLETE,
        timeoutMs: modelResponseTimeoutMs,
      })
      const cloudReopened = await verifyCloudTurn(REOPEN_PROMPT, REOPEN_COMPLETE)
      await verifyReopenedHistory(control, remoteChat, COMPLETE, REOPEN_COMPLETE, LOCAL_COMPLETE)
      const send = message => sendChat(control, remoteChat, message)
      try {
        const native = createNativeChatStory({
          uiTimeoutMs,
          modelResponseTimeoutMs,
          captureScreenshot,
          cloud,
        })
        activeModelStory = native
        await native.verifyConcurrentReply(control, remoteChat, send, verifyCloudTurn)
        const recall = createRecallStory({ workspacePath, modelResponseTimeoutMs })
        activeModelStory = recall
        await recall.verify(remoteRpc, USER, taskId, send)
        activeModelStory = undefined
        await verifyCloudMemoryLifecycle(control, remoteRpc, USER, send, verifyCloudTurn)
      } finally {
        activeModelStory = undefined
      }
      assert.equal(cloudReopened.threadId, cloudFirstTurn.threadId)
      assert.notEqual(cloudReopened.turnId, cloudFirstTurn.turnId)
      await verifyCloudRoleArchive({
        control,
        deviceId: CLOUD_DEVICE_ID,
        sendChat,
        remoteRpc,
        userId: USER,
        roleId: role.id,
        taskId,
        threadId,
        previousPrompt: PROMPT,
        freshPrompt: REOPEN_PROMPT + '_AFTER_ARCHIVE',
        completion: REOPEN_COMPLETE,
        reopenAndSend: async message => {
          await reloadMainWindow(control)
          await control.command('waitFor', testId('stand-in-overview'), { timeoutMs: uiTimeoutMs })
          await chat(control, role.id, message)
        },
        modelResponseTimeoutMs,
      })
      const confirmation = createListConfirmation({
        workspacePath,
        uiTimeoutMs,
        modelResponseTimeoutMs,
        captureScreenshot,
        cloudRole: { id: role.id, userId: USER, deviceId: CLOUD_DEVICE_ID, rpc: remoteRpc },
      })
      confirmation.setCloudEnvironment(cloud)
      activeModelStory = confirmation
      try {
        await confirmation.verify(control)
      } finally {
        activeModelStory = undefined
      }
      await control.command('navigate', 'body', { value: '/stand-in' })
      assert.equal(await readPrimaryDevice(), CLOUD_DEVICE_ID)
      const workspaceProposal = createStandInProposalRegression({
        resultDir: cloud.runtimeWorkspaceRoot,
        uiTimeoutMs,
        modelResponseTimeoutMs,
        targetRpc: remoteRpc,
        roleId: role.id,
        userId: USER,
      })
      activeModelStory = workspaceProposal
      try {
        const evidence = await workspaceProposal.verifyCloudWorkspace(control)
        console.log('[desktop-e2e] cloud stand-in workspace proposal verified', {
          deviceId: CLOUD_DEVICE_ID,
          ...evidence,
        })
      } finally {
        activeModelStory = undefined
      }
      assert.deepEqual(await readStandInBinding(control, uiTimeoutMs), staleBinding)
      // The proposal regression restores workspace settings through the owning Runtime.
      // Refresh that new revision before the next explicit lifecycle action.
      await reloadMainWindow(control)
      await control.command('waitFor', testId('stand-in-overview'), { timeoutMs: uiTimeoutMs })
      await stop(control)
      await reloadMainWindow(control)
      await control.command('waitFor', testId('stand-in-instance-stopped'))
      assert.equal(
        await control.command('getElementCount', testId('stand-in-migration')),
        '0',
        'An existing cloud definition must not offer legacy migration'
      )

      assert.deepEqual(
        (await rpc(control, 'runtime.stand_in.personal.get', { userId: USER })).roles,
        stoppedAccount.roles,
        'Cloud execution must preserve unrelated account-local roles'
      )
      await bind(control, USER, localDevice)
      await control.command('clickWhenEnabled', testId(`stand-in-overview-role-${historyRole.id}`))
      await control.command('waitFor', testId('stand-in-conversation'))
      await control.command('waitFor', localChat, { text: LOCAL_COMPLETE })
      await sendChat(control, localChat, LOCAL_REOPEN_PROMPT)
      await control.command('waitFor', localChat, {
        text: LOCAL_REOPEN_COMPLETE,
        timeoutMs: modelResponseTimeoutMs,
      })
      const localReopened = await verifyLocalTurn(LOCAL_REOPEN_PROMPT, LOCAL_REOPEN_COMPLETE)
      await verifyReopenedHistory(
        control,
        localChat,
        LOCAL_COMPLETE,
        LOCAL_REOPEN_COMPLETE,
        REOPEN_COMPLETE
      )
      assert.equal(localReopened.threadId, localFirstTurn.threadId)
      assert.notEqual(localReopened.turnId, localFirstTurn.turnId)
      assert.ok(
        (await rpc(control, 'runtime.stand_in.memory.list', { userId: USER })).items.some(
          row => row.id === memory.id
        ),
        'Stopping and switching devices must retain local memories'
      )
      // A peer can select the stopped cloud primary while this local role remains active.
      const linkedRoleRoute =
        '/stand-in?' +
        new URLSearchParams({
          userId: String(USER),
          deviceId: localDevice,
          profileId: historyRole.id,
        }).toString()
      const linkedRoleDefinition = (await readInitialAssistant()).assistant.definitions.find(
        definition => definition.roleId === historyRole.id
      )
      assert.equal(linkedRoleDefinition?.bot.spec.execution_policy.environment_id, localDevice)
      await setPrimaryDevice(CLOUD_DEVICE_ID)
      try {
        await reloadMainWindow(control)
        await control.command('waitFor', testId('stand-in-instance-stopped'))
        await control.command('navigate', 'body', { value: linkedRoleRoute })
        await control.command('waitFor', localChat, {
          text: LOCAL_COMPLETE,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', `${localChat} [data-testid="chat-message-input"]`, {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(await readPrimaryDevice(), CLOUD_DEVICE_ID)
        assert.equal(readProfile(remoteHome, USER).lifecycle?.status, 'stopped')
      } finally {
        await setPrimaryDevice(localDevice)
        await control.command('navigate', 'body', { value: '/stand-in' })
        await reloadMainWindow(control)
        await control.command('waitFor', testId('stand-in-overview'), { timeoutMs: uiTimeoutMs })
      }
      await cloud.stopRemoteDockerExecutorAndWaitOffline()
      await observeDevice(control, REMOTE_DOCKER_DEVICE_ID, '离线')
      assert.equal(
        await readPrimaryDevice(),
        localDevice,
        'Inventory changes never switch the saved primary device'
      )
      const retirementRecoveryEvidence = await verifyRetirementFailureRecovery({
        control,
        cloud,
        faultProxy,
        electronUserDataDir,
        userId: USER,
        localDevice,
        keptRole: historyRole,
        createRole,
        rpc,
        readCloudAssistant: readInitialAssistant,
        uiTimeoutMs,
        workbenchReadyTimeoutMs,
      })
      await stop(control)
      await bind(control, USER, CLOUD_DEVICE_ID)
      await peerClient.verify(control, localDevice, {
        cloud,
        rpc,
        remoteRpc,
        readCloudAssistant,
        readPrimaryDevice,
        setPrimaryDevice,
        stop,
        observeDevice,
        sendChat,
        localPrimaryThreadId: localTurn.task.threadId,
        reopenTeam,
      })
      const retainedBinding = await readStandInBinding(control, uiTimeoutMs)
      for (const key of ['target', 'version', 'status']) {
        assert.deepEqual(
          retainedBinding[key],
          staleBinding[key],
          'Account routing must ignore the old local binding'
        )
      }
      await verifyUnreachableSourceInitialization(control, readInitialAssistant)
      const cloudRequest = (path, body) =>
        fetchJson(`${cloud.backendUrl}/api/v1/${path}`, {
          headers: {
            Authorization: `Bearer ${cloud.authToken}`,
            'Content-Type': 'application/json',
          },
          signal: AbortSignal.timeout(uiTimeoutMs),
          ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        })
      const workspace = await cloudRequest('workspaces', { name: 'Assistant retirement E2E' })
      const project = await cloudRequest('cloud-projects', {
        name: 'Assistant retirement E2E',
        workspace_id: workspace.id,
        task_provider: 'local',
      })
      const rosterPath = `cloud-projects/${project.id}/assistant-roster`
      const enrollment = {
        userId: USER,
        roleId: role.id,
        endpointRef: `cloud_device:${USER}:${role.id}`,
        displayName: role.name,
        enabled: true,
      }
      const rosterEntry = await cloudRequest(rosterPath, enrollment)
      assert.equal(rosterEntry.enabled, true)
      await control.command('waitFor', testId('stand-in-instance-stopped'))
      const deleteStoppedRole = testId(`stand-in-stopped-delete-${role.id}`)
      await control.command('clickWhenEnabled', deleteStoppedRole)
      await control.command('clickWhenEnabled', testId('stand-in-role-delete-confirm'))
      await control.command('waitFor', deleteStoppedRole, { visible: false })
      await control.command('waitFor', testId('stand-in-instance-stopped'))
      const afterDeletion = await remoteRpc('runtime.stand_in.personal.get', { userId: USER })
      assert.equal(afterDeletion.lifecycle.status, 'stopped')
      assert.equal(
        afterDeletion.roles.some(row => row.id === role.id),
        false
      )
      const { assistant: afterCloudDeletion } = await readInitialAssistant()
      assert.equal(
        afterCloudDeletion.definitions.some(entry => entry.roleId === role.id),
        false
      )
      assert.equal(
        afterCloudDeletion.definitions.some(entry => entry.roleId === '@primary'),
        true
      )
      assert.equal((await remoteRpc('runtime.tasks.get', { taskId })).success, true)
      const retiredEntry = (await cloudRequest(rosterPath)).find(row => row.id === rosterEntry.id)
      assert.equal(retiredEntry?.enabled, false)
      await assert.rejects(
        cloudRequest(rosterPath, { ...enrollment, version: retiredEntry.version }),
        /Assistant roster entry changed/
      )
      await assert.rejects(
        cloudRequest(`cloud-projects/${project.id}/assistant-dispatches`, {
          intentId: randomUUID(),
          goal: 'Verify the deleted assistant cannot receive new work',
          confirmationState: 'confirmed',
          assignments: [
            { userId: USER, rosterEntryId: rosterEntry.id, brief: 'Verify retirement' },
          ],
        }),
        /Assistant assignment is not in the authorized roster/
      )
      await verifyRegularBinding(control, localDevice, localTeam.id)
      const coldStartEvidence = await verifyCloudDeviceKeySyncAndColdStart({
        cloud,
        resultDir,
        userId: USER,
        uiTimeoutMs,
        modelResponseTimeoutMs,
        observedColdStartRequests: coldStartModel.observedRequests,
      })
      await writeFile(
        join(resultDir, 'stand-in-cloud-device-evidence.json'),
        JSON.stringify({
          firstUseDevice,
          selectedDevice: CLOUD_DEVICE_ID,
          roleId: role.id,
          taskId,
          modelRequests,
          coldStartEvidence,
          realTurnCancelled: true,
          cancellation: { local: localCancelled.task.taskId, cloud: cloudCancelled.task.taskId },
          offlineBindingRetained: true,
          offlineSelectionSwitchVerified: true,
          offlineStoppingReloadVerified: true,
          offlineStoppingPeerVerified: true,
          simultaneousClientsVerified: true,
          unreachableSourceMigrated: true,
          conversationContinuation: { local: localReopened, cloud: cloudReopened },
          localHistoryRetained: true,
          localMemoryRetained: true,
          foreignDesktopFallbackVerified: true,
          renamedOwnerRetained: true,
          notificationUserMismatchGuarded: true,
          conversationalDeviceSwitchVerified: true,
          cloudEmailEvidence,
          managedPackagesEvidence,
          retirementRecoveryEvidence,
        })
      )
    },
  }
}
