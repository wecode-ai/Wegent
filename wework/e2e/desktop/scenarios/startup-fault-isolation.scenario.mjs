import { verifyStartupRecovery } from '../modules/startup-recovery.mjs'
import assert from 'node:assert/strict'
import { verifyStartupDatabaseLock } from '../modules/startup-database-lock.mjs'
import { verifyStartupSqliteMigration } from '../modules/startup-sqlite-migration.mjs'
import { access, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  seedInstalledRelease,
  verifyStartupFaultIsolation,
} from '../modules/startup-fault-isolation.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'
import { waitForClosedStartupSplash } from '../modules/native-window-state.mjs'
import { waitForSnapshot } from '../modules/conversation-layout.mjs'
import { createStartupLiveWriter } from '../modules/startup-live-writer.mjs'
import { inspectRunningApp, readInspectorEndpoint } from '../modules/inspect-before-start.mjs'

async function reloadWorkbench(control, timeoutMs) {
  const before = control.readyCount
  await control.command('reloadApp', 'body')
  await control.awaitReadyAfter(before, timeoutMs)
  await control.command('waitFor', '[data-testid="app-shell"]', { timeoutMs })
}

async function verifyInitialStorageWriteFailure({ control, data, pid, resultDir, timeoutMs }) {
  const path = join(data, 'renderer-local-storage.json')
  const original = await readFile(path)
  const marker = 'wework.e2e.initialPersistence'
  const backup = `${path}.startup-original`
  const blocked = `${path}.${pid}.tmp`
  let ownsObstruction = false
  try {
    // Seed through the active renderer so an in-flight host write cannot replace it.
    await control.command('setLocalStorageItem', 'body', {
      value: JSON.stringify({ key: marker, value: 'preserved' }),
    })
    await control.command('flushRendererStorage', 'body')
    assert.equal(JSON.parse(await readFile(path, 'utf8')).entries[marker], 'preserved')
    await reloadWorkbench(control, timeoutMs)
    await control.command('flushRendererStorage', 'body')
    // Acquire the path after any already-open atomic write releases its temporary file.
    await waitForValue(
      async () => {
        try {
          await mkdir(blocked)
          ownsObstruction = true
          return true
        } catch (error) {
          if (error.code === 'EEXIST') return false
          throw error
        }
      },
      Boolean,
      'The active renderer-storage write did not release its temporary file',
      timeoutMs
    )
    await rename(path, backup)
    const preserved = await readFile(backup, 'utf8')
    assert.equal(JSON.parse(preserved).entries[marker], 'preserved')
    await reloadWorkbench(control, timeoutMs)
    await assert.rejects(access(path), { code: 'ENOENT' })
    assert.ok(
      (await readFile(backup, 'utf8')) === preserved,
      'Startup changed the preserved browser-state snapshot'
    )

    await rm(blocked, { recursive: true })
    ownsObstruction = false
    await reloadWorkbench(control, timeoutMs)
    assert.equal(JSON.parse(await readFile(path, 'utf8')).entries[marker], 'preserved')
    await writeFile(
      join(resultDir, 'startup-first-write-result.json'),
      JSON.stringify({ workbenchAvailable: true, seedPreserved: true, persistenceRepaired: true })
    )
  } finally {
    if (ownsObstruction) await rm(blocked, { recursive: true, force: true })
    await writeFile(path, original)
    await rm(backup, { force: true })
  }
}

