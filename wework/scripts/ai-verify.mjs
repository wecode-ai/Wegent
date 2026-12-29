#!/usr/bin/env node

/**
 * Starts and controls an isolated Wework development application for AI verification.
 * The WebView performs the actions; this process only brokers authenticated loopback commands.
 */

import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildAiVerifyEnvironment } from './ai-verify-environment.mjs'
import { updateSessionState } from './ai-verify-session-state.mjs'
import {
  captureSessionAuthOwnership,
  cleanupSessionAuth,
  observeSessionAuthOwnership,
  sessionExecutorHome,
} from './ai-verify-auth-cleanup.mjs'
import { readRolloutHeader, seedAiVerifyRollout } from './ai-verify-rollout.mjs'
import { VerifyVideoRecorder } from './ai-verify-video.mjs'
import { matchesRuntimeControlCommand, WindowCommandQueue } from './desktop-control-queue.mjs'
import { wrapWindowsScriptCommand } from './child-process-command.mjs'
import { processIsAlive, windowsTaskkillArguments } from '../e2e/desktop/process-lifecycle.mjs'
import {
  createDevtoolsClient,
  startPerformanceRecording,
  stopPerformanceRecording,
  writeDiagnosticFile,
} from './ai-verify-devtools.mjs'

import {
  assertCodexFreeInstallation,
  desktopResourceDirectory,
} from './lib/codex-free-installation.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const weworkDir = resolve(scriptDir, '..')
const repositoryDir = resolve(weworkDir, '..')
const electronDir = join(weworkDir, 'electron')
const defaultTimeoutMs = 30_000
const startupTimeoutMs = 120_000
const commandResultGraceMs = 5_000
const failedStartCleanupGraceMs = 1_000
const cleanupSessionPollMs = 50
const corsHeaders = {
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-origin': '*',
}

export const AI_VERIFY_ACTIONS = Object.freeze({
  capture: 'capture',
  'capture-browser': 'captureEmbeddedBrowser',
  'capture-popout': 'capturePopoutWindow',
  'capture-workspace': 'captureWorkspaceWindow',
  snapshot: 'snapshot',
  debug: 'getWorkbenchDebugSnapshot',
  'conversation-diagnostics': 'getConversationDiagnosticsSnapshot',
  'conversation-frame-probe': 'setConversationFrameProbeEnabled',
  'active-element': 'getActiveElementTestId',
  'activate-task-notification': 'activateRuntimeTaskCompletionNotification',
  click: 'click',
  'click-at': 'clickAt',
  'click-then-macrotask': 'clickThenMacrotask',
  'context-menu': 'contextMenu',
  'seed-local-project': 'seedLocalProject',
  'archive-local-project': 'archiveLocalProject',
  'plugin-auth': 'localConnectorAuth',
  'preview-plugin-import': 'previewPluginImport',
  'import-plugin-package': 'importPluginPackage',
  'set-local-proxy-url': 'setLocalProxyUrl',
  'model-refresh': 'dispatchLocalModelSettingsChangedThenMacrotask',
  'set-storage': 'setLocalStorageItem',
  'get-storage': 'getLocalStorageItem',
  'remove-storage': 'removeLocalStorageItem',
  origin: 'getLocationOrigin',
  'restart-core-dsh': 'restartCoreDsh',
  'terminal-input': 'terminalInput',
  'terminal-snapshot': 'readLocalTerminalSnapshot',
  reload: 'reloadApp',
  'close-to-tray': 'closeMainWindowToTray',
  'request-close': 'requestMainWindowClose',
  'selection-offset': 'getSelectionOffset',
  'dismiss-popout': 'dismissPopoutWindow',
  drag: 'drag',
  'drop-file': 'dropFile',
  'select-file': 'selectFile',
  'drop-paths': 'dropPaths',
  fill: 'fill',
  select: 'select',
  'get-attribute': 'getAttribute',
  hover: 'hover',
  metrics: 'getElementMetrics',
  wheel: 'wheel',
  navigate: 'navigate',
  'paste-paths': 'pastePaths',
  'paste-text': 'pasteText',
  'pointer-move': 'pointerMove',
  press: 'press',
  'native-press': 'nativePress',
  'workbench-control': 'projectWorkbenchControl',
  submit: 'submit',
  'scroll-into-view': 'scrollIntoView',
  'select-text': 'selectText',
  'set-selection-offset': 'setSelectionOffset',
  'show-popout': 'showPopoutWindow',
  'system-drag-drop': 'completeSystemDragDrop',
  'verify-browser-inspector': 'verifyEmbeddedBrowserDetachedInspector',
  'wait-for': 'waitFor',
  'window-focus-snapshot': 'getWindowFocusSnapshot',
  'window-size': 'setMainWindowSize',
  text: 'getText',
  value: 'getValue',
})

