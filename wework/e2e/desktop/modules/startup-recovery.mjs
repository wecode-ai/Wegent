import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { resolveElectronBinary } from './electron-binary.mjs'
import { packagedResourcesRoot } from './workbench-schema-compatibility.mjs'
import { resolveElectronLaunchArguments } from './electron-launch-arguments.mjs'

// Run the production splash, preload, recovery service, and filesystem stores in
// isolated Electron processes. Each reset must really relaunch before verification.
export async function verifyStartupRecovery({ appBinary, resultDir, electronRoot }) {
  const root = join(resultDir, 'startup-recovery')
  await mkdir(root, { recursive: true })
  const input = {
    root,
    electronRoot: electronRoot ?? join(packagedResourcesRoot(appBinary), 'app.asar'),
  }
  const scriptPath = join(root, 'verify.cjs')
  await writeFile(
    scriptPath,
    `${publishStartupRecoveryEvidence.toString()}
  (${runRecoveryVerification.toString()})().catch(async error => {
    const input = JSON.parse(process.argv[2]);
    await publishStartupRecoveryEvidence(input.root, { error: error.stack });
    require('electron').app.exit(1);
  });`
  )
  const electronBinary = resolveElectronBinary()
  const environment = { ...process.env }
  delete environment.ELECTRON_RUN_AS_NODE
  const args = [scriptPath, JSON.stringify(input), 'runtime', ...resolveElectronLaunchArguments()]
  try {
    await promisify(execFile)(electronBinary, args, {
      env: environment,
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    })
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      let evidence
      try {
        const contents = await readFile(join(root, 'evidence.json'), 'utf8')
        await appendFile(
          join(resultDir, 'startup-reset-handoff.jsonl'),
          `${JSON.stringify({
            timestamp: Date.now(),
            pid: process.pid,
            event: 'read',
            bytes: Buffer.byteLength(contents),
          })}\n`,
          { mode: 0o600 }
        )
        evidence = JSON.parse(contents)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (evidence) {
        assert.equal(evidence.error, undefined, evidence.error)
        assert.equal(evidence.runtimeResetPreservesUserState, true)
        assert.equal(evidence.rendererRepairPreservesOriginal, true)
        assert.equal(evidence.userResetPreservesTasksAndSessions, true)
        assert.equal(evidence.realRelaunches, 3)
        assert.equal(evidence.failedCleanupRetried, true)
        await writeFile(
          join(resultDir, 'startup-reset-evidence.json'),
          `${JSON.stringify(evidence, null, 2)}\n`
        )
        for (const name of [
          'development-release-routing.json',
          'runtime-confirmation.png',
          'renderer-confirmation.png',
          'user-confirmation.png',
          'cleanup-failure.png',
          'recovery.log',
        ]) {
          await copyFile(join(root, name), join(resultDir, `startup-reset-${name}`))
        }
        return evidence
      }
      await delay(100)
    }
    assert.fail('Startup recovery did not finish its real Electron relaunches within 60 seconds')
  } catch (error) {
    await retainStartupRecoveryDiagnostics(root, resultDir)
    throw error
  }
}

async function retainStartupRecoveryDiagnostics(root, resultDir) {
  for (const name of [
    'development-release-routing.json',
    'evidence.json',
    'runtime-confirmation.png',
    'renderer-confirmation.png',
    'user-confirmation.png',
    'cleanup-failure.png',
    'recovery.log',
  ]) {
    try {
      await copyFile(join(root, name), join(resultDir, `startup-reset-${name}`))
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.warn(`Could not retain startup recovery diagnostic ${name}: ${error.code}`)
      }
    }
  }
}

// Serialized into the child script so success and error evidence share one
// publication boundary across the real Electron relaunches.
async function publishStartupRecoveryEvidence(root, evidence) {
  const fs = require('node:fs/promises')
  const path = require('node:path')
  const target = path.join(root, 'evidence.json')
  const temporary = `${target}.${process.pid}.tmp`
  const contents = JSON.stringify(evidence)
  const record = event =>
    fs.appendFile(
      path.join(path.dirname(root), 'startup-reset-handoff.jsonl'),
      `${JSON.stringify({
        timestamp: Date.now(),
        pid: process.pid,
        phase: process.argv[3],
        event,
        bytes: Buffer.byteLength(contents),
      })}\n`,
      { mode: 0o600 }
    )
  try {
    await record('write-started')
    await fs.writeFile(temporary, contents, { mode: 0o600 })
    await record('write-completed')
    await fs.rename(temporary, target)
    await record('published')
  } finally {
    await fs.rm(temporary, { force: true })
  }
}