async function readStartupRecoveryState({ inspectorPort, appPid, expectedFile }) {
  const rendererScript = `(() => {
    const recovery = document.querySelector('#startup-recovery')
    const detail = document.querySelector('#startup-failure-detail')?.textContent ?? ''
    const title = document.querySelector('#startup-failure-title')?.textContent ?? ''
    const retry = document.querySelector('[data-testid="startup-retry-button"]')
    const copy = document.querySelector('[data-testid="startup-copy-diagnostics-button"]')
    const recover = document.querySelector('[data-testid="startup-recover-button"]')
    return {
      recoveryVisible: Boolean(recovery && !recovery.hidden),
      title,
      detail,
      detailIncludesFile: detail.includes(${JSON.stringify(expectedFile)}),
      retryOperable: Boolean(retry && !retry.hidden && !retry.disabled),
      copyOperable: Boolean(copy && !copy.hidden && !copy.disabled),
      recoverVisible: Boolean(recover && !recover.hidden && !recover.disabled),
    }
  })()`
  return inspectRunningApp(
    inspectorPort,
    appPid,
    `
      (async () => {
        const require = process.getBuiltinModule('module').createRequire(process.execPath)
        const { BrowserWindow } = require('electron')
        if (!BrowserWindow) {
          return { windowFound: false, visible: false, recoveryVisible: false }
        }
        const splash = BrowserWindow.getAllWindows().find(window =>
          !window.isDestroyed() && window.webContents.getURL().includes('startup-splash/index.html')
        )
        if (!splash || splash.webContents.isLoading()) {
          return { windowFound: Boolean(splash), visible: false, recoveryVisible: false }
        }
        const state = await splash.webContents.executeJavaScript(${JSON.stringify(rendererScript)})
        return { windowFound: true, visible: splash.isVisible(), ...state }
      })()
    `
  )
}

export async function verifyStartupRecoveryWindow({
  inspectorPort,
  appPid,
  expectedFile,
  canRepairData,
  timeoutMs,
}) {
  assert.ok(Number.isInteger(inspectorPort) && inspectorPort > 0, 'Missing app inspector port')
  assert.ok(Number.isInteger(appPid) && appPid > 0, 'Missing app process id')
  const state = await waitForValue(
    () => readStartupRecoveryState({ inspectorPort, appPid, expectedFile }),
    snapshot =>
      Boolean(snapshot?.visible) &&
      snapshot.recoveryVisible === true &&
      snapshot.detailIncludesFile === true &&
      snapshot.retryOperable === true &&
      snapshot.copyOperable === true,
    `The startup recovery window did not become visible and operable for ${expectedFile}`,
    timeoutMs
  )
  const interactionScript = canRepairData
    ? `(() => {
        const recover = document.querySelector('[data-testid="startup-recover-button"]')
        recover.click()
        const dialog = document.querySelector('#startup-confirmation')
        const description = document.querySelector('#startup-confirmation-description')?.textContent ?? ''
        const submit = document.querySelector('[data-testid="startup-confirmation-submit-button"]')
        const cancel = document.querySelector('[data-testid="startup-confirmation-cancel-button"]')
        const opened = Boolean(
          dialog &&
          !dialog.hidden &&
          document.documentElement.dataset.confirmationVisible === 'true' &&
          submit && !submit.hidden && !submit.disabled &&
          cancel && !cancel.hidden && !cancel.disabled
        )
        cancel.click()
        const closed = Boolean(dialog && dialog.hidden && !document.documentElement.dataset.confirmationVisible)
        return { kind: 'repair-confirmation', opened, closed, description }
      })()`
    : `(async () => {
        const copy = document.querySelector('[data-testid="startup-copy-diagnostics-button"]')
        copy.click()
        const toast = document.querySelector('#startup-toast')
        const end = Date.now() + 3000
        while (Date.now() < end && (!toast || toast.hidden || !toast.textContent.trim())) {
          await new Promise(resolve => setTimeout(resolve, 25))
        }
        return {
          kind: 'copy-diagnostics',
          toastVisible: Boolean(toast && !toast.hidden && toast.textContent.trim().length > 0),
        }
      })()`
  const interaction = await inspectRunningApp(
    inspectorPort,
    appPid,
    `
      (async () => {
        const require = process.getBuiltinModule('module').createRequire(process.execPath)
        const { BrowserWindow } = require('electron')
        const splash = BrowserWindow.getAllWindows().find(window =>
          !window.isDestroyed() && window.webContents.getURL().includes('startup-splash/index.html')
        )
        if (!splash) throw new Error('Startup splash window disappeared before interaction')
        return splash.webContents.executeJavaScript(${JSON.stringify(interactionScript)})
      })()
    `
  )
  return { ...state, interaction }
}