const SELECTOR_OPTIONAL_COMMANDS = new Set([
  'capture',
  'capture-browser',
  'capture-popout',
  'capture-workspace',
  'snapshot',
  'debug',
  'conversation-diagnostics',
  'conversation-frame-probe',
  'active-element',
  'activate-task-notification',
  'click-at',
  'seed-local-project',
  'archive-local-project',
  'plugin-auth',
  'preview-plugin-import',
  'import-plugin-package',
  'set-local-proxy-url',
  'model-refresh',
  'set-storage',
  'get-storage',
  'remove-storage',
  'origin',
  'restart-core-dsh',
  'terminal-snapshot',
  'reload',
  'navigate',
  'text',
  'pointer-move',
  'dismiss-popout',
  'show-popout',
  'system-drag-drop',
  'window-focus-snapshot',
  'close-to-tray',
  'request-close',
  'verify-browser-inspector',
])

function usage() {
  console.error(`Usage (alias: ai:verify):
  pnpm --filter wework wework:control bombadil --base origin/main --plan true
  pnpm --filter wework wework:control bombadil --suite workbench --seconds 30
  pnpm --filter wework wework:control start
  pnpm --filter wework wework:control start --packaged true
  pnpm --filter wework wework:control start --record true
  pnpm --filter wework wework:control record-start --session PATH
  pnpm --filter wework wework:control record-stop --session PATH
  pnpm --filter wework wework:control devtools --session PATH --value '{"action":"targets"}'
  pnpm --filter wework wework:control devtools --session PATH --value '{"action":"command","target":ID,"method":"Network.enable"}'
  pnpm --filter wework wework:control performance-start --session PATH --target ID
  pnpm --filter wework wework:control performance-stop --session PATH --target ID --output report.json
  pnpm --filter wework wework:control <${Object.keys(AI_VERIFY_ACTIONS).join('|')}|status|stop> --session PATH [options]

Options:
  --codex-home-initialization true
                            Seed and verify isolated first-run Codex migration
  --without-codex true      Verify an installation and process PATH without Codex
  --executor-home PATH      Use an explicitly selected existing executor home
  --device-id ID            Preserve that existing home's device identity
  --packaged true           Launch the packaged app instead of Electron source mode
  --record true             Record the main window and save MP4 in the session directory
  --rollout PATH            Copy a real JSONL history into the isolated Rollout replay project
  --selector CSS_SELECTOR   Target selector (required by click, fill, press and wait-for)
  --window LABEL            Target window label (defaults to main)
                            window-size uses --selector body --value '{"width":1280,"height":900}'
  --value TEXT_OR_JSON      Replacement value for fill or paste-text; JSON for
                            click-at, seed-local-project, archive-local-project,
                            paste-paths, or drop-paths
                            seed-local-project accepts collaboration: true to also
                            import the offline project in the isolated test home
  --target SELECTOR         Event target selector for pointer-move (default: body)
                            Required destination for drag and click-then-macrotask
  --file PATH               File to dispatch for drop-file
  --key KEY                 Keyboard key for press
  workbench-control         For a visible project workbench, provide a data-testid
                            in --selector and --target inspect, click or fill.
                            Use --value for an input, textarea or select.
  --output PATH             PNG output path for capture
  --text TEXT               Expected text for wait-for
  --visible true            Require a visible element for wait-for
  --stable MS               Require the wait-for condition to remain stable
  --timeout MS              Startup timeout for start (default: ${startupTimeoutMs});
                            command timeout otherwise (default: ${defaultTimeoutMs})`)
}

