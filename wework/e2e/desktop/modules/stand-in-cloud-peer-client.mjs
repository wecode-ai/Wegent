import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { stopProcessGroup } from '../process-lifecycle.mjs'
import { appendProcessOutput } from '../process-output.mjs'
import { DesktopE2EServer } from './desktop-server.mjs'
import { captureFailureFollowup, failedWaitCondition } from './failure-followup.mjs'
import { resolveElectronLaunchArguments } from './electron-launch-arguments.mjs'
import { prepareNativeKeychainPreferences } from './native-keychain-preferences.mjs'
import {
  declineInitialTelemetryConsent,
  ensureExperimentalFeaturesEnabled,
} from './preferences-automation-flows.mjs'
import {
  closeStandInSettingsAfterBinding,
  openStandInSettings,
} from './stand-in-profile-navigation.mjs'
import { openConnectionTypePicker } from './stand-in-flows.mjs'
import { bindStandInDevice, verifyStandInDeviceTurn } from './stand-in-instance-flows.mjs'
import { findRuntimeWorkTask } from './runtime-task-evidence.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { reloadMainWindow } from './workspace-flows.mjs'
import { observeStandInReloadNetwork } from './stand-in-reload-network.mjs'
import { CLOUD_DEVICE_ID, MODEL_API_KEY, weworkDir } from './shared.mjs'

export const PEER_CLOUD_PROMPT = 'PEER_CLIENT_CLOUD_PRIMARY_EXECUTION'
export const PEER_CLOUD_COMPLETE = 'PEER_CLIENT_CLOUD_PRIMARY_COMPLETE'
export const PEER_FALLBACK_PROMPT = 'PEER_CLIENT_FOREIGN_DESKTOP_FALLBACK_EXECUTION'
export const PEER_FALLBACK_COMPLETE = 'PEER_CLIENT_FOREIGN_DESKTOP_FALLBACK_COMPLETE'
export const OFFLINE_SWITCH_PROMPT = 'OFFLINE_SELECTED_ASSISTANT_SWITCH_LOCAL'
export const OFFLINE_SWITCH_COMPLETE = 'OFFLINE_SELECTED_ASSISTANT_LOCAL_TURN_COMPLETE'
const CLOUD_ASSISTANT_READY_TIMEOUT_MS = 30_000
const testId = id => `[data-testid=${JSON.stringify(id)}]`