export async function createDesktopScenario({
  resultDir,
  executorHome,
  workspacePath,
  electronUserDataDirectory,
  workbenchReadyTimeoutMs,
}) {
  let appBinary
  let environment
  let replacement
  let appPid
  let inspectorPort
  let restartDesktopApp
  const liveWriter = createStartupLiveWriter({ resultDir, timeoutMs: workbenchReadyTimeoutMs })
  const preferences = join(electronUserDataDirectory, 'app-preferences.json')
  const preferencesBackup = `${preferences}.startup-original`
  const metadata = JSON.parse(
    await readFile(new URL('../../../electron/package.json', import.meta.url), 'utf8')
  )
  return {
    electronLaunchArguments: ['--inspect=127.0.0.1:0'],
    appEnvironment: {
      WEWORK_E2E_BACKGROUND_WINDOW: '0',
      WEWORK_E2E_SUPPRESS_STARTUP_NOTICES: '1',
    },
    setRestartDesktopApp(restart) {
      restartDesktopApp = restart
    },
    async appProcessStarted(child) {
      appPid = child.pid
      inspectorPort = Number(new URL(await readInspectorEndpoint(child)).port)
    },
    async prepareApp(input) {
      appBinary = input.appBinary
      environment = input.appEnvironment
      await liveWriter.prepareApp(input)
      // A real unreadable settings path must not authorize credential changes or hide the UI.
      await rename(preferences, preferencesBackup)
      await mkdir(preferences)
    },
    async verify(control) {
      await liveWriter.verify(control)
      await control.command('waitFor', '[data-testid="app-shell"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await waitForClosedStartupSplash(control)
      const windowState = JSON.parse(await control.command('getNativeWindowState', 'body'))
      assert.equal(windowState.visible, true, 'Unreadable preferences left the workbench hidden')
      await control.command('waitFor', '[data-testid="telemetry-consent-retry"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await rm(preferences, { recursive: true })
      await rename(preferencesBackup, preferences)
      await control.command('clickWhenEnabled', '[data-testid="telemetry-consent-retry"]')
      await waitForSnapshot(
        control,
        snapshot => !snapshot.testIds.includes('telemetry-consent-retry'),
        'Retry did not persist the consent choice after settings were repaired',
        workbenchReadyTimeoutMs
      )
      const repairedPreferences = JSON.parse(await control.command('getAppPreferences', 'body'))
      assert.equal(repairedPreferences.telemetryConsentAsked, true)
      assert.equal(repairedPreferences.telemetryEnabled, false)
      await writeFile(
        join(resultDir, 'startup-preferences-unavailable-result.json'),
        JSON.stringify({ workbenchVisible: true, startupSplashClosed: true })
      )
      await verifyStartupRecovery({ appBinary, resultDir })
      await verifyStartupDatabaseLock({
        control,
        executorHome,
        workspacePath,
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await verifyStartupFaultIsolation({
        appBinary,
        environment,
        resultDir,
        version: metadata.version,
      })
      const origins = join(electronUserDataDirectory, 'renderer-local-storage-origins.json')
      const originsBackup = `${origins}.startup-original`
      let originsPreserved
      try {
        await restartDesktopApp({
          async afterStop() {
            originsPreserved = await readFile(origins)
            await rename(origins, originsBackup)
            await mkdir(origins)
          },
          expectStartupFailure: origins,
        })
        const originRecovery = await verifyStartupRecoveryWindow({
          inspectorPort,
          appPid,
          expectedFile: origins,
          canRepairData: false,
          timeoutMs: workbenchReadyTimeoutMs,
        })
        assert.equal(originRecovery.visible, true)
        assert.equal(originRecovery.recoveryVisible, true)
        assert.equal(originRecovery.detailIncludesFile, true)
        assert.equal(originRecovery.retryOperable, true)
        assert.equal(originRecovery.recoverVisible, false)
        assert.equal(originRecovery.interaction?.toastVisible, true)
        assert.deepEqual(await readFile(originsBackup), originsPreserved)
        await writeFile(
          join(resultDir, 'startup-origin-history-result.json'),
          JSON.stringify({
            startupRecoveryVisible: originRecovery.visible,
            recoveryEvidence: originRecovery,
            originalHistoryPreserved: true,
          })
        )
      } finally {
        if (originsPreserved) {
          await restartDesktopApp(async () => {
            await rm(origins, { recursive: true })
            await rename(originsBackup, origins)
          })
        }
      }
      const durableState = join(electronUserDataDirectory, 'renderer-local-storage.json')
      let original
      const damaged = '{damaged-durable-state'
      try {
        // Inject damage only after all host writers stop, as for a damaged file on launch.
        await restartDesktopApp({
          async afterStop() {
            original = await readFile(durableState)
            await writeFile(durableState, damaged)
          },
          expectStartupFailure: durableState,
        })
        const durableRecovery = await verifyStartupRecoveryWindow({
          inspectorPort,
          appPid,
          expectedFile: durableState,
          canRepairData: true,
          timeoutMs: workbenchReadyTimeoutMs,
        })
        assert.equal(durableRecovery.visible, true)
        assert.equal(durableRecovery.recoveryVisible, true)
        assert.equal(durableRecovery.detailIncludesFile, true)
        assert.equal(durableRecovery.retryOperable, true)
        assert.equal(durableRecovery.recoverVisible, true)
        assert.equal(durableRecovery.interaction?.opened, true)
        assert.equal(durableRecovery.interaction?.closed, true)
        assert.match(
          durableRecovery.interaction?.description ?? '',
          /renderer-local-storage\.json.*\.corrupt-/
        )
        assert.equal(
          await readFile(durableState, 'utf8'),
          damaged,
          'Opening the recovery screen replaced damaged user data'
        )
        await writeFile(
          join(resultDir, 'startup-read-only-result.json'),
          JSON.stringify({
            startupRecoveryVisible: durableRecovery.visible,
            recoveryEvidence: durableRecovery,
            originalDataPreserved: true,
          })
        )
      } finally {
        if (original) {
          await restartDesktopApp(() => writeFile(durableState, original))
        }
      }
      assert.ok(Number.isInteger(appPid) && appPid > 0)
      await verifyInitialStorageWriteFailure({
        control,
        data: electronUserDataDirectory,
        pid: appPid,
        resultDir,
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await verifyStartupSqliteMigration({
        control,
        electronUserDataDirectory,
        executorHome,
        executorPath: environment.WEWORK_EXECUTOR_PATH,
        workspacePath,
        resultDir,
        restartDesktopApp,
        getInspectorPort: () => inspectorPort,
        getAppPid: () => appPid,
        timeoutMs: workbenchReadyTimeoutMs,
      })
      // Selection routes later Windows launches through the native supervisor.
      // Verify manual replacement after the storage cases finish their restarts.
      if (process.platform === 'win32') {
        assert.equal(environment.WEWORK_RELEASE_SUPERVISED || '', '')
        await restartDesktopApp(async () => {
          replacement = await seedInstalledRelease({
            data: electronUserDataDirectory,
            appBinary,
            version: '0.0.0',
            id: 'installed-before-manual-replacement',
          })
        })
      }
      if (replacement) {
        const current = await waitForValue(
          async () => {
            const id = (await readFile(join(replacement.releases, 'active'), 'utf8')).trim()
            return JSON.parse(
              await readFile(join(replacement.releases, 'slots', id, 'release.json'), 'utf8')
            )
          },
          release => release.version === metadata.version,
          'The manually replaced host did not reconcile its actual installed release',
          workbenchReadyTimeoutMs
        )
        assert.equal(current.executable, appBinary)
        assert.equal(current.retainedRelease, replacement.descriptor.id)
        assert.equal(
          current.profileRoot,
          await realpath(join(electronUserDataDirectory, 'dsh-core', 'profiles', 'wework-core'))
        )
        assert.equal(await readFile(replacement.descriptorPath, 'utf8'), replacement.original)
        const prepared = JSON.parse(
          await readFile(join(replacement.releases, 'slots', current.id, 'prepared.json'), 'utf8')
        )
        assert.ok(prepared.components.executor)
        assert.ok(prepared.components.codex)
        for (const [id, path] of Object.entries(prepared.components)) {
          if (id !== 'contentSha256' && id !== 'dwsSource') await access(path)
        }
        await writeFile(
          join(resultDir, 'manual-install-reconciliation.json'),
          JSON.stringify({ current, prepared })
        )
      }
    },
    cleanup: () => liveWriter.cleanup(),
  }
}