export function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = {}
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]
    if (!value.startsWith('--')) throw new Error(`Unexpected argument: ${value}`)
    const key = value.slice(2)
    const next = rest[index + 1]
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Missing value for --${key}`)
    }
    options[key] = next
    index += 1
  }
  return { command, options }
}

export function resolveStartupTimeout(timeout) {
  const configuredTimeout = timeout === undefined ? startupTimeoutMs : Number(timeout)
  if (!Number.isFinite(configuredTimeout) || configuredTimeout <= 0) {
    throw new Error('--timeout must be a finite positive number')
  }
  return configuredTimeout
}

export function resolveCommandTimeout(timeout) {
  const configuredTimeout = Number(timeout)
  return Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : defaultTimeoutMs
}

export function resolveOptionalBoolean(value, optionName) {
  if (value === undefined) return undefined
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`--${optionName} must be "true" or "false"`)
}

export function validateStartOptions(options) {
  const allowedOptions = new Set([
    'codex-home-initialization',
    'without-codex',
    'executor-home',
    'device-id',
    'packaged',
    'bombadil',
    'prepared',
    'record',
    'timeout',
    'rollout',
  ])
  const unexpectedOption = Object.keys(options).find(option => !allowedOptions.has(option))
  if (unexpectedOption) {
    throw new Error(`Unexpected option for start: --${unexpectedOption}`)
  }
  resolveOptionalBoolean(options.packaged, 'packaged')
  resolveOptionalBoolean(options.bombadil, 'bombadil')
  resolveOptionalBoolean(options.prepared, 'prepared')
  const withoutCodex = resolveOptionalBoolean(options['without-codex'], 'without-codex')
  if (withoutCodex && (options['codex-home-initialization'] === 'true' || options.rollout)) {
    throw new Error(
      '--without-codex cannot be combined with Codex initialization or rollout replay'
    )
  }
  if (options.bombadil === 'true' && options['executor-home'])
    throw new Error('Bombadil requires a new isolated executor home')
  resolveOptionalBoolean(options.record, 'record')
  if (options['device-id'] !== undefined) {
    if (!options['executor-home']) {
      throw new Error('--device-id requires --executor-home')
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(options['device-id'])) {
      throw new Error('--device-id must be a valid nonempty device identifier')
    }
  }
  if (options['executor-home'] !== undefined) {
    const executorHome = options['executor-home'].trim()
    if (!executorHome || !isAbsolute(executorHome)) {
      throw new Error('--executor-home must be a nonempty absolute path')
    }
    if (options['codex-home-initialization'] === 'true') {
      throw new Error('--executor-home cannot be combined with --codex-home-initialization true')
    }
    if (options.rollout) {
      throw new Error('--rollout cannot be combined with --executor-home')
    }
  }
  if (options.rollout && options['codex-home-initialization'] === 'true') {
    throw new Error('--rollout cannot be combined with --codex-home-initialization')
  }
}

function json(response, status, value) {
  response.writeHead(status, {
    ...corsHeaders,
    'content-type': 'application/json; charset=utf-8',
  })
  response.end(`${JSON.stringify(value)}\n`)
}

function readBody(request) {
  return new Promise((resolvePromise, reject) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', chunk => {
      body += chunk
    })
    request.once('end', () => {
      try {
        resolvePromise(body ? JSON.parse(body) : {})
      } catch (error) {
        reject(error)
      }
    })
    request.once('error', reject)
  })
}

function withTimeout(promise, timeoutMs, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    }),
  ]).finally(() => clearTimeout(timer))
}

function authorized(request, token) {
  return request.headers.authorization === `Bearer ${token}`
}

export function acknowledgeStartedCommand(pending, started) {
  if (!pending.has(started.id)) {
    return { status: 404, value: { error: `Unknown command ${started.id}` } }
  }
  if (!matchesRuntimeControlCommand(pending.get(started.id), started)) {
    return {
      status: 409,
      value: { error: `Command ${started.id} does not match the queued Runtime request` },
    }
  }
  return { status: 200, value: { ok: true } }
}

async function stopOwnedSessionProcesses(session) {
  if (!Number.isInteger(session.launcherPid)) return
  if (process.platform === 'win32') {
    await new Promise((resolvePromise, reject) => {
      execFile(
        'taskkill',
        windowsTaskkillArguments(session.launcherPid),
        { windowsHide: true },
        error => {
          if (error && (typeof error.code !== 'number' || processIsAlive(session.launcherPid)))
            reject(error)
          else resolvePromise()
        }
      )
    })
    return
  }
  await signalProcessGroup(session.launcherPid, 'TERM')
  await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000))
  await signalProcessGroup(session.launcherPid, 'KILL')
}

function signalProcessGroup(processGroupId, signal) {
  if (!Number.isInteger(processGroupId)) return Promise.resolve()
  return new Promise(resolvePromise => {
    execFile('/bin/kill', [`-${signal}`, `-${processGroupId}`], () => {
      // The process group may already have exited.
      resolvePromise()
    })
  })
}

async function removeSessionAuthLink(session, sessionPath) {
  if (!session?.directory) return
  await updateSessionState(sessionPath, cleanupSessionAuth, session)
}

export async function readSessionForCleanup(sessionPath, timeoutMs = failedStartCleanupGraceMs) {
  const deadline = Date.now() + timeoutMs
  let session
  while (Date.now() <= deadline) {
    try {
      session = JSON.parse(await readFile(sessionPath, 'utf8'))
      if (Number.isInteger(session.launcherPid)) break
    } catch {
      // The controller may still be replacing the session file.
    }
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) break
    await new Promise(resolvePromise =>
      setTimeout(resolvePromise, Math.min(cleanupSessionPollMs, remainingMs))
    )
  }
  return { directory: dirname(sessionPath), ...(session ?? {}) }
}

async function cleanupFailedStart(sessionPath, controllerPid) {
  await signalProcessGroup(controllerPid, 'TERM')
  const session = await readSessionForCleanup(sessionPath)
  await stopOwnedSessionProcesses(session)
  await signalProcessGroup(controllerPid, 'KILL')
  await removeSessionAuthLink(session, sessionPath)
}

export function appExitMessage(appExit) {
  if (appExit?.error) return `Wework failed to start: ${appExit.error}`
  if (appExit?.signal !== null && appExit?.signal !== undefined) {
    return `Wework exited with signal ${appExit.signal}`
  }
  return `Wework exited with code ${appExit?.code ?? 'unknown'}`
}

export function startupFailureMessage(status, timeoutMs) {
  if (status?.appExited) {
    return `${appExitMessage({
      code: status.appExitCode,
      signal: status.appExitSignal,
      error: status.appExitError,
    })} before its WebView connected to AI verification`
  }
  const phase = status?.pid
    ? 'the desktop launcher was still waiting for its renderer'
    : 'the desktop launcher had not started'
  return `Timed out after ${timeoutMs}ms while ${phase}`
}

export function resolveElectronAppBinary(platform = process.platform, arch = process.arch) {
  const configured = process.env.WEWORK_ELECTRON_APP_BIN?.trim()
  if (configured) return resolve(configured)
  const platformName = platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'win32' : 'linux'
  const executable = platform === 'win32' ? 'WeWork.exe' : 'WeWork'
  const appRoot = join(weworkDir, 'electron', 'release', `WeWork-${platformName}-${arch}`)
  return platform === 'darwin'
    ? join(appRoot, 'WeWork.app', 'Contents', 'MacOS', executable)
    : join(appRoot, executable)
}

export function resolveElectronLaunch({
  packaged,
  sourceBinary,
  bombadil = false,
  platform = process.platform,
  arch = process.arch,
}) {
  const debugArgs = bombadil
    ? ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0']
    : []
  if (packaged) {
    return {
      command: resolveElectronAppBinary(platform, arch),
      args: debugArgs,
      cwd: weworkDir,
    }
  }
  return {
    command: sourceBinary,
    args: ['.', ...debugArgs],
    cwd: electronDir,
  }
}

export function resolveHostTarget(platform = process.platform, arch = process.arch) {
  const target = {
    'darwin:arm64': 'aarch64-apple-darwin',
    'darwin:x64': 'x86_64-apple-darwin',
    'linux:arm64': 'aarch64-unknown-linux-gnu',
    'linux:x64': 'x86_64-unknown-linux-gnu',
    'win32:x64': 'x86_64-pc-windows-msvc',
  }[`${platform}:${arch}`]
  if (!target) throw new Error(`Unsupported Electron source platform: ${platform}/${arch}`)
  return target
}

export async function buildSourceRuntimeEnvironment(
  platform = process.platform,
  arch = process.arch,
  withoutCodex = false,
  resourcesRoot = join(electronDir, 'resources')
) {
  const target = resolveHostTarget(platform, arch)
  // Use the fingerprint generated with this build, as the development launchers do.
  const { components } = JSON.parse(await readFile(join(resourcesRoot, 'components.json'), 'utf8'))
  const fingerprint = components.weworkCorePlugins.sha256
  if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw new Error('Invalid prepared core plugin fingerprint')
  }
  let codexPath
  if (!withoutCodex) {
    const lock = JSON.parse(await readFile(join(weworkDir, 'codex-binaries.lock.json'), 'utf8'))
    const codex = lock.targets[target]
    if (!codex?.binaryPath) throw new Error(`Codex binary is not configured for ${target}`)
    codexPath = join(weworkDir, 'resources', 'binaries', 'codex', target, codex.binaryPath)
  }
  const executorTargetDir = join(repositoryDir, 'executor', 'target', 'ai-verify')
  return {
    ...(codexPath ? { CODEX_BINARY_PATH: codexPath } : {}),
    DWS_BINARY_PATH: join(
      weworkDir,
      'resources',
      'binaries',
      `dws-${target}${platform === 'win32' ? '.exe' : ''}`
    ),
    WEWORK_EXECUTOR_PATH: join(
      executorTargetDir,
      'debug',
      platform === 'win32' ? 'wegent-executor.exe' : 'wegent-executor'
    ),
    WEWORK_COMPONENT_RESOURCES_ROOT: resourcesRoot,
    WEWORK_CORE_PLUGIN_ROOT: join(resourcesRoot, 'wework-core-plugins'),
    WEWORK_CORE_PLUGINS_SHA256: fingerprint,
    WEWORK_HARNESS_RUNTIME_ROOT: join(weworkDir, 'node_modules', '.cache', 'harness-runtime-dev'),
  }
}

async function resolveSourceElectronBinary() {
  const require = createRequire(join(electronDir, 'package.json'))
  return require('electron')
}

export function prepareElectronApp({
  packaged,
  environment = process.env,
  platform = process.platform,
  spawnProcess = spawn,
}) {
  if (packaged && environment.WEWORK_ELECTRON_APP_BIN?.trim()) return Promise.resolve()
  const script = packaged ? 'ai:verify:electron:build' : 'ai:verify:electron:prepare'
  const description = packaged ? 'Electron package build' : 'Electron source preparation'
  const preparationEnvironment = {
    ...environment,
    CI: environment.CI || '1',
  }
  return new Promise((resolvePromise, reject) => {
    const pnpmCommand = platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
    const command = wrapWindowsScriptCommand(pnpmCommand, ['run', script], { platform })
    const child = spawnProcess(command.command, command.args, {
      cwd: weworkDir,
      env: preparationEnvironment,
      stdio: 'inherit',
    })
    child.once('error', error => {
      reject(new Error(`${description} failed to start: ${error.message}`))
    })
    child.once('exit', code => {
      if (code === 0) resolvePromise()
      else reject(new Error(`${description} exited with code ${code ?? 'unknown'}`))
    })
  })
}

export function monitorAppProcess(app, pending, onExit) {
  const rejectPending = message => {
    for (const waiter of pending.values()) waiter.reject(new Error(message))
    pending.clear()
  }
  app.once('exit', (code, signal) => {
    const appExit = { code, signal, error: null }
    onExit(appExit)
    rejectPending(appExitMessage(appExit))
  })
  app.once('error', error => {
    const appExit = { code: null, signal: null, error: String(error.message ?? error) }
    onExit(appExit)
    rejectPending(appExitMessage(appExit))
  })
}

async function runServer(sessionPath, token) {
  const session = JSON.parse(await readFile(sessionPath, 'utf8'))
  const executorHome = sessionExecutorHome(session)
  const codexHome = join(executorHome, 'codex')
  const nativeCodexHome = session.verifyCodexHomeInitialization
    ? join(session.directory, 'native-codex')
    : undefined
  session.authCleanup = await captureSessionAuthOwnership(session, {
    nativeCodexHome: nativeCodexHome ?? process.env.WEWORK_E2E_NATIVE_CODEX_HOME?.trim(),
  })
  const observeAuth = async () => {
    await updateSessionState(sessionPath, observeSessionAuthOwnership)
  }
  const queue = new WindowCommandQueue(corsHeaders)
  const recorder = new VerifyVideoRecorder(session.directory)
  const pending = new Map()
  let ready = null
  let app = null
  let appExit = null
  let closing = false
  let shutdownPromise = null
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (request.method === 'OPTIONS') {
        response.writeHead(204, {
          ...corsHeaders,
        })
        return response.end()
      }
      if (!authorized(request, token)) return json(response, 401, { error: 'Unauthorized' })
      if (['/ready', '/status', '/command', '/shutdown'].includes(url.pathname)) await observeAuth()
      if (request.method === 'POST' && url.pathname === '/ready') {
        ready = await readBody(request)
        queue.register(ready.clientId, ready.windowLabel)
        return json(response, 200, { ok: true })
      }
      if (request.method === 'GET' && url.pathname === '/commands') {
        return queue.poll(
          url.searchParams.get('clientId'),
          response,
          url.searchParams.get('wait') === '1'
        )
      }
      if (request.method === 'GET' && url.pathname === '/control-tick') {
        return setTimeout(() => {
          response.writeHead(204, corsHeaders)
          response.end()
        }, 50)
      }
      if (request.method === 'POST' && url.pathname === '/started') {
        const started = await readBody(request)
        const acknowledgement = acknowledgeStartedCommand(pending, started)
        return json(response, acknowledgement.status, acknowledgement.value)
      }
      if (request.method === 'POST' && url.pathname === '/results') {
        const result = await readBody(request)
        const waiter = pending.get(result.id)
        if (!waiter) return json(response, 404, { error: `Unknown command ${result.id}` })
        pending.delete(result.id)
        result.ok
          ? waiter.resolve(result.value ?? '')
          : waiter.reject(new Error(result.error ?? 'WebView action failed'))
        return json(response, 200, { ok: true })
      }
      if (request.method === 'GET' && url.pathname === '/status') {
        return json(response, 200, {
          ready: Boolean(ready),
          readyInfo: ready,
          windowClients: queue.windowClients,
          pid: app?.pid ?? null,
          appExited: appExit !== null,
          appExitCode: appExit?.code ?? null,
          appExitSignal: appExit?.signal ?? null,
          appExitError: appExit?.error ?? null,
          queuedCommands: queue.length,
          pendingCommands: pending.size,
        })
      }
      if (request.method === 'POST' && url.pathname === '/command') {
        if (appExit) return json(response, 410, { error: appExitMessage(appExit) })
        if (!ready) return json(response, 409, { error: 'Wework WebView is not ready' })
        const command = await readBody(request)
        const id = randomUUID()
        const timeoutMs = Number(command.timeoutMs) || defaultTimeoutMs
        const result = new Promise((resolvePromise, reject) =>
          pending.set(id, {
            resolve: resolvePromise,
            reject,
            action: command.action,
            value: command.value,
          })
        )
        const nextCommand = { id, windowLabel: 'main', ...command }
        queue.enqueue(nextCommand)
        try {
          return json(response, 200, {
            ok: true,
            value: await withTimeout(
              result,
              timeoutMs + commandResultGraceMs,
              `Timed out running ${command.action}`
            ),
          })
        } catch (error) {
          pending.delete(id)
          queue.remove(id)
          return json(response, 500, { ok: false, error: String(error.message ?? error) })
        }
      }
      if (request.method === 'POST' && url.pathname === '/shutdown') {
        if (closing) return json(response, 409, { error: 'Wework session is stopping' })
        closing = true
        response.once('close', () => {
          void shutdown(0)
        })
        return json(response, 200, { ok: true, video: await recorder.stop() })
      }
      if (request.method === 'POST' && url.pathname === '/record-start') {
        if (closing || appExit || !queue.windowClients.main)
          return json(response, 409, { error: 'Wework main window is not available for recording' })
        return json(response, 200, await recorder.start())
      }
      if (request.method === 'POST' && url.pathname === '/record-stop') {
        const video = await recorder.stop()
        if (!video) return json(response, 409, { error: 'No video recording is active' })
        return json(response, 200, { video })
      }
      json(response, 404, { error: 'Not found' })
    })().catch(error => json(response, 500, { error: String(error.message ?? error) }))
  })
  await new Promise((resolvePromise, reject) =>
    server.listen(0, '127.0.0.1', error => (error ? reject(error) : resolvePromise()))
  )
  const address = server.address()
  const controlUrl = `http://127.0.0.1:${address.port}`
  Object.assign(session, {
    controlUrl,
    status: 'starting',
  })
  const shutdown = exitCode => {
    if (shutdownPromise) return shutdownPromise
    closing = true
    queue.close()
    shutdownPromise = recorder
      .stop()
      .catch(() => {
        // Explicit stop reports recording errors before triggering process cleanup.
      })
      .then(() => stopOwnedSessionProcesses({ launcherPid: app?.pid }))
      .then(() => removeSessionAuthLink(session, sessionPath))
      .finally(() => {
        server.close(() => process.exit(exitCode))
        server.closeAllConnections()
      })
    return shutdownPromise
  }
  process.once('SIGINT', () => void shutdown(130))
  process.once('SIGTERM', () => void shutdown(143))
  await updateSessionState(sessionPath, latest => {
    Object.assign(latest, { controlUrl, status: 'starting', authCleanup: session.authCleanup })
  })
  const log = join(session.directory, 'app.log')
  await mkdir(codexHome, { recursive: true })
  if (nativeCodexHome) {
    await mkdir(nativeCodexHome, { recursive: true })
    await writeFile(join(nativeCodexHome, 'auth.json'), '{"test":"isolated-auth"}\n')
    await writeFile(join(nativeCodexHome, 'config.toml'), 'model = "gpt-5"\n')
  }
  const environment = buildAiVerifyEnvironment(process.env, {
    controlUrl,
    token,
    codexHome,
    nativeCodexHome,
    verifyCodexHomeInitialization: session.verifyCodexHomeInitialization,
    deviceId: session.deviceId,
    appIdentifier: `io.wecode.wework.ai-verify.${session.deviceId.replaceAll('-', '')}`,
    executorHome,
    sessionDirectory: session.directory,
  })
  environment.WEWORK_AI_VERIFY_AUTH_OWNER = session.authCleanup.ownerId
  environment.WEWORK_AI_VERIFY_DEV_CLOUD =
    session.launchMode === 'source' && !session.bombadil && !session.verifyCodexHomeInitialization
      ? '1'
      : '0'
  const sourceEnvironment =
    session.launchMode === 'source'
      ? await buildSourceRuntimeEnvironment(process.platform, process.arch, session.withoutCodex)
      : {}
  if (session.withoutCodex) {
    environment.WEGENT_INHERIT_PROCESS_ENVIRONMENT = '1'
    delete environment.CODEX_BINARY_PATH
    delete environment.CODEX_BIN
  }
  const launch = resolveElectronLaunch({
    packaged: session.launchMode === 'packaged',
    bombadil: session.bombadil,
    sourceBinary: session.launchMode === 'source' ? await resolveSourceElectronBinary() : undefined,
  })
  app = spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    detached: true,
    env: {
      ...environment,
      ...sourceEnvironment,
      WEWORK_DESKTOP_RUNTIME: 'electron',
      WEWORK_E2E_CONTROL_TOKEN: token,
      WEWORK_USER_DATA_DIR: join(session.directory, 'user-data'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  monitorAppProcess(app, pending, exit => {
    appExit = exit
  })
  for (const stream of [app.stdout, app.stderr])
    stream?.on(
      'data',
      chunk => void import('node:fs/promises').then(({ appendFile }) => appendFile(log, chunk))
    )
  session.launcherPid = app.pid
  await updateSessionState(sessionPath, latest => {
    latest.launcherPid = app.pid
  })
}

async function request(session, token, path, method = 'GET', body) {
  const response = await fetch(`${session.controlUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const value = await response.json()
  if (!response.ok || value.ok === false)
    throw new Error(value.error ?? `Request failed with ${response.status}`)
  return value
}

export async function waitForFreshControlClient(
  session,
  token,
  previousClientId,
  timeoutMs,
  windowLabel = 'main'
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const status = await request(session, token, '/status')
    const clientId = status.windowClients?.[windowLabel]
    if (clientId && clientId !== previousClientId) return
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error('Timed out waiting for the reloaded Wework WebView to reconnect')
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2))
  if (command === '--help' || command === '-h') return usage()
  if (command === 'bombadil') return (await import('./ai-verify-bombadil.mjs')).runBombadil(options)
  if (command === 'serve') return runServer(options.session, options.token)
  if (command === 'start') {
    validateStartOptions(options)
    const rolloutSource = options.rollout ? resolve(options.rollout) : undefined
    if (rolloutSource) await readRolloutHeader(rolloutSource)
    const packaged = resolveOptionalBoolean(options.packaged, 'packaged') ?? false
    const record = resolveOptionalBoolean(options.record, 'record') ?? false
    const withoutCodex = options['without-codex'] === 'true'
    if (options.prepared !== 'true') {
      await prepareElectronApp({
        packaged,
        environment: withoutCodex
          ? { ...process.env, WEWORK_PACKAGE_WITHOUT_CODEX: '1' }
          : process.env,
      })
    }
    const launch = resolveElectronLaunch({
      packaged,
      sourceBinary: packaged ? undefined : await resolveSourceElectronBinary(),
    })
    if (withoutCodex) {
      const resources = packaged
        ? desktopResourceDirectory(launch.command)
        : join(electronDir, 'resources')
      await assertCodexFreeInstallation(resources)
    }
    const directory = join(
      weworkDir,
      'test-results',
      'ai-verify',
      `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`
    )
    await mkdir(directory, { recursive: true })
    const rolloutReplay = rolloutSource
      ? await seedAiVerifyRollout(rolloutSource, directory)
      : undefined
    const token = randomBytes(32).toString('hex')
    await readFile(launch.command)
    const sessionPath = join(directory, 'session.json')
    await writeFile(
      sessionPath,
      `${JSON.stringify(
        {
          version: 1,
          deviceId: options['device-id'] ?? `ai-verify-${randomUUID()}`,
          directory,
          token,
          status: 'starting',
          launchMode: packaged ? 'packaged' : 'source',
          bombadil: options.bombadil === 'true',
          executorHomeOverride: options['executor-home']?.trim(),
          withoutCodex,
          verifyCodexHomeInitialization: options['codex-home-initialization'] === 'true',
          rolloutReplay,
        },
        null,
        2
      )}\n`
    )
    const child = spawn(
      process.execPath,
      [fileURLToPath(import.meta.url), 'serve', '--session', sessionPath, '--token', token],
      { detached: true, stdio: 'ignore' }
    )
    child.unref()
    let controllerExit = null
    let controllerError = null
    child.once('exit', (code, signal) => {
      controllerExit = { code, signal }
    })
    child.once('error', error => {
      controllerError = error
    })
    const startupTimeout = resolveStartupTimeout(options.timeout)
    const startupDeadline = Date.now() + startupTimeout
    let lastStatus = null
    try {
      while (Date.now() < startupDeadline) {
        if (controllerError) {
          throw new Error(`AI verification controller failed to start: ${controllerError.message}`)
        }
        if (controllerExit) {
          throw new Error(
            `AI verification controller exited with ${
              controllerExit.signal !== null
                ? `signal ${controllerExit.signal}`
                : `code ${controllerExit.code ?? 'unknown'}`
            } during startup`
          )
        }
        let session
        try {
          session = JSON.parse(await readFile(sessionPath, 'utf8'))
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
          continue
        }
        if (session.controlUrl) {
          try {
            lastStatus = null
            lastStatus = await request(session, token, '/status')
            if (lastStatus.appExited) {
              throw new Error(startupFailureMessage(lastStatus, startupTimeout))
            }
          } catch (error) {
            if (lastStatus?.appExited) throw error
            // The controller can be briefly unavailable while its process starts.
          }
          if (lastStatus?.ready && (!record || lastStatus.windowClients.main)) {
            const recording = record
              ? await request(session, token, '/record-start', 'POST')
              : undefined
            console.log(
              JSON.stringify(
                { session: sessionPath, controlUrl: session.controlUrl, rolloutReplay, recording },
                null,
                2
              )
            )
            return
          }
        }
        await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
      }
      throw new Error(startupFailureMessage(lastStatus, startupTimeout))
    } catch (error) {
      await cleanupFailedStart(sessionPath, child.pid)
      throw error
    }
  }
  if (!options.session) throw new Error('--session is required')
  const session = JSON.parse(await readFile(options.session, 'utf8'))
  if (command === 'stop') {
    const { video } = await request(session, session.token, '/shutdown', 'POST')
    await stopOwnedSessionProcesses(session)
    await removeSessionAuthLink(session, options.session)
    if (video) console.log(video)
    return
  }
  if (command === 'record-start' || command === 'record-stop') {
    const result = await request(session, session.token, `/${command}`, 'POST')
    console.log(command === 'record-start' ? JSON.stringify(result, null, 2) : result.video)
    return
  }
  if (command === 'status') {
    console.log(JSON.stringify(await request(session, session.token, '/status'), null, 2))
    return
  }
  if (['devtools', 'performance-start', 'performance-stop'].includes(command)) {
    const client = await createDevtoolsClient(
      session.directory,
      resolveCommandTimeout(options.timeout)
    )
    let result
    if (command === 'devtools') {
      const input = options.file ? await readFile(options.file, 'utf8') : options.value
      if (!input) throw new Error('devtools requires --value JSON or --file PATH')
      result = await client(JSON.parse(input))
      if (options.output) {
        await writeDiagnosticFile(resolve(options.output), result)
        console.log(resolve(options.output))
        return
      }
    } else {
      const target = Number(options.target)
      if (!Number.isSafeInteger(target) || target <= 0)
        throw new Error('--target must be a webContents id')
      if (command === 'performance-stop' && !options.output) throw new Error('--output is required')
      result =
        command === 'performance-start'
          ? await startPerformanceRecording(client, session.directory, target)
          : await stopPerformanceRecording(
              client,
              session.directory,
              target,
              resolve(options.output)
            )
    }
    console.log(JSON.stringify(result, null, 2))
    return
  }
  const action = AI_VERIFY_ACTIONS[command]
  if (!action) {
    usage()
    process.exitCode = 2
    return
  }
  const selector = options.selector ?? (SELECTOR_OPTIONAL_COMMANDS.has(command) ? 'body' : null)
  if (!selector) throw new Error('--selector is required')
  const fileCommand = command === 'drop-file' || command === 'select-file'
  const dropFilePath = fileCommand ? options.file : undefined
  if (fileCommand && !dropFilePath) throw new Error('--file is required')
  const dropFileExtension = dropFilePath ? extname(dropFilePath).toLowerCase() : ''
  const dropFileMimeType =
    dropFileExtension === '.png'
      ? 'image/png'
      : dropFileExtension === '.jpg' || dropFileExtension === '.jpeg'
        ? 'image/jpeg'
        : dropFileExtension === '.txt'
          ? 'text/plain'
          : 'application/octet-stream'
  const requiresFreshClient = command === 'reload' || command === 'restart-core-dsh'
  const windowLabel = options.window ?? 'main'
  const previousReady = requiresFreshClient
    ? await request(session, session.token, '/status')
    : null
  const effectiveTimeoutMs = resolveCommandTimeout(options.timeout)
  const value = await request(session, session.token, '/command', 'POST', {
    action,
    windowLabel,
    selector,
    target: options.target,
    value: dropFilePath ? (await readFile(dropFilePath)).toString('base64') : options.value,
    filename: dropFilePath ? basename(dropFilePath) : undefined,
    mimeType: dropFilePath ? dropFileMimeType : undefined,
    key: options.key,
    text: options.text,
    visible: resolveOptionalBoolean(options.visible, 'visible'),
    stableMs: options.stable ? Number(options.stable) : undefined,
    timeoutMs: effectiveTimeoutMs,
  })
  if (requiresFreshClient) {
    await waitForFreshControlClient(
      session,
      session.token,
      previousReady?.windowClients?.[windowLabel],
      effectiveTimeoutMs,
      windowLabel
    )
  }
  if (
    command === 'capture' ||
    command === 'capture-browser' ||
    command === 'capture-popout' ||
    command === 'capture-workspace'
  ) {
    if (!options.output) throw new Error('--output is required')
    const prefix = 'data:image/png;base64,'
    if (!value.value?.startsWith(prefix)) throw new Error('Invalid screenshot payload')
    const outputPath = resolve(options.output)
    await mkdir(dirname(outputPath), { recursive: true })
    await writeFile(outputPath, Buffer.from(value.value.slice(prefix.length), 'base64'))
    console.log(outputPath)
    return
  }
  console.log(typeof value.value === 'string' ? value.value : JSON.stringify(value.value, null, 2))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(
      `${process.env.npm_lifecycle_event || 'wework:control'}: ${error.message ?? error}`
    )
    process.exitCode = 1
  })
}
