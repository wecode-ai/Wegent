import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  CHECKPOINT_RESOURCES,
  SCENARIO_ONLY_CHECKPOINTS,
  DESKTOP_CHECKPOINTS,
  MACOS_ONLY_CHECKPOINTS,
  DESKTOP_CHECKPOINT_CI_HOSTS,
  CODEX_FREE_ONLY_CHECKPOINTS,
  DESKTOP_CHECKPOINT_GROUPS,
  desktopCheckpointArgs,
  expandDesktopCheckpoints,
  needsDesktopBackend,
} from './checkpoints.mjs'
import {
  isResourceExclusiveCheckpoint,
  linuxCoreCheckpointResources,
  runWithCheckpointResources,
} from './checkpoint-scheduler.mjs'
import { UPGRADE_DIAGNOSTIC_CHECKPOINTS, rejectFailedReleaseCheckpoint } from './upgrade-suite.mjs'
import { checkpointScenarioEnv } from './checkpoint-scenario-env.mjs'
import { readFailureSummary, rejectRecordedCheckpointFailure } from './checkpoint-result.mjs'
import { stopProcessGroup } from './process-lifecycle.mjs'
import { createXvfbDisplayAllocator, prepareXvfbSocketDirectory } from './xvfb-display.mjs'
import {
  consumeCheckpointProgress,
  createCheckpointWatchdog,
  validateCheckpointWatchdog,
} from './checkpoint-watcher.mjs'
import { resolveDesktopCodexBinary } from './modules/desktop-build-flows.mjs'
import {
  compactInactiveDesktopE2EResults,
  resolveDesktopE2EResultRoot,
} from './result-retention.mjs'
import {
  prepareDesktopE2EBuild,
  resolvePackagedDesktopE2EBuild,
} from '../../scripts/lib/desktop-e2e-build.mjs'
import { runCommandToLog } from '../../scripts/lib/command-log.mjs'
import {
  assertCodexFreeDesktopBuild,
  prepareCodexFreeLinuxCheckpoint,
} from '../../scripts/lib/codex-free-installation.mjs'
import { prepareSharedHarnessRuntime } from './modules/bundled-runtime-cache.mjs'

const HEARTBEAT_INTERVAL_MS = 30_000
const DEFAULT_CHECKPOINT_TIMEOUT_MS = 15 * 60_000
const DEFAULT_OUTPUT_SILENCE_TIMEOUT_MS = 6 * 60_000
const DEFAULT_PARALLEL_CHECKPOINTS = 1
const COMPOSITE_CHECKPOINTS = DESKTOP_CHECKPOINT_GROUPS
const DEFAULT_DESKTOP_CHECKPOINTS = DESKTOP_CHECKPOINTS.filter(
  checkpoint =>
    !MACOS_ONLY_CHECKPOINTS.has(checkpoint) &&
    !COMPOSITE_CHECKPOINTS.has(checkpoint) &&
    !CODEX_FREE_ONLY_CHECKPOINTS.has(checkpoint)
)
const scriptDir = dirname(fileURLToPath(import.meta.url))
const weworkDir = resolve(scriptDir, '..', '..')
const taskFlowPath = join(scriptDir, 'task-flow.e2e.mjs')
const isolatedXvfbPath = join(scriptDir, 'run-with-xvfb.sh')
const openboxPath = join(scriptDir, 'run-with-openbox.sh')
const keyringPath = join(scriptDir, 'run-with-keyring.sh')
const cliArgs = process.argv.slice(2)
const args = cliArgs[0] === '--' ? cliArgs.slice(1) : cliArgs
const requestedArgs = []
const realModels = []
for (let index = 0; index < args.length; index++) {
  if (args[index] === '--real-model') {
    const model = args[++index]?.trim()
    if (!model || model.startsWith('--')) throw new Error('--real-model requires a model ID')
    realModels.push(model)
  } else {
    requestedArgs.push(args[index])
  }
}
if (
  realModels.length &&
  (requestedArgs.join(' ') !== '--segment model-compatibility' || process.env.CI)
) {
  throw new Error('Use --segment model-compatibility --real-model MODEL_ID on a local machine')
}
const allocateXvfbDisplay = createXvfbDisplayAllocator()
let realModelInterrupted = false