async function runRecoveryVerification() {
  const assert = require('node:assert/strict')
  const fs = require('node:fs/promises')
  const path = require('node:path')
  const { pathToFileURL } = require('node:url')
  const { app, BrowserWindow, ipcMain, session } = require('electron')
  const input = JSON.parse(process.argv[2])
  const phase = process.argv[3]
  const root = input.root
  const dataDirectory = path.join(root, 'user-data')
  const paths = {
    dataDirectory,
    codexHome: path.join(root, 'codex'),
    claudeHome: path.join(root, 'claude'),
    capabilitiesHome: path.join(root, 'capabilities'),
  }
  const profile = path.join(dataDirectory, 'dsh-core/profiles/wework-core')
  const pluginPath = path.join(profile, 'node_modules/recovery-user-plugin/index.js')
  const sessionPath = path.join(paths.codexHome, 'sessions/task.jsonl')
  const taskPath = path.join(root, 'data/tasks.sqlite')
  const projectPath = path.join(root, 'workspace/project/index.ts')
  const manifestPath = path.join(paths.capabilitiesHome, 'manifest-v2.json')
  const rendererStatePath = path.join(dataDirectory, 'renderer-local-storage.json')
  const rendererOriginsPath = path.join(dataDirectory, 'renderer-local-storage-origins.json')
  const rendererOrigins = '{"version":1,"origins":["http://127.0.0.1:4101"]}'
  const corruptRendererState = '{"version":1,"entries":'
  const runtimeMarker = path.join(dataDirectory, 'managed-components', 'repair-marker')
  const userState = {
    version: 1,
    entries: { auth_token: 'synthetic-token', 'wework.workspaceTabs.v3:user': 'layout' },
  }
  const put = async (file, value) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, value)
  }
  if (phase === 'runtime') {
    await put(path.join(profile, '.wework-runtime.json'), 'broken stamp')
    await put(path.join(profile, 'node_modules/@wegent/dsh-app-wework/index.js'), 'broken built-in')
    await put(
      path.join(profile, 'package.json'),
      JSON.stringify({ dependencies: { 'recovery-user-plugin': '1.0' } })
    )
    await put(pluginPath, 'user plugin')
    await put(sessionPath, 'saved conversation')
    await put(projectPath, 'project source')
    await put(
      manifestPath,
      JSON.stringify({ version: 2, skills: { skill: {} }, plugins: { plugin: {} } })
    )
    await put(rendererStatePath, JSON.stringify(userState))
    await put(rendererOriginsPath, rendererOrigins)
    await put(path.join(dataDirectory, 'app-preferences.json'), JSON.stringify({ theme: 'dark' }))
    await put(path.join(dataDirectory, 'cloud-credentials.json'), 'synthetic credentials')
    await put(path.join(paths.codexHome, 'plugins/installed.json'), 'installed plugin')
    await fs.mkdir(path.dirname(taskPath), { recursive: true })
    const { DatabaseSync } = require('node:sqlite')
    const database = new DatabaseSync(taskPath)
    database.exec(
      "CREATE TABLE tasks(id TEXT PRIMARY KEY, title TEXT); INSERT INTO tasks VALUES('saved-task', 'Retained task')"
    )
    database.close()
  }
  app.setPath('userData', dataDirectory)
  await app.whenReady()
  const metadata = JSON.parse(
    await fs.readFile(path.join(input.electronRoot, 'package.json'), 'utf8')
  )
  const dist = path.join(input.electronRoot, path.dirname(metadata.main))
  if (phase === 'runtime') {
    const keys = ['ELECTRON_FORCE_IS_PACKAGED', 'WEWORK_APP_HOT_RELOAD', 'WEWORK_USER_DATA_DIR']
    const previous = keys.map(key => process.env[key])
    try {
      // Exercise Electron's native packaged getter as with a renamed development binary.
      process.env.ELECTRON_FORCE_IS_PACKAGED = '1'
      process.env.WEWORK_APP_HOT_RELOAD = '1'
      process.env.WEWORK_USER_DATA_DIR = dataDirectory
      assert.equal(app.isPackaged, true)
      await assert.rejects(
        fs.access(
          path.join(
            process.resourcesPath,
            process.platform === 'win32' ? 'wework-launcher.exe' : 'wework-launcher'
          )
        ),
        { code: 'ENOENT' }
      )
      const { routeRelease } = await import(
        pathToFileURL(path.join(dist, 'release-bootstrap.js')).href
      )
      const startMain = await routeRelease(
        metadata,
        () => [],
        error => {
          throw error
        }
      )
      assert.equal(startMain, true, 'Development startup must enter the main application')
      await assert.rejects(fs.stat(path.join(dataDirectory, 'releases')), { code: 'ENOENT' })
      await fs.writeFile(
        path.join(root, 'development-release-routing.json'),
        JSON.stringify({ electronReportsPackaged: app.isPackaged, startMain })
      )
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key]
        else process.env[key] = previous[index]
      })
    }
  }
  const load = name => import(pathToFileURL(path.join(dist, 'host', name + '.js')).href)
  const { StartupRecoveryService, assertStartupRecoverySender } = await load('startup-recovery')
  const { clearStartupRuntimeFiles, clearStartupUserFiles } = await load('startup-recovery-files')
  const { RendererStorageStore } = await load('renderer-storage-store')
  const rendererStorage = new RendererStorageStore(dataDirectory)
  const { PreferencesStore } = await load('preferences-store')
  const { CloudCredentialService } = await load('cloud-credential-service')
  const assertRetained = async () => {
    assert.equal(await fs.readFile(sessionPath, 'utf8'), 'saved conversation')
    assert.equal(await fs.readFile(projectPath, 'utf8'), 'project source')
    const { DatabaseSync } = require('node:sqlite')
    const database = new DatabaseSync(taskPath)
    assert.equal(
      database.prepare('SELECT title FROM tasks WHERE id = ?').get('saved-task').title,
      'Retained task'
    )
    database.close()
  }
  if (phase !== 'runtime') {
    await assertRetained()
    await assert.rejects(fs.stat(path.join(profile, '.wework-runtime.json')), { code: 'ENOENT' })
    await assert.rejects(
      fs.stat(path.join(profile, 'node_modules/@wegent/dsh-app-wework/index.js')),
      { code: 'ENOENT' }
    )
  }
  if (phase === 'renderer' || phase === 'user') {
    assert.equal(await fs.readFile(pluginPath, 'utf8'), 'user plugin')
    assert.equal(
      JSON.parse(await fs.readFile(path.join(dataDirectory, 'app-preferences.json'), 'utf8')).theme,
      'dark'
    )
    assert.equal(
      await fs.readFile(path.join(dataDirectory, 'cloud-credentials.json'), 'utf8'),
      'synthetic credentials'
    )
  }
  if (phase === 'renderer') {
    assert.deepEqual(JSON.parse(await fs.readFile(rendererStatePath, 'utf8')), userState)
    await put(rendererStatePath, corruptRendererState)
    await put(runtimeMarker, 'retain runtime when repairing renderer state')
  }
  if (phase === 'user') {
    await rendererStorage.validate()
    assert.deepEqual(await rendererStorage.read(), {})
    const backups = (await fs.readdir(dataDirectory)).filter(file =>
      file.startsWith('renderer-local-storage.json.corrupt-')
    )
    assert.equal(backups.length, 1)
    assert.equal(
      await fs.readFile(path.join(dataDirectory, backups[0]), 'utf8'),
      corruptRendererState
    )
    assert.equal(await fs.readFile(rendererOriginsPath, 'utf8'), rendererOrigins)
    assert.equal(
      await fs.readFile(runtimeMarker, 'utf8'),
      'retain runtime when repairing renderer state'
    )
    await put(rendererStatePath, JSON.stringify(userState))
    // A directory in place of the preferences file produces a real filesystem
    // error on both Windows and Unix, without mocking a recovery dependency.
    await fs.rm(path.join(dataDirectory, 'app-preferences.json'))
    await fs.mkdir(path.join(dataDirectory, 'app-preferences.json'))
  }
  if (phase === 'verify') {
    assert.deepEqual(JSON.parse(await fs.readFile(rendererStatePath, 'utf8')), {
      version: 1,
      entries: {},
    })
    for (const file of [
      pluginPath,
      path.join(dataDirectory, 'app-preferences.json'),
      path.join(paths.codexHome, 'plugins/installed.json'),
    ]) {
      await assert.rejects(fs.stat(file), { code: 'ENOENT' })
    }
    assert.equal(
      await fs.readFile(path.join(dataDirectory, 'cloud-credentials.json'), 'utf8'),
      'synthetic credentials',
      'Resetting the current release must preserve independent legacy credentials'
    )
    assert.deepEqual(
      JSON.parse(
        await fs.readFile(
          path.join(dataDirectory, 'protected-credentials/cloud-credentials.json'),
          'utf8'
        )
      ),
      { version: 3, ciphertext: null },
      'The native empty marker must prevent legacy credentials from being imported again'
    )
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
    assert.deepEqual(manifest.plugins, {})
    assert.deepEqual(manifest.skills, { skill: {} })
    await publishStartupRecoveryEvidence(root, {
      runtimeResetPreservesUserState: true,
      rendererRepairPreservesOriginal: true,
      userResetPreservesTasksAndSessions: true,
      realRelaunches: 3,
      failedCleanupRetried: true,
    })
    app.exit(0)
    return
  }
  const splash = new BrowserWindow({
    show: false,
    width: 720,
    height: 600,
    webPreferences: {
      preload: path.join(dist, 'startup-splash-preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
    },
  })
  const recovery = new StartupRecoveryService({
    rendererStorage,
    preferences: new PreferencesStore(dataDirectory),
    cloudCredentials: new CloudCredentialService(dataDirectory),
    prepareCleanup: async () => {},
    clearRuntimeFiles: () => clearStartupRuntimeFiles(dataDirectory),
    clearUserFiles: () => clearStartupUserFiles(paths),
    clearCache: () => session.defaultSession.clearCache(),
    clearAppStorage: () =>
      session.defaultSession.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] }),
    clearUserStorage: () =>
      session.defaultSession.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb'] }),
    disablePlugin: async () => {
      throw new Error('No failed plugin was selected')
    },
    log: (step, status) =>
      require('node:fs').appendFileSync(
        path.join(root, 'recovery.log'),
        step + ': ' + status + '\n'
      ),
    relaunch: () =>
      app.relaunch({
        args: [
          process.argv[1],
          process.argv[2],
          { runtime: 'renderer', renderer: 'user', user: 'verify' }[phase],
          ...process.argv.slice(4),
        ],
      }),
    shutdown: () => app.exit(0),
  })
  const startupFailure =
    phase === 'renderer' ? await rendererStorage.validate().catch(cause => cause) : null
  for (const [channel, action] of [
    ['recover-workbench', () => recovery.repairStartup(startupFailure)],
    ['reset-app-state', () => recovery.run('app-state')],
  ]) {
    ipcMain.handle('startup-recovery:' + channel, event => {
      assertStartupRecoverySender(event.sender.id, splash.webContents.id)
      return action()
    })
  }
  await splash.loadFile(path.join(dist, 'shell/startup-splash/index.html'))
  splash.showInactive()
  const failure = {}
  if (phase === 'renderer') {
    assert.equal(rendererStorage.canRepairStartup(startupFailure), true)
    failure.dataFile = startupFailure.path
    failure.canRepairData = true
  }
  await splash.webContents.executeJavaScript(
    `window.dispatchEvent(new CustomEvent('wework-startup-error', { detail: ${JSON.stringify(failure)} }))`
  )
  const button = phase === 'user' ? 'startup-reset-options-button' : 'startup-recover-button'
  await splash.webContents.executeJavaScript(
    `document.querySelector('[data-testid="${button}"]').click()`
  )
  const description = await splash.webContents.executeJavaScript(
    "document.querySelector('#startup-confirmation-description').textContent"
  )
  const confirmation = {
    runtime: /plugins.*preserved|插件.*保留/,
    renderer: /renderer-local-storage\.json.*\.corrupt-/,
    user: /removes installed plugins|移除已安装插件/,
  }
  assert.match(description, confirmation[phase])
  // The initial progress screen can already be opaque. Allow the requested
  // confirmation state to paint before capturing the window.
  async function captureConfirmation(filename, failed) {
    const painted = await splash.webContents.executeJavaScript(`
      new Promise(resolve => {
        const timeout = setTimeout(() => {
          cancelAnimationFrame(pending)
          resolve(false)
        }, 10000)
        const button = document.querySelector('#startup-confirmation-submit')
        const error = document.querySelector('#startup-action-error')
        const ready = () =>
          getComputedStyle(document.querySelector('.splash')).opacity === '1' &&
          button.checkVisibility() && !button.disabled &&
          error.checkVisibility() === ${failed}
        let visible = false
        function frame() {
          const current = ready()
          if (visible && current) {
            clearTimeout(timeout)
            resolve(true)
            return
          }
          visible = current
          pending = requestAnimationFrame(frame)
        }
        let pending = requestAnimationFrame(frame)
      })
    `)
    assert.ok(painted, `Startup recovery did not show ${filename}`)
    await fs.writeFile(path.join(root, filename), (await splash.webContents.capturePage()).toPNG())
  }
  const submit = () =>
    splash.webContents.executeJavaScript(
      "document.querySelector('#startup-confirmation-submit').click()"
    )
  await captureConfirmation(phase + '-confirmation.png', false)
  await submit()
  if (phase === 'user') {
    await captureConfirmation('cleanup-failure.png', true)
    await fs.rm(path.join(dataDirectory, 'app-preferences.json'), { recursive: true })
    await put(path.join(dataDirectory, 'app-preferences.json'), '{}')
    await submit()
  }
  setTimeout(() => {
    throw new Error('The splash recovery action did not relaunch Electron')
  }, 10_000)
}
