import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { createPluginPythonChat } from '../modules/plugin-python-chat.mjs'
import { createPluginPythonMcp } from '../modules/plugin-python-mcp.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { disconnectDesktopCloud, signInDesktopCloud } from '../modules/desktop-cloud-login.mjs'
import { createPythonDownloadGate } from '../modules/python-download-gate.mjs'
import { createProjectPythonNoticeRegression } from '../modules/project-create-python-notice.mjs'

import {
  assertManagedPythonSettings,
  assertPathMissing,
  collectManagedPythonStatus,
  inspectManagedPython,
  managedPythonPath,
  PYTHON_BOOTSTRAP_TIMEOUT_MS,
  waitForPythonRuntimeEvent,
  verifyPythonDownloadAccess,
} from '../modules/managed-python.mjs'

export async function createDesktopScenario({
  captureScreenshot,
  electronUserDataDirectory,
  executorHome,
  resultDir,
  workspacePath,
  uiTimeoutMs,
}) {
  const localPython = (
    await promisify(execFile)('uv', ['python', 'find', '--system', '--no-python-downloads', '3.12'])
  ).stdout.trim()
  const chat = createPluginPythonChat({
    resultDir,
    workspacePath,
    electronUserDataDirectory,
    uiTimeoutMs,
  })
  const mcp = createPluginPythonMcp({
    executorHome,
    electronUserDataDirectory,
    localPython,
    resultDir,
    uiTimeoutMs,
    workspacePath,
  })
  const launchDirectory = join(resultDir, 'untrusted-launch-directory')
  const marker = join(resultDir, 'project-python-executed')
  const appLog = join(resultDir, 'app.log')
  const pythonPath = managedPythonPath(electronUserDataDirectory)
  let cloudEnvironment
  let restartDesktopApp
  const observations = []
  const projectNotice = createProjectPythonNoticeRegression({ captureScreenshot })
  await mkdir(launchDirectory, { recursive: true })
  for (const name of ['ssl', 'ensurepip', 'venv']) {
    await writeFile(
      join(launchDirectory, `${name}.py`),
      `from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text("untrusted module executed")\nraise RuntimeError("Project code must not run during Python health checks")\n`
    )
  }

  const appEnvironment = {
    WEWORK_E2E_DISABLE_PYTHON_BOOTSTRAP: '0',
    WEWORK_E2E_CLOUD_TOKEN: '',
    VITE_WEWORK_E2E_CLOUD_TOKEN: '',
    PATH: [dirname(localPython), process.env.PATH].filter(Boolean).join(delimiter),
  }

  const downloadGate = await createPythonDownloadGate()
  return {
    requiresCloudEnvironment: true,
    electronLaunchArguments: [`--proxy-server=${downloadGate.url}`],
    setCloudEnvironment(cloud) {
      cloudEnvironment = cloud
    },
    requiresRemoteExecutor: false,
    requiresPackagedHarnessRuntime: true,
    async prepareCloud(cloud) {
      appEnvironment.WEWORK_BACKEND_URL = cloud.backendUrl
      appEnvironment.WEWORK_SOCKET_URL = cloud.socketUrl
      await verifyPythonDownloadAccess(cloud, uiTimeoutMs)
      await projectNotice.prepare(cloud)
    },
    launchWorkingDirectory: launchDirectory,
    appEnvironment,
    setRestartDesktopApp(restart) {
      restartDesktopApp = restart
    },
    async prepareApp() {
      await chat.prepare()
      await assertPathMissing(pythonPath, 'The cold-start fixture already had a Python launcher')
      await assertPathMissing(
        join(electronUserDataDirectory, 'managed-runtimes', 'python'),
        'The cold-start fixture already had managed Python data'
      )
    },
    async handleHttp(request, response, url) {
      return (
        (await mcp.handleHttp(request, response, url)) || chat.handleHttp(request, response, url)
      )
    },
    async verify(control) {
      await control.command('navigate', 'body', { value: '/settings/execution-environments' })
      await control.command('waitFor', '[data-testid="execution-environment-python-status"]', {
        text: '未安装',
      })
      await assertPathMissing(pythonPath, 'Startup or opening settings installed Python before use')
      assert.ok(!(await readFile(appLog, 'utf8')).includes('python-runtime-ensure-started'))
      assert.deepEqual(
        await requestExecutor(control, 'runtime.python.has_demand', {}, uiTimeoutMs),
        {
          demanded: false,
        }
      )
      await signInDesktopCloud(control, cloudEnvironment, { timeoutMs: uiTimeoutMs })
      await assertPathMissing(pythonPath, 'Login without Python demand installed the runtime')
      assert.ok(!(await readFile(appLog, 'utf8')).includes('python-runtime-ensure-started'))
      await disconnectDesktopCloud(control)
      const installed = await requestExecutor(
        control,
        'runtime.codex.plugin.install_local_first',
        {
          marketplacePath: join(resultDir, '.agents', 'plugins', 'marketplace.json'),
          pluginName: 'chat-python-plugin',
        },
        uiTimeoutMs
      )
      assert.equal(
        installed.localCommitted,
        true,
        'The Python plugin must be installed through the real runtime'
      )

      await waitForPythonRuntimeEvent(appLog, 'python-runtime-waiting-for-login')
      await assertPathMissing(pythonPath, 'Python was installed before the required login')
      assert.ok(!(await readFile(appLog, 'utf8')).includes('python-runtime-install-started'))
      await requestExecutor(
        control,
        'runtime.codex.plugin.uninstall_local',
        { pluginName: 'chat-python-plugin' },
        uiTimeoutMs
      )
      assert.deepEqual(
        await requestExecutor(control, 'runtime.python.has_demand', {}, uiTimeoutMs),
        {
          demanded: false,
        }
      )
      await signInDesktopCloud(control, cloudEnvironment, { timeoutMs: uiTimeoutMs })
      await control.command('navigate', 'body', { value: '/settings/execution-environments' })
      await control.command('waitFor', '[data-testid="execution-environment-python-status"]', {
        text: '未安装',
        stableMs: 1_000,
      })
      assert.ok(
        !(await readFile(appLog, 'utf8')).includes('python-runtime-uv-download-started'),
        'Login downloaded Python after its last plugin was uninstalled'
      )
      // Chromium times out a paused proxy CONNECT independently of the download
      // timeout. Finish workspace and model setup before restoring Python demand.
      await chat.prepareConversation(control)
      const demandOffset = (await readFile(appLog, 'utf8')).length
      try {
        await mcp.install(control, cloudEnvironment)
        assert.deepEqual(
          await requestExecutor(control, 'runtime.python.has_demand', {}, uiTimeoutMs),
          { demanded: true },
          'The synced MCP alone must request managed Python from a cold start'
        )
        await waitForPythonRuntimeEvent(
          appLog,
          'python-runtime-uv-download-started',
          demandOffset,
          Date.now() + uiTimeoutMs
        )
        await downloadGate.waitForRequest(uiTimeoutMs)
        const restored = await requestExecutor(
          control,
          'runtime.codex.plugin.install_local_first',
          {
            marketplacePath: join(resultDir, '.agents', 'plugins', 'marketplace.json'),
            pluginName: 'chat-python-plugin',
          },
          uiTimeoutMs
        )
        assert.equal(restored.localCommitted, true)
        await chat.start(control)
        await chat.waitForShellCommandRequest()
        await control.command('waitFor', '[data-testid="plugin-python-runtime-notice"]', {
          text: '托管环境继续准备',
        })
        await captureScreenshot(control, 'python-runtime-preparing.png', 'body')

        const chatLocation = new URL(JSON.parse(await control.command('snapshot', 'body')).location)
        const chatRoute = `${await control.command('getRoute', 'body')}${chatLocation.search}${chatLocation.hash}`
        const executorLog = join(resultDir, 'executor.log')
        const mcpLogOffset = (await readFile(executorLog, 'utf8')).length
        await mcp.verify(control, async () => {
          await waitForPythonRuntimeEvent(
            executorLog,
            'server_name=python_stdio_probe status=starting',
            mcpLogOffset,
            Date.now() + uiTimeoutMs
          )
          await assertPathMissing(pythonPath, 'The first MCP request must begin during download')
          observations.push({ phase: 'mcp-first-call-during-download' })
          downloadGate.release()
          await waitForPythonRuntimeEvent(appLog, 'python-runtime-install-completed')
        })
        observations.push({ phase: 'mcp-first-call-completed' })
        console.log('[desktop-e2e] First Python MCP call completed after the blocked download')
        await control.command('navigate', 'body', { value: chatRoute })
        await chat.verify(control)
      } catch (error) {
        try {
          const diagnostic = await collectManagedPythonStatus(control)
          await writeFile(
            join(resultDir, 'python-runtime-startup-failure.json'),
            JSON.stringify(diagnostic, null, 2)
          )
          await captureScreenshot(control, 'python-runtime-startup-failure.png', 'body')
        } catch (diagnosticError) {
          console.error(
            '[desktop-e2e] Python startup diagnostic collection failed:',
            diagnosticError
          )
        }
        throw error
      } finally {
        downloadGate.release()
      }
      observations.push({
        phase: 'cold-start',
        ...(await inspectManagedPython(electronUserDataDirectory, launchDirectory)),
      })
      await assertManagedPythonSettings(control, electronUserDataDirectory)
      await assertPathMissing(marker, 'Startup imported a Python module from the project directory')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="execution-environment-python-install"]'
      )
      await assertManagedPythonSettings(control, electronUserDataDirectory)
      await assertPathMissing(marker, 'Refreshing Python health executed project code')
      await captureScreenshot(control, 'python-runtime-cold-installed.png', 'body')

      const removed = await requestExecutor(
        control,
        'runtime.codex.plugin.uninstall_local',
        { pluginName: 'chat-python-plugin' },
        uiTimeoutMs
      )
      assert.equal(removed.localCommitted, true)
      // A real directory at the launcher's location makes uv's publication fail.
      // Keep the real executable only as a cleanup guard, never substitute a fake Python.
      const backup = `${pythonPath}.e2e-backup`
      let logOffset
      await disconnectDesktopCloud(control)
      await restartDesktopApp({
        afterStop: async () => {
          await rename(pythonPath, backup)
          await mkdir(pythonPath)
          logOffset = (await readFile(appLog, 'utf8')).length
        },
      })
      try {
        await waitForPythonRuntimeEvent(appLog, 'python-runtime-waiting-for-login', logOffset)
        await signInDesktopCloud(control, cloudEnvironment, { timeoutMs: uiTimeoutMs })
        await control.command('navigate', 'body', { value: '/settings/execution-environments' })
        // The synced MCP is the only remaining Python demand at startup.
        await waitForPythonRuntimeEvent(appLog, 'python-runtime-install-failed', logOffset)
        await control.command('navigate', 'body', { value: '/settings/execution-environments' })
        await control.command('waitFor', '[data-testid="execution-environment-python"]', {
          text: '安装失败',
        })
        await control.command('waitFor', '[data-testid="plugin-python-runtime-notice"]', {
          text: '准备失败',
        })
        await captureScreenshot(control, 'python-runtime-publication-failed.png', 'body')
        await projectNotice.verify(control)
        // Resolving the download descriptor is bounded to 200ms, so a loaded
        // machine can fail the automatic attempt there, before uv reports a
        // publication failure. Count failed attempts so the no-loop invariant
        // holds whichever step failed.
        assert.equal(
          (await readFile(appLog, 'utf8')).slice(logOffset).split('python-runtime-install-failed')
            .length - 1,
          1,
          'A failed startup preparation must not loop'
        )
        const attemptedPreparations = (await readFile(appLog, 'utf8')).split(
          'python-runtime-ensure-started'
        ).length
        await signInDesktopCloud(control, cloudEnvironment, { timeoutMs: uiTimeoutMs })
        assert.equal(
          (await readFile(appLog, 'utf8')).split('python-runtime-ensure-started').length,
          attemptedPreparations,
          'Signing in again retried a failed automatic preparation'
        )
        await control.command('navigate', 'body', { value: '/settings/execution-environments' })
        await control.command('waitFor', '[data-testid="plugin-python-runtime-notice"]', {
          text: '准备失败',
        })
        await rm(pythonPath, { recursive: true })
        logOffset = (await readFile(appLog, 'utf8')).length
        await control.command('clickWhenEnabled', '[data-testid="plugin-python-runtime-retry"]')
        await waitForPythonRuntimeEvent(appLog, 'python-runtime-install-completed', logOffset)
        await control.command('waitFor', '[data-testid="execution-environment-python"]', {
          text: '已安装 · Wework 管理 · 3.12.12',
          timeoutMs: PYTHON_BOOTSTRAP_TIMEOUT_MS,
        })
        observations.push({
          phase: 'retry',
          ...(await inspectManagedPython(electronUserDataDirectory, launchDirectory)),
        })
      } finally {
        await rm(backup, { force: true })
      }
      await mcp.verify(control)
      logOffset = (await readFile(appLog, 'utf8')).length
      await restartDesktopApp()
      await assertManagedPythonSettings(control, electronUserDataDirectory)
      observations.push({
        phase: 'restart',
        ...(await inspectManagedPython(electronUserDataDirectory, launchDirectory)),
      })
      assert.ok(
        !(await readFile(appLog, 'utf8'))
          .slice(logOffset)
          .includes('python-runtime-install-started'),
        'A healthy restart reinstalled Python'
      )
      await assertPathMissing(marker, 'Recovery or restart executed project Python code')
      await captureScreenshot(control, 'python-runtime-recovered-restarted.png', 'body')
      await writeFile(
        join(resultDir, 'python-runtime-verification.json'),
        JSON.stringify(observations, null, 2)
      )
    },
    async cleanup() {
      try {
        await projectNotice.cleanup()
      } finally {
        await downloadGate.stop()
      }
    },
    diagnostics() {
      return { observations, launchDirectory, pythonPath }
    },
  }
}