function readPositiveIntegerEnvironmentValue(name, fallbackMs) {
  const configured = Number(process.env[name])
  return Number.isSafeInteger(configured) && configured > 0 ? configured : fallbackMs
}

const checkpointWatchdogBudgets = validateCheckpointWatchdog({
  totalTimeoutMs: readPositiveIntegerEnvironmentValue(
    'WEWORK_E2E_CHECKPOINT_TIMEOUT_MS',
    DEFAULT_CHECKPOINT_TIMEOUT_MS
  ),
  outputSilenceTimeoutMs: readPositiveIntegerEnvironmentValue(
    'WEWORK_E2E_OUTPUT_SILENCE_TIMEOUT_MS',
    DEFAULT_OUTPUT_SILENCE_TIMEOUT_MS
  ),
})

function formatDuration(durationMs) {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`
}

function signalCheckpointProcess(child, signal) {
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill(signal)
    return
  }
  if (!Number.isInteger(child.pid)) return
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error
  }
}

/** Run one checkpoint with an isolated display and retain fully drained failure evidence. */
export function runTaskFlow(
  args,
  env,
  label,
  {
    commandArgs = null,
    stopGroup = stopProcessGroup,
    watchdogBudgets = checkpointWatchdogBudgets,
  } = {}
) {
  return new Promise((resolvePromise, reject) => {
    const startedAt = Date.now()
    let lastOutputAt = startedAt
    let resultDir = null
    let outputTail = ''
    let stderrTail = ''
    let stdoutProgressTail = ''
    let stderrProgressTail = ''
    const isolateDisplay = process.platform === 'linux' && env.WEWORK_E2E_ISOLATED_XVFB === 'true'
    const childCommand = isolateDisplay ? 'sh' : process.execPath
    const childCommandArgs = commandArgs ?? [
      ...(isolateDisplay
        ? [
            isolatedXvfbPath,
            'dbus-run-session',
            '--',
            'sh',
            keyringPath,
            'sh',
            openboxPath,
            process.execPath,
          ]
        : []),
      taskFlowPath,
      ...args,
    ]
    const childEnvironment = isolateDisplay
      ? { ...env, WEWORK_E2E_XVFB_SERVER_NUM: String(allocateXvfbDisplay()) }
      : env
    const child = spawn(childCommand, childCommandArgs, {
      env: childEnvironment,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })

    let watchdogReason = null
    let cleanupPromise = null
    const startCleanup = () => {
      cleanupPromise ??= stopGroup(child).catch(error => error)
      return cleanupPromise
    }
    let finished = false
    const finish = async ({ code = 1, signal = null } = {}) => {
      if (finished) return
      finished = true
      clearInterval(heartbeat)
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', interrupt)
      watchdog.stop()
      const cleanup = await startCleanup()
      let cleanupError = null
      if (cleanup instanceof Error) {
        cleanupError = cleanup
        console.error(
          `[desktop-e2e] ${label} process group cleanup failed: ${cleanup.stack ?? cleanup}`
        )
      }
      let result = {
        code,
        durationMs: Date.now() - startedAt,
        resultDir,
        signal,
        stderrTail,
        ...(watchdogReason
          ? { watchdogError: `checkpoint watchdog expired: ${JSON.stringify(watchdogReason)}` }
          : {}),
      }
      if (watchdogReason || cleanupError) {
        result = {
          ...result,
          code: 1,
          ...(cleanupError
            ? { cleanupError: `process group cleanup failed: ${cleanupError.message}` }
            : {}),
        }
      }
      try {
        resolvePromise(await rejectRecordedCheckpointFailure(result))
      } catch (error) {
        reject(error)
      }
    }
    const watchdog = createCheckpointWatchdog({
      label,
      startedAt,
      totalTimeoutMs: watchdogBudgets.totalTimeoutMs,
      outputSilenceTimeoutMs: watchdogBudgets.outputSilenceTimeoutMs,
      onExpired: reason => {
        watchdogReason = reason
        console.error(
          `[desktop-e2e] ${label} watchdog expired: ${JSON.stringify(reason)}; terminating its process group`
        )
        startCleanup().then(() => finish())
      },
    })
    const forward = (chunk, destination, streamName) => {
      const observedAt = Date.now()
      const text = chunk.toString()
      if (streamName === 'stderr') {
        const consumed = consumeCheckpointProgress(stderrProgressTail, text)
        stderrProgressTail = consumed.tail
        if (consumed.progress) watchdog.observeProgress(observedAt)
      } else {
        const consumed = consumeCheckpointProgress(stdoutProgressTail, text)
        stdoutProgressTail = consumed.tail
        if (consumed.progress) watchdog.observeProgress(observedAt)
      }
      destination.write(text)
      outputTail = `${outputTail}${text}`.slice(-12_000)
      watchdog.observeOutput(observedAt)
      lastOutputAt = observedAt
      const resultDirMatch = outputTail.match(
        /\[desktop-e2e] (?:temporary )?result directory: ([^\r\n]+)/
      )
      if (resultDirMatch) resultDir = resultDirMatch[1].trim()
      if (streamName === 'stderr') stderrTail = `${stderrTail}${text}`.slice(-12_000)
    }
    const interrupt = signal => {
      if (!realModels.length) {
        process.off('SIGINT', interrupt)
        process.off('SIGTERM', interrupt)
      }
      realModelInterrupted = true
      signalCheckpointProcess(child, signal)
      if (!realModels.length) process.kill(process.pid, signal)
    }
    process.on('SIGINT', interrupt)
    process.on('SIGTERM', interrupt)
    child.stdout.on('data', chunk => forward(chunk, process.stdout))
    child.stderr.on('data', chunk => forward(chunk, process.stderr, 'stderr'))

    const heartbeat = setInterval(() => {
      const now = Date.now()
      console.log(
        `[desktop-e2e] ${label} still running: elapsed=${formatDuration(now - startedAt)}, last-output=${formatDuration(now - lastOutputAt)} ago`
      )
    }, HEARTBEAT_INTERVAL_MS)

    child.once('error', error => {
      clearInterval(heartbeat)
      watchdog.stop()
      reject(error)
    })
    // Drain startup stderr before capturing failure details; exit can precede it.
    child.once('close', (code, signal) => {
      finish({ code: code ?? 1, signal })
    })
  })
}

function annotateCheckpointFailure(checkpoint, failure) {
  if (process.env.GITHUB_ACTIONS !== 'true') return
  const message = `[${checkpoint}] ${failure}`
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A')
  console.error(`::error title=Desktop checkpoint failed::${message}`)
}

async function runDesktopBuild({
  command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
  args = ['run', 'ai:verify:electron:build'],
  environment = process.env,
  label = 'Desktop build',
  logPath = join(weworkDir, 'test-results', 'desktop-e2e', `desktop-build-${process.pid}.log`),
} = {}) {
  const startedAt = Date.now()
  console.log(`[desktop-e2e] ${label} started. Full log: ${logPath}`)
  const heartbeat = setInterval(() => {
    console.log(
      `[desktop-e2e] ${label} still running: elapsed=${formatDuration(Date.now() - startedAt)}`
    )
  }, HEARTBEAT_INTERVAL_MS)

  let result
  try {
    result = await runCommandToLog({
      args,
      command,
      cwd: weworkDir,
      env: environment,
      logPath,
    })
  } finally {
    clearInterval(heartbeat)
  }

  if (result.code !== 0) {
    console.error(
      `[desktop-e2e] ${label} failed: ${result.signal ? `signal=${result.signal}` : `exit=${result.code}`}. Full log: ${logPath}`
    )
    if (result.tail.trim()) {
      console.error(`[desktop-e2e] ${label} output tail:\n${result.tail.trimEnd()}`)
    }
    throw new Error(`${label} exited with code ${result.code}`)
  }
  console.log(
    `[desktop-e2e] ${label} passed: duration=${formatDuration(Date.now() - startedAt)}. Full log: ${logPath}`
  )
}

function requirePrebuiltUpgradePair(checkpoints, environment) {
  if (
    checkpoints.some(value => UPGRADE_DIAGNOSTIC_CHECKPOINTS.includes(value)) &&
    !environment.WEWORK_E2E_UPGRADE_PAIR
  )
    throw new Error(
      'Upgrade checkpoints require a prebuilt source/target pair; this test task never builds packages'
    )
}

function usesLinuxCoreCodexFreeCopy(environment) {
  return (
    process.platform === 'linux' &&
    environment.CI === 'true' &&
    environment.WEWORK_E2E_PARALLEL_SCOPE === 'core' &&
    environment.WEWORK_E2E_WITHOUT_CODEX !== '1'
  )
}

async function sharedBuildEnvironment(
  environment = process.env,
  selectedCheckpoints,
  copyCodexFreeCheckpoints = false
) {
  if (process.platform === 'linux' && environment.WEWORK_E2E_ISOLATED_XVFB === 'true') {
    await prepareXvfbSocketDirectory()
  }
  let nextEnvironment = environment
  const selected =
    selectedCheckpoints ??
    requestedParallelCheckpoints(requestedArgs) ??
    requestedCheckpointRange(requestedArgs) ??
    []
  const codexFreeCheckpoints = selected.filter(checkpoint =>
    CODEX_FREE_ONLY_CHECKPOINTS.has(checkpoint)
  )
  if (
    codexFreeCheckpoints.length &&
    !copyCodexFreeCheckpoints &&
    environment.WEWORK_E2E_WITHOUT_CODEX !== '1'
  ) {
    throw new Error(
      `These checkpoints require WEWORK_E2E_WITHOUT_CODEX=1: ${codexFreeCheckpoints.join(', ')}`
    )
  }
  const upgradeRequested = selected.some(value => UPGRADE_DIAGNOSTIC_CHECKPOINTS.includes(value))
  requirePrebuiltUpgradePair(selected, environment)
  if (upgradeRequested) {
    const pairPath = resolve(environment.WEWORK_E2E_UPGRADE_PAIR)
    const pair = JSON.parse(await readFile(pairPath, 'utf8'))
    nextEnvironment = {
      ...environment,
      ...(selected.every(value => UPGRADE_DIAGNOSTIC_CHECKPOINTS.includes(value))
        ? {
            WEWORK_E2E_APP_BIN: pair.from.executable,
            WEWORK_E2E_EXECUTOR_BIN: pair.from.executor,
            WEWORK_E2E_CODEX_BIN: pair.from.codex,
          }
        : {}),
      WEWORK_E2E_UPGRADE_SOURCE_APP_BIN: pair.from.executable,
      WEWORK_E2E_UPGRADE_SOURCE_EXECUTOR_BIN: pair.from.executor,
      WEWORK_E2E_UPGRADE_PAIR: pairPath,
    }
  }
  const withoutCodex = nextEnvironment.WEWORK_E2E_WITHOUT_CODEX === '1'
  if (
    withoutCodex &&
    (!nextEnvironment.WEWORK_E2E_APP_BIN || !nextEnvironment.WEWORK_E2E_EXECUTOR_BIN)
  ) {
    throw new Error('Codex-free desktop E2E requires a prebuilt app and Executor')
  }
  const [build, codexBinary] = await Promise.all([
    prepareDesktopE2EBuild({
      environment: nextEnvironment,
      runBuild: upgradeRequested
        ? () => {
            throw new Error('Upgrade checkpoints require prebuilt desktop binaries')
          }
        : runDesktopBuild,
      weworkDir,
    }),
    withoutCodex ? undefined : resolveDesktopCodexBinary(nextEnvironment),
  ])
  if (withoutCodex) await assertCodexFreeDesktopBuild(build, nextEnvironment)
  console.log(
    `[desktop-e2e] shared build ready: app=${build.appBinary}, executor=${build.executorBinary}, codex=${codexBinary ?? 'absent'}`
  )
  return {
    ...nextEnvironment,
    WEWORK_E2E_APP_BIN: build.appBinary,
    WEWORK_E2E_CODEX_BIN: codexBinary,
    WEWORK_E2E_EXECUTOR_BIN: build.executorBinary,
  }
}

function requestedCheckpointRange(args) {
  if (args.length !== 2) return null
  const [flag, checkpoint] = args
  if (flag === '--segment') return expandDesktopCheckpoints([checkpoint])
  if (flag === '--from-segment') {
    if (CODEX_FREE_ONLY_CHECKPOINTS.has(checkpoint)) {
      throw new Error(`Select the Codex-free checkpoint with --segment ${checkpoint}`)
    }
    const startCheckpoint = COMPOSITE_CHECKPOINTS.get(checkpoint)?.[0] ?? checkpoint
    const startIndex = DEFAULT_DESKTOP_CHECKPOINTS.indexOf(startCheckpoint)
    if (startIndex < 0) return null
    return DEFAULT_DESKTOP_CHECKPOINTS.slice(startIndex)
  }
  return null
}

function requestedParallelCheckpoints(args) {
  if (args.length !== 2 || args[0] !== '--parallel-segments') return null
  const checkpoints = args[1]
    .split(',')
    .map(value => value.trim())
    .filter(Boolean)
  if (checkpoints.length === 0) {
    throw new Error('--parallel-segments requires at least one checkpoint')
  }
  const expanded = expandDesktopCheckpoints(checkpoints)
  for (const checkpoint of expanded) {
    if (!DESKTOP_CHECKPOINTS.includes(checkpoint)) {
      throw new Error(`Unknown desktop E2E checkpoint: ${checkpoint}`)
    }
  }
  return expanded
}

function parallelCheckpointLimit() {
  const value = Number(process.env.WEWORK_E2E_PARALLEL_CHECKPOINTS ?? DEFAULT_PARALLEL_CHECKPOINTS)
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error('WEWORK_E2E_PARALLEL_CHECKPOINTS must be a positive integer')
  }
  return value
}

function parallelCheckpointArgs(checkpoint) {
  const scope = process.env.WEWORK_E2E_PARALLEL_SCOPE ?? 'cloud'
  return desktopCheckpointArgs(checkpoint, scope)
}

async function runRequestedArgs() {
  const parallelCheckpoints = requestedParallelCheckpoints(requestedArgs)
  if (parallelCheckpoints) return runParallelCheckpoints(parallelCheckpoints)

  const checkpoints = requestedCheckpointRange(requestedArgs)
  if (checkpoints) return runCheckpoints(checkpoints)

  const label = requestedArgs.join(' ') || 'desktop task flow'
  const sharedEnv = await sharedBuildEnvironment()
  const segmentIndex = requestedArgs.indexOf('--segment')
  const checkpoint = segmentIndex >= 0 ? requestedArgs[segmentIndex + 1] : undefined
  const env = segmentIndex >= 0 ? checkpointScenarioEnv(sharedEnv, checkpoint) : sharedEnv
  const args = SCENARIO_ONLY_CHECKPOINTS.has(checkpoint)
    ? requestedArgs.filter(argument => argument !== '--cloud-only')
    : requestedArgs
  console.log(`[desktop-e2e] START ${label}`)
  const result = await runTaskFlow(args, env, label)
  if (result.code === 0) {
    console.log(
      `[desktop-e2e] PASS ${label}: duration=${formatDuration(result.durationMs)}, assertion-errors=none${result.resultDir ? `, evidence=${result.resultDir}` : ''}`
    )
    return
  }
  const failure = await readFailureSummary(result)
  annotateCheckpointFailure(label, failure)
  console.error(
    `[desktop-e2e] FAIL ${label}: duration=${formatDuration(result.durationMs)}, ${result.signal ? `signal=${result.signal}` : `exit=${result.code}`}, error=${failure}${result.resultDir ? `, evidence=${result.resultDir}` : ''}`
  )
  process.exitCode = result.code
}

async function runParallelCheckpoints(checkpoints) {
  const sharedRuntimeDirectory = await mkdtemp(join(tmpdir(), 'wework-e2e-shared-'))
  try {
    const copyCodexFreeCheckpoints = usesLinuxCoreCodexFreeCopy(process.env)
    const baseEnvironment = await sharedBuildEnvironment(
      process.env,
      checkpoints,
      copyCodexFreeCheckpoints
    )
    const workerCount = Math.min(parallelCheckpointLimit(), checkpoints.length)
    const scope = baseEnvironment.WEWORK_E2E_PARALLEL_SCOPE
    const linuxCI =
      process.platform === 'linux' &&
      baseEnvironment.CI === 'true' &&
      ['core', 'cloud'].includes(scope)
    let backendCount = 0
    if (linuxCI) {
      for (const checkpoint of checkpoints) {
        if (needsDesktopBackend(checkpoint, scope)) backendCount++
        if (backendCount === 2) break
      }
    }
    const prepareBackend = backendCount > 1
    // Unpacking the cold image while other Electron workers use SQLite can
    // stall the entire runner. Share the pull with the other setup steps.
    const prepareImage =
      backendCount > 0 && workerCount > 1 && !baseEnvironment.WEWORK_E2E_LEGACY_ROOT
    const prepared = await Promise.allSettled([
      checkpoints.every(checkpoint => UPGRADE_DIAGNOSTIC_CHECKPOINTS.includes(checkpoint))
        ? null
        : baseEnvironment.WEWORK_E2E_HARNESS_RUNTIME_ROOT?.trim() ||
          prepareSharedHarnessRuntime(baseEnvironment.WEWORK_E2E_APP_BIN, sharedRuntimeDirectory),
      prepareBackend
        ? runDesktopBuild({
            command: 'uv',
            args: ['sync', '--project', resolve(weworkDir, '..', 'backend'), '--locked'],
            environment: baseEnvironment,
            label: 'Shared Backend Python environment',
            logPath: join(sharedRuntimeDirectory, 'backend-python.log'),
          })
        : null,
      prepareImage
        ? runDesktopBuild({
            command: 'bash',
            args: ['../.github/scripts/start-e2e-legacy.sh', '--prepare-image'],
            environment: baseEnvironment,
            label: 'Shared Legacy backend image',
            logPath: join(sharedRuntimeDirectory, 'backend-image.log'),
          })
        : null,
    ])
    for (const result of prepared) {
      if (result.status === 'rejected') throw result.reason
    }
    const sharedHarnessRuntime = prepared[0].value
    const sharedEnv = {
      ...baseEnvironment,
      ...(sharedHarnessRuntime ? { WEWORK_E2E_HARNESS_RUNTIME_ROOT: sharedHarnessRuntime } : {}),
      ...(prepareBackend ? { WEWORK_E2E_BACKEND_DEPENDENCIES_READY: 'true' } : {}),
      WEWORK_E2E_PORT_REGISTRY_DIR: sharedRuntimeDirectory,
    }
    const failures = []
    const activeCheckpoints = new Set()
    const logActivity = (event, checkpoint) => {
      console.log(
        `[desktop-e2e-schedule] ${JSON.stringify({
          timestamp: new Date().toISOString(),
          event,
          checkpoint,
          workerCount,
          activeCount: activeCheckpoints.size,
          activeCheckpoints: [...activeCheckpoints],
        })}`
      )
    }
    console.log(
      `[desktop-e2e] Running ${checkpoints.length} checkpoints with ${workerCount} parallel workers`
    )

    const linuxCore =
      process.platform === 'linux' && process.env.WEWORK_E2E_PARALLEL_SCOPE === 'core'
    const schedulingCheckpoint = checkpoint =>
      CODEX_FREE_ONLY_CHECKPOINTS.has(checkpoint)
        ? (DESKTOP_CHECKPOINT_CI_HOSTS.get(checkpoint) ?? checkpoint)
        : checkpoint
    await runWithCheckpointResources({
      checkpoints,
      workerCount,
      resourceFor: checkpoint => {
        if (linuxCore) return linuxCoreCheckpointResources(schedulingCheckpoint(checkpoint))
        return process.platform === 'darwin' ? CHECKPOINT_RESOURCES.get(checkpoint) : []
      },
      exclusiveFor: checkpoint =>
        isResourceExclusiveCheckpoint(schedulingCheckpoint(checkpoint), linuxCore),
      run: async checkpoint => {
        const checkpointEnvironment =
          copyCodexFreeCheckpoints &&
          (checkpoint === 'acp-conversation' || CODEX_FREE_ONLY_CHECKPOINTS.has(checkpoint))
            ? await prepareCodexFreeLinuxCheckpoint(
                sharedEnv,
                join(sharedRuntimeDirectory, `codex-free-${checkpoint}`)
              )
            : sharedEnv
        const env = checkpointScenarioEnv(checkpointEnvironment, checkpoint)
        delete env.WEWORK_E2E_CONTROL_SERVER_PORT
        delete env.WEWORK_E2E_MODEL_SERVER_PORT
        console.log(`\n[desktop-e2e] START ${checkpoint}`)
        activeCheckpoints.add(checkpoint)
        logActivity('start', checkpoint)
        let result
        try {
          result = await runTaskFlow(parallelCheckpointArgs(checkpoint), env, checkpoint)
        } finally {
          activeCheckpoints.delete(checkpoint)
          logActivity('end', checkpoint)
        }
        if (result.code === 0) {
          console.log(
            `[desktop-e2e] PASS ${checkpoint}: duration=${formatDuration(result.durationMs)}, assertion-errors=none${result.resultDir ? `, evidence=${result.resultDir}` : ''}`
          )
          return
        }
        const failure = await readFailureSummary(result)
        annotateCheckpointFailure(checkpoint, failure)
        failures.push({ checkpoint, failure, ...result })
        console.error(
          `[desktop-e2e] FAIL ${checkpoint}: duration=${formatDuration(result.durationMs)}, ${result.signal ? `signal=${result.signal}` : `exit=${result.code}`}, error=${failure}${result.resultDir ? `, evidence=${result.resultDir}` : ''}`
        )
        // A failed pair cannot authorize an edge; retain diagnostics and try the next source.
        if (workerCount === 1) rejectFailedReleaseCheckpoint(checkpoint, result)
      },
    })
    if (failures.length === 0) {
      console.log('\n[desktop-e2e] All parallel checkpoints passed.')
      return
    }

    console.error('\n[desktop-e2e] Parallel checkpoint failure summary:')
    for (const failure of failures) {
      console.error(
        `- ${failure.checkpoint}: ${failure.failure}${failure.resultDir ? ` (${failure.resultDir})` : ''}`
      )
    }
    process.exitCode = 1
  } finally {
    await rm(sharedRuntimeDirectory, { recursive: true, force: true })
  }
}

async function runCheckpoints(checkpoints, environment = process.env) {
  const sharedEnv = await sharedBuildEnvironment(environment, checkpoints)
  const failures = []

  for (const checkpoint of checkpoints) {
    const env = checkpointScenarioEnv({ ...sharedEnv }, checkpoint)
    console.log(`\n[desktop-e2e] START ${checkpoint}`)
    const args = desktopCheckpointArgs(checkpoint)
    const result = await runTaskFlow(args, env, checkpoint)

    if (result.code === 0) {
      console.log(
        `[desktop-e2e] PASS ${checkpoint}: duration=${formatDuration(result.durationMs)}, assertion-errors=none${result.resultDir ? `, evidence=${result.resultDir}` : ''}`
      )
      continue
    }

    const failure = await readFailureSummary(result)
    annotateCheckpointFailure(checkpoint, failure)
    failures.push({ checkpoint, failure, ...result })
    console.error(
      `[desktop-e2e] FAIL ${checkpoint}: duration=${formatDuration(result.durationMs)}, ${result.signal ? `signal=${result.signal}` : `exit=${result.code}`}, error=${failure}${result.resultDir ? `, evidence=${result.resultDir}` : ''}`
    )
  }

  if (failures.length === 0) {
    console.log('\n[desktop-e2e] All checkpoints passed.')
    return
  }

  console.error('\n[desktop-e2e] Checkpoint failure summary:')
  for (const failure of failures) {
    console.error(
      `- ${failure.checkpoint}: ${failure.failure}${failure.resultDir ? ` (${failure.resultDir})` : ''}`
    )
  }
  process.exitCode = 1
}

async function runAllCheckpoints() {
  await runCheckpoints(DEFAULT_DESKTOP_CHECKPOINTS)
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMainModule) {
  requirePrebuiltUpgradePair(
    requestedParallelCheckpoints(requestedArgs) ?? requestedCheckpointRange(requestedArgs) ?? [],
    process.env
  )
  const previousResults = await compactInactiveDesktopE2EResults(
    resolveDesktopE2EResultRoot(weworkDir)
  )
  if (previousResults.compacted > 0) {
    console.log(`[desktop-e2e] compacted ${previousResults.compacted} previous result directories`)
  }
}

function collectModelReportRows(report) {
  const failures = []
  const rows = report.map(({ failure, ...row }) => {
    if (failure) {
      const label = row.check ? row.model + ' / ' + row.check : row.model
      failures.push(label + ': ' + failure.split('\n')[0])
    }
    return row
  })
  return { rows, failures }
}

function cacheHitPercent(inputTokens, cachedInputTokens) {
  return inputTokens > 0 ? Number(((100 * cachedInputTokens) / inputTokens).toFixed(2)) : null
}

if (isMainModule && realModels.length) {
  const resultRoot = await mkdtemp(join(tmpdir(), 'wework-model-compatibility-'))
  const report = new Map()
  const checkReport = []
  try {
    const environment = {
      ...process.env,
      WEWORK_E2E_REAL_MODEL_PROFILE: resolve(
        process.env.WEWORK_USER_DATA_DIR ||
          join(
            process.env.WEGENT_WORKBENCH_HOME || join(homedir(), '.wegent', 'workbench'),
            'wework',
            'default',
            'user-data'
          )
      ),
      WEWORK_E2E_REAL_MODEL_CODEX_HOME: resolve(
        process.env.WEGENT_NATIVE_CODEX_HOME || join(homedir(), '.codex')
      ),
      WEWORK_E2E_RESULT_ROOT: resultRoot,
      WEWORK_E2E_BACKGROUND_WINDOW: '0',
    }
    if (!environment.WEWORK_E2E_APP_BIN && !environment.WEWORK_E2E_EXECUTOR_BIN) {
      const { appBinary, executorBinary } = resolvePackagedDesktopE2EBuild(weworkDir)
      const built = await Promise.all([access(appBinary), access(executorBinary)]).then(
        () => true,
        () => false
      )
      if (built)
        Object.assign(environment, {
          WEWORK_E2E_APP_BIN: appBinary,
          WEWORK_E2E_EXECUTOR_BIN: executorBinary,
        })
    }
    const checkpoint = 'model-compatibility'
    const shared = await sharedBuildEnvironment(environment, [checkpoint])
    for (const model of new Set(realModels)) {
      const env = checkpointScenarioEnv({ ...shared, WEWORK_E2E_REAL_MODEL: model }, checkpoint)
      const result = await runTaskFlow(desktopCheckpointArgs(checkpoint), env, model)
      let inputTokens = 0
      let cachedInputTokens = 0
      let measuredTurns = 0
      let totalTokens = 0
      if (result.resultDir) {
        const checks = await readFile(
          join(result.resultDir, 'model-compatibility-checks.json'),
          'utf8'
        ).then(JSON.parse, error => {
          if (error.code !== 'ENOENT') throw error
          return []
        })
        for (const { usage, ...check } of checks) {
          if (usage) {
            inputTokens += usage.input_tokens
            cachedInputTokens += usage.cached_input_tokens
            measuredTurns++
            totalTokens += usage.total_tokens
          }
          checkReport.push({
            model,
            ...check,
            ...usage,
            cacheHitPercent: cacheHitPercent(usage?.input_tokens, usage?.cached_input_tokens),
          })
        }
      }
      report.set(model, {
        model,
        status: result.code === 0 ? 'passed' : 'failed',
        seconds: Math.round(result.durationMs / 1000),
        measuredTurns,
        inputTokens,
        cachedInputTokens,
        totalTokens,
        cacheHitPercent: cacheHitPercent(inputTokens, cachedInputTokens),
        ...(result.code === 0 ? {} : { failure: await readFailureSummary(result) }),
      })
      if (realModelInterrupted || result.signal) break
    }
  } catch (error) {
    for (const model of realModels) {
      if (!report.has(model))
        report.set(model, { model, status: 'blocked', failure: String(error) })
    }
  } finally {
    for (const model of realModels) {
      if (!report.has(model)) report.set(model, { model, status: 'cancelled' })
    }
    const { rows, failures } = collectModelReportRows([...checkReport, ...report.values()])
    if (checkReport.length) console.table(rows.slice(0, checkReport.length))
    console.table(rows.slice(checkReport.length))
    if (failures.length) console.error(failures.join('\n'))
    if ([...report.values()].some(entry => entry.status !== 'passed')) process.exitCode = 1
    await rm(resultRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
} else if (isMainModule && requestedArgs.length > 0) {
  await runRequestedArgs()
} else if (isMainModule) {
  await runAllCheckpoints()
}