/** Own a second real desktop installation for the cloud-device checkpoint. */
export function createStandInCloudPeerClient({
  resultDir,
  workspacePath,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
  modelResponseTimeoutMs,
  userId,
}) {
  let preparedApp
  let peerControl
  let peerApp
  let peerStopping = false
  let peerSqliteHome

  async function stopPeerClient() {
    const activePeerApp = peerApp
    const activePeerControl = peerControl
    peerStopping = true
    try {
      if (Number.isInteger(activePeerApp?.pid)) await stopProcessGroup(activePeerApp)
      peerApp = null
    } finally {
      if (activePeerControl) await activePeerControl.close()
      peerControl = null
    }
  }

  return {
    async prepareApp({ appBinary, appEnvironment, codexHome }) {
      // Prepare a fresh peer before the first client starts. Only copy the runner's static
      // fixture configuration; live Codex databases, credentials and session files stay private.
      const peerRoot = join(resultDir, 'peer-desktop-client')
      const peerHome = join(peerRoot, 'home')
      const peerUserData = join(peerRoot, 'user-data')
      const peerExecutorHome = join(peerRoot, 'executor-home')
      const peerCodexHome = join(peerExecutorHome, 'codex')
      peerSqliteHome = join(dirname(appEnvironment.CODEX_SQLITE_HOME), 'peer-codex-sqlite')
      await Promise.all(
        [peerHome, peerUserData, peerCodexHome, peerSqliteHome].map(path =>
          mkdir(path, { recursive: true, mode: 0o700 })
        )
      )
      await prepareNativeKeychainPreferences(peerHome)
      await Promise.all([
        copyFile(join(codexHome, 'config.toml'), join(peerCodexHome, 'config.toml')),
        writeFile(
          join(peerCodexHome, 'auth.json'),
          `${JSON.stringify({ OPENAI_API_KEY: MODEL_API_KEY })}\n`,
          { mode: 0o600 }
        ),
        copyFile(
          join(appEnvironment.WEWORK_USER_DATA_DIR, 'app-preferences.json'),
          join(peerUserData, 'app-preferences.json')
        ),
        copyFile(
          join(appEnvironment.WEWORK_USER_DATA_DIR, 'renderer-local-storage.json'),
          join(peerUserData, 'renderer-local-storage.json')
        ),
        writeFile(join(peerHome, '.zshrc'), '# Wework desktop E2E shell\n'),
      ])
      preparedApp = {
        appBinary,
        appLogPath: join(peerRoot, 'app.log'),
        appEnvironment: {
          ...appEnvironment,
          WEWORK_APP_IDENTIFIER: `${appEnvironment.WEWORK_APP_IDENTIFIER}.peer`,
          HOME: peerHome,
          WORKSPACE_ROOT: join(peerHome, '.wegent', 'workspace'),
          WEGENT_STANDALONE_WORKSPACE_ROOT: join(peerHome, 'Documents', 'Codex'),
          WEWORK_USER_DATA_DIR: peerUserData,
          WEGENT_EXECUTOR_HOME: peerExecutorHome,
          CODEX_HOME: peerCodexHome,
          WEGENT_CODEX_HOME: peerCodexHome,
          CODEX_SQLITE_HOME: peerSqliteHome,
          WEGENT_EXECUTOR_LOG_DIR: peerRoot,
          WEGENT_EXECUTOR_LOG_FILE: 'executor.log',
          WEWORK_APP_CONFIG_DIR: join(peerHome, 'app-config'),
          WEWORK_DESKTOP_CONTROL_REGISTRY_DIR: join(peerRoot, 'desktop-control'),
          WEWORK_E2E_SAVE_DIALOG_PATH: join(peerRoot, 'conversation-export-e2e.zip'),
          WEWORK_E2E_STARTUP_SPLASH_CAPTURE: join(peerRoot, 'startup-splash.png'),
        },
      }
    },
    async cleanup() {
      await stopPeerClient()
      if (peerSqliteHome) await rm(peerSqliteHome, { recursive: true, force: true })
    },
    async verify(
      control,
      localDevice,
      {
        cloud,
        rpc,
        remoteRpc,
        readCloudAssistant,
        readPrimaryDevice,
        setPrimaryDevice,
        observeDevice,
        sendChat,
        localPrimaryThreadId,
        reopenTeam,
      }
    ) {
      const primaryTaskId = `stand-in-chat-${userId}-primary`
      const primaryConversation = testId('stand-in-conversation')
      async function verifyOfflineStopAfterReload(client) {
        await reloadMainWindow(client)
        // The control bridge reconnects before the account and device have been rediscovered.
        await client.command('waitFor', testId('stand-in-instance-stopping'), {
          timeoutMs: CLOUD_ASSISTANT_READY_TIMEOUT_MS,
        })
        await client.command(
          'waitFor',
          `${testId('stand-in-instance-stopping')} ${testId('stand-in-instance-retry-stop')}:disabled`,
          { visible: true }
        )
      }
      async function verifySavedLocalBinding(control, localDevice) {
        await setPrimaryDevice(localDevice)
        await rpc(control, 'runtime.stand_in.personal.lifecycle', {
          userId: userId,
          operation: 'start',
        })
        await observeStandInReloadNetwork(resultDir, uiTimeoutMs, async () => {
          await reloadMainWindow(control)
          await control.command('waitFor', testId('stand-in-overview'), {
            timeoutMs: workbenchReadyTimeoutMs,
          })
        })
        assert.equal(await readPrimaryDevice(), localDevice)
        // Both current sha256 and legacy UUID desktop electron-* IDs from another client must fall back
        // cleanly on this client without overwriting the saved cloud setting.
        for (const foreignDesktopDevice of [
          `electron-${'f'.repeat(64)}`,
          `electron-${randomUUID()}`,
        ]) {
          await setPrimaryDevice(foreignDesktopDevice)
          await reloadMainWindow(control)
          await control.command('clickWhenEnabled', testId('stand-in-primary-open'), {
            timeoutMs: CLOUD_ASSISTANT_READY_TIMEOUT_MS,
          })
          // This reply was persisted only on the local Executor while the selected
          // cloud device was offline. Reopening it verifies the effective source.
          await control.command('waitFor', primaryConversation, {
            text: OFFLINE_SWITCH_COMPLETE,
            timeoutMs: uiTimeoutMs,
          })
          await control.command(
            'waitFor',
            `${primaryConversation} [data-testid="chat-message-input"]`,
            {
              enabled: true,
              timeoutMs: uiTimeoutMs,
            }
          )
          assert.equal(await readPrimaryDevice(), foreignDesktopDevice)
        }
        await setPrimaryDevice(localDevice)
      }

      async function verifyPeerCloudTurn(taskId, prompt, completion) {
        const turn = await verifyStandInDeviceTurn(
          remoteRpc,
          taskId,
          prompt,
          completion,
          'Cloud Executor',
          modelResponseTimeoutMs
        )
        const peerLocalTasks = await rpc(peerControl, 'runtime.tasks.list', {})
        assert.equal(peerLocalTasks.coverage.authorized_index_complete, true)
        assert.equal(
          findRuntimeWorkTask(peerLocalTasks, taskId),
          undefined,
          'Cloud @primary chat must not execute on the second client local Executor'
        )
        return turn
      }

      assert.ok(preparedApp, 'Multi-client stand-in E2E requires prepared desktop launch metadata')
      peerControl = new DesktopE2EServer(workspacePath)
      const launchedPeerControl = peerControl
      peerStopping = false
      try {
        await peerControl.start({ modelPort: 0, controlPort: 0 })
        const peerEnv = {
          ...preparedApp.appEnvironment,
          WEWORK_LIVE_LOGS: '1',
          WEWORK_E2E_CONTROL_URL: peerControl.controlUrl,
        }
        peerApp = spawn(preparedApp.appBinary, resolveElectronLaunchArguments(), {
          cwd: weworkDir,
          env: peerEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        })
        appendProcessOutput(peerApp.stdout, preparedApp.appLogPath, peerApp)
        appendProcessOutput(peerApp.stderr, preparedApp.appLogPath, peerApp)
        peerApp.once('error', error => {
          if (!peerStopping) launchedPeerControl.fail(error)
        })
        peerApp.once('exit', (code, signal) => {
          if (!peerStopping) {
            launchedPeerControl.fail(
              new Error(`Second desktop exited (code=${code}, signal=${signal})`)
            )
          }
        })
        peerControl.applicationProcessId = peerApp.pid
        await peerControl.awaitReadyAfter(0, workbenchReadyTimeoutMs)
        // This installation copied the initial preferences before the first client chose consent.
        await declineInitialTelemetryConsent(peerControl)
        await peerControl.command('setCloudSessionToken', 'body', { value: cloud.authToken })
        await rpc(peerControl, 'runtime.stand_in.onboarding.complete', {
          userId: userId,
          weeklyReview: false,
          language: 'zh-CN',
        })
        await ensureExperimentalFeaturesEnabled(peerControl)
        const peerIdentity = JSON.parse(await peerControl.command('getLocalExecutorStatus', 'body'))
        const peerDevice = peerIdentity.deviceId
        assert.notEqual(
          peerDevice,
          localDevice,
          'The second desktop client must have an independent local Executor identity'
        )

        // Exercise the existing offline recovery on both signed-in desktop installations.
        await stopProcessGroup(cloud.remoteExecutor)
        await cloud.waitForDeviceStatus(CLOUD_DEVICE_ID, 'offline', cloud.remoteExecutorLogPath)
        await observeDevice(control, CLOUD_DEVICE_ID, '离线')
        await reloadMainWindow(control)
        assert.equal(await readPrimaryDevice(), CLOUD_DEVICE_ID)
        // The reloaded renderer discovers the offline account device after its control bridge is ready.
        await control.command('waitFor', testId('stand-in-instance-recovery'), {
          timeoutMs: CLOUD_ASSISTANT_READY_TIMEOUT_MS,
        })
        await bindStandInDevice(control, userId, localDevice, uiTimeoutMs, cloud)
        await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
        await control.command('waitFor', primaryConversation)
        await sendChat(control, primaryConversation, OFFLINE_SWITCH_PROMPT)
        await control.command('waitFor', primaryConversation, {
          text: OFFLINE_SWITCH_COMPLETE,
          timeoutMs: modelResponseTimeoutMs,
        })
        const offlineTurn = await verifyStandInDeviceTurn(
          (method, params) => rpc(control, method, params),
          primaryTaskId,
          OFFLINE_SWITCH_PROMPT,
          OFFLINE_SWITCH_COMPLETE,
          'Local Executor',
          modelResponseTimeoutMs
        )
        assert.equal(offlineTurn.threadId, localPrimaryThreadId)
        assert.equal(await readPrimaryDevice(), localDevice)

        // Return to the offline device before exercising the shared pending stop.
        await setPrimaryDevice(CLOUD_DEVICE_ID)
        await reloadMainWindow(control)
        // The control bridge reconnects before the restored assistant route mounts.
        await control.command(
          'clickWhenEnabled',
          `${testId('stand-in-instance-recovery')} ${testId('stand-in-open-device-management')}`,
          { timeoutMs: CLOUD_ASSISTANT_READY_TIMEOUT_MS }
        )
        await control.command('clickWhenEnabled', testId('stand-in-instance-stop'), {
          timeoutMs: uiTimeoutMs,
        })
        await control.command('clickWhenEnabled', testId('stand-in-instance-stop-confirm'))
        await control.command('waitFor', testId('stand-in-device-stopping'))
        await control.command('navigate', 'body', { value: '/stand-in' })
        await verifyOfflineStopAfterReload(control)
        const pending = (await readCloudAssistant()).assistant?.stopIntents?.find(
          intent => intent.deviceId === CLOUD_DEVICE_ID
        )
        assert.ok(pending?.requestId, 'The account must retain the offline stop request')
        assert.equal(await readPrimaryDevice(), CLOUD_DEVICE_ID)
        assert.equal(
          await control.command(
            'getElementCount',
            testId(`stand-in-instance-bind-0-${localDevice}`)
          ),
          '0',
          'Offline cancellation must not expose a legacy owner-zero binding'
        )
        await observeDevice(peerControl, CLOUD_DEVICE_ID, '离线', 'peer')
        await verifyOfflineStopAfterReload(peerControl)
        await cloud.restartCloudExecutor()
        await observeDevice(control, CLOUD_DEVICE_ID, '在线')
        await control.command('waitFor', testId('stand-in-instance-stopping'))
        await control.command(
          'waitFor',
          `${testId('stand-in-instance-stopping')} ${testId('stand-in-instance-retry-stop')}:not(:disabled)`,
          { timeoutMs: uiTimeoutMs }
        )
        await observeDevice(peerControl, CLOUD_DEVICE_ID, '在线', 'peer')
        await peerControl.command('waitFor', testId('stand-in-instance-stopping'))
        await peerControl.command(
          'clickWhenEnabled',
          `${testId('stand-in-instance-stopping')} ${testId('stand-in-instance-retry-stop')}`,
          { timeoutMs: uiTimeoutMs }
        )
        await peerControl.command('waitFor', testId('stand-in-instance-stopped'), {
          timeoutMs: uiTimeoutMs,
        })
        await reloadMainWindow(control)
        await control.command('waitFor', testId('stand-in-instance-stopped'))
        await until(
          async () => (await readCloudAssistant()).assistant,
          account =>
            Boolean(
              account && !account.stopIntents?.some(intent => intent.deviceId === CLOUD_DEVICE_ID)
            ),
          'Peer stop acknowledgement clears the account marker',
          uiTimeoutMs
        )
        await verifySavedLocalBinding(control, localDevice)

        // 1. Both clients signed into the same fixture account share the cloud @primary device and execute on remoteHome.
        await setPrimaryDevice(CLOUD_DEVICE_ID)
        await remoteRpc('runtime.stand_in.personal.lifecycle', {
          userId: userId,
          operation: 'start',
        })
        await Promise.all(
          [control, peerControl].map(async client => {
            await client.command('navigate', 'body', { value: '/stand-in' })
            await reloadMainWindow(client)
            // Shell readiness precedes account and remote assistant discovery on both clients.
            await client.command('clickWhenEnabled', testId('stand-in-primary-open'), {
              timeoutMs: CLOUD_ASSISTANT_READY_TIMEOUT_MS,
            })
            await client.command('waitFor', primaryConversation)
          })
        )
        await sendChat(peerControl, testId('stand-in-conversation'), PEER_CLOUD_PROMPT)
        await peerControl.command('waitFor', testId('stand-in-conversation'), {
          text: PEER_CLOUD_COMPLETE,
          timeoutMs: modelResponseTimeoutMs,
        })
        const cloudTurn = await verifyPeerCloudTurn(
          primaryTaskId,
          PEER_CLOUD_PROMPT,
          PEER_CLOUD_COMPLETE
        )
        assert.notEqual(
          cloudTurn.threadId,
          localPrimaryThreadId,
          'The cloud primary conversation must have a different native thread from the local primary'
        )
        await reloadMainWindow(control)
        // The shell can reconnect before the shared cloud assistant has been discovered.
        await control.command('clickWhenEnabled', testId('stand-in-primary-open'), {
          timeoutMs: CLOUD_ASSISTANT_READY_TIMEOUT_MS,
        })
        await control.command('waitFor', testId('stand-in-conversation'), {
          text: PEER_CLOUD_COMPLETE,
          timeoutMs: uiTimeoutMs,
        })

        const remoteCalendar = await remoteRpc('runtime.automations.create', {
          automation: {
            id: randomUUID(),
            version: 0,
            name: 'Remote primary calendar',
            prompt: 'Prepare the weekly summary',
            schedule: { type: 'cron', expression: '0 9 * * *' },
            enabled: false,
            taskPayload: { prompt: 'Prepare the weekly summary' },
            taskRequest: {
              standInCalendar: {},
              standInOwner: { userId, roleId: '@primary' },
            },
          },
        })
        try {
          await openStandInSettings(peerControl)
          await peerControl.command('clickWhenEnabled', testId('stand-in-primary-connections-open'))
          await openConnectionTypePicker(peerControl)
          await peerControl.command('clickWhenEnabled', testId('stand-in-time-connections'))
          await peerControl.command('waitFor', testId('stand-in-calendar-connection'), {
            text: 'Remote primary calendar',
            timeoutMs: uiTimeoutMs,
          })
          await peerControl.command('clickWhenEnabled', testId('stand-in-primary-cancel'))
        } finally {
          await remoteRpc('runtime.automations.delete', {
            automationId: remoteCalendar.automation.id,
          })
        }

        await reopenTeam()

        // 2. Stop confirmation race: opening stop confirm on client 1 while client 2 switches @primary to localDevice
        // must refuse stopping the newly selected device.
        const cloudProfileBefore = await remoteRpc('runtime.stand_in.personal.get', {
          userId: userId,
        })
        const localProfileBefore = await rpc(control, 'runtime.stand_in.personal.get', {
          userId: userId,
        })
        assert.equal(cloudProfileBefore.lifecycle, undefined)
        assert.equal(localProfileBefore.lifecycle, undefined)
        await control.command('navigate', 'body', { value: '/cloud-work' })
        await control.command('clickWhenEnabled', testId('stand-in-instance-stop'))
        await control.command('waitFor', testId('stand-in-instance-stop-confirm'))
        await setPrimaryDevice(localDevice)
        await control.command('clickWhenEnabled', testId('stand-in-instance-stop-confirm'))
        await control.command('waitFor', testId('stand-in-instance-stop-confirm'), {
          visible: false,
        })
        // Wait for the device controls to report the stale confirmation before changing surfaces.
        await control.command(
          'waitFor',
          '[data-testid="stand-in-device-controls"] [role="alert"]',
          { timeoutMs: uiTimeoutMs }
        )
        await control.command('navigate', 'body', { value: '/stand-in' })
        await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
        await openStandInSettings(control)
        await control.command('clickWhenEnabled', testId('stand-in-primary-execution-toggle'))
        await control.command('waitFor', testId('personal-assistant-execution-device'), {
          text: '当前设备',
          timeoutMs: uiTimeoutMs,
        })
        assert.deepEqual(
          (await remoteRpc('runtime.stand_in.personal.get', { userId: userId })).lifecycle,
          cloudProfileBefore.lifecycle,
          'Stale stop confirmation must not stop the cloud device after another client switched devices'
        )
        assert.deepEqual(
          (await rpc(control, 'runtime.stand_in.personal.get', { userId: userId })).lifecycle,
          localProfileBefore.lifecycle,
          'Stale stop confirmation must not stop the newly selected local device'
        )
        await closeStandInSettingsAfterBinding(control, uiTimeoutMs)

        // 3. While @primary points to client 1's private localDevice, client 2 (simultaneously signed in)
        // falls back cleanly to CLOUD_DEVICE_ID without overwriting cloud @primary and executes on CLOUD_DEVICE_ID.
        await reloadMainWindow(peerControl)
        await peerControl.command('clickWhenEnabled', testId('stand-in-primary-open'), {
          timeoutMs: CLOUD_ASSISTANT_READY_TIMEOUT_MS,
        })
        await peerControl.command('waitFor', testId('stand-in-conversation'), {
          text: PEER_CLOUD_COMPLETE,
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(
          await readPrimaryDevice(),
          localDevice,
          'Second client fallback must not overwrite client 1 private desktop primary setting'
        )
        await sendChat(peerControl, testId('stand-in-conversation'), PEER_FALLBACK_PROMPT)
        await peerControl.command('waitFor', testId('stand-in-conversation'), {
          text: PEER_FALLBACK_COMPLETE,
          timeoutMs: modelResponseTimeoutMs,
        })
        const fallbackTurn = await verifyPeerCloudTurn(
          primaryTaskId,
          PEER_FALLBACK_PROMPT,
          PEER_FALLBACK_COMPLETE
        )
        assert.notEqual(
          fallbackTurn.turnId,
          cloudTurn.turnId,
          'Fallback must execute a distinct cloud turn'
        )
        assert.equal(await readPrimaryDevice(), localDevice)
      } catch (error) {
        // The outer runner can only observe the primary window after peer teardown.
        const lastCommand = peerControl.commandHistory.at(-1)
        if (lastCommand && !lastCommand.actionSucceeded) {
          const failedAt = Date.now()
          const condition = failedWaitCondition(error, peerControl.commandHistory)
          const evidenceDir = join(resultDir, 'electron-logs', 'peer-desktop')
          await mkdir(evidenceDir, { recursive: true })
            .then(() => captureFailureFollowup(peerControl, evidenceDir, { condition, failedAt }))
            .catch(() => {})
        }
        throw error
      } finally {
        await stopPeerClient()
      }
    },
  }
}
