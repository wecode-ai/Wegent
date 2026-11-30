#!/usr/bin/env node

import assert from 'node:assert/strict'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

import identityModule from '../electron/scripts/build-identity.cjs'
import { runCommandToLog } from './lib/command-log.mjs'
import {
  assertUninstallCommandBelongs,
  assertWindowsInstalledFiles,
  collectWindowsInstallLocations,
  collectWindowsUninstallEntries,
  defaultWindowsUninstallDisplayName,
  installerArguments,
  normalizeWindowsUninstallCommand,
  productWindowsInstallEntries,
  waitForWindowsUninstallEntry,
  windowsInstallLocationFromEntry,
} from './lib/windows-installer-lifecycle.mjs'

const { resolveBuildIdentity } = identityModule
const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const weworkDirectory = resolve(scriptDirectory, '..')
const repositoryDirectory = resolve(weworkDirectory, '..')
const [installerArgument, version, installDirectoryArgument, resultDirectoryArgument] =
  process.argv.slice(2)

if (!installerArgument || !version || !installDirectoryArgument || !resultDirectoryArgument) {
  throw new Error(
    'Usage: verify-windows-installer-lifecycle.mjs <installer.exe> <version> <install-directory> <result-directory>'
  )
}
if (process.platform !== 'win32' || process.arch !== 'arm64') {
  throw new Error('Windows ARM64 installer lifecycle verification requires native Windows ARM64')
}

const installer = resolve(installerArgument)
const installDirectory = resolve(installDirectoryArgument)
const resultDirectory = resolve(resultDirectoryArgument)
const identity = resolveBuildIdentity()
const expectedInstaller = `WeWork_${version}_windows_arm64-setup.exe`
const uninstallDisplayNames = [defaultWindowsUninstallDisplayName(identity.productName, version)]
const evidencePath = join(resultDirectory, 'installer-lifecycle-result.json')
const startupResultRoot = join(resultDirectory, 'release-package-startup')
const evidence = {
  schemaVersion: 1,
  startedAt: new Date().toISOString(),
  installer,
  installerName: expectedInstaller,
  version,
  architecture: process.arch,
  installDirectory,
  stages: {},
  uninstallEntries: [],
  remainingInstallEntries: [],
  remainingInstallLocations: [],
  startup: null,
  cleanup: null,
}
let evidenceWritePromise = Promise.resolve()

await rm(resultDirectory, { recursive: true, force: true })
await mkdir(resultDirectory, { recursive: true })

async function persistEvidencePatch(patch) {
  Object.assign(evidence, patch)
  evidenceWritePromise = evidenceWritePromise.then(() =>
    writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`)
  )
  await evidenceWritePromise
}

async function persistLifecycleFailure(error) {
  await persistEvidencePatch({
    finishedAt: new Date().toISOString(),
    status: 'failed',
    error: error instanceof Error ? error.message : String(error),
  })
}

try {
  await stat(installer)
  const resultFromInstall = relative(installDirectory, resultDirectory)
  assert.ok(
    resultFromInstall.startsWith('..') || isAbsolute(resultFromInstall),
    'Lifecycle evidence must be stored outside the installation directory'
  )
  assert.equal(
    isAbsolute(installer) && installer.endsWith(expectedInstaller),
    true,
    `Expected the formal ARM64 installer ${expectedInstaller}: ${installer}`
  )

  const preexisting = productWindowsInstallEntries(
    await collectWindowsUninstallEntries(),
    identity.productName
  )
  if (preexisting.length > 0) {
    throw new Error(
      `Refusing to replace an existing Windows installation: ${preexisting
        .map(entry => entry.RegistryPath ?? entry.DisplayName)
        .join(', ')}`
    )
  }
  const preexistingLocations = await collectWindowsInstallLocations({
    applicationId: identity.identifier,
  })
  if (preexistingLocations.length > 0) {
    throw new Error(
      `Refusing to replace existing product installation metadata: ${preexistingLocations
        .map(entry => entry.RegistryPath)
        .join(', ')}`
    )
  }
  await rm(installDirectory, { recursive: true, force: true })
} catch (error) {
  await persistLifecycleFailure(error)
  throw error
}

let entry = null
let codexBinary = null
let failure = null

try {
  evidence.stages.install = await runStage('install', async () => {
    const result = await runCommandToLog({
      command: installer,
      args: installerArguments(installDirectory),
      cwd: dirname(installer),
      env: process.env,
      logPath: join(resultDirectory, 'install.log'),
    })
    assert.equal(
      result.code,
      0,
      `Windows NSIS installer exited with ${result.code}: ${result.tail}`
    )
    return { code: result.code, signal: result.signal }
  })

  evidence.stages.registry = await runStage('registry', async () => {
    entry = await waitForWindowsUninstallEntry({
      displayName: identity.productName,
      displayNames: uninstallDisplayNames,
      version,
      attempts: 120,
      delayMs: 1000,
    })
    assert.equal(
      win32.normalize(windowsInstallLocationFromEntry(entry)).toLowerCase(),
      win32.normalize(installDirectory).toLowerCase(),
      'Windows installer ignored the requested installation directory'
    )
    assertUninstallCommandBelongs(entry, installDirectory)
    const installLocations = await collectWindowsInstallLocations({
      applicationId: identity.identifier,
    })
    assert.ok(
      installLocations.some(
        location =>
          win32.normalize(location.InstallLocation).toLowerCase() ===
          win32.normalize(installDirectory).toLowerCase()
      ),
      'Windows installer did not register its application installation directory'
    )
    evidence.uninstallEntries.push(entry)
    return { entry, installLocations }
  })

  evidence.stages.pe = await runStage('pe', async () => {
    const components = JSON.parse(
      await readFile(join(installDirectory, 'resources', 'components.json'), 'utf8')
    )
    const codexRoot = join(installDirectory, 'resources', components.components.codex.path)
    const codexRuntime = JSON.parse(
      await readFile(join(codexRoot, 'WEGENT_CODEX_BINARY.json'), 'utf8')
    )
    codexBinary = join(codexRoot, codexRuntime.binaryPath)
    return assertWindowsInstalledFiles({
      installLocation: installDirectory,
      executableName: identity.executableName,
      componentFiles: [codexBinary, join(dirname(codexBinary), 'codex-code-mode-host.exe')],
    })
  })

  evidence.stages.startup = await runStage('startup', async () => {
    const result = await runCommandToLog({
      command: process.execPath,
      args: [
        join(weworkDirectory, 'e2e', 'desktop', 'run-checkpoints.mjs'),
        '--segment',
        'release-package-startup',
      ],
      cwd: repositoryDirectory,
      env: {
        ...process.env,
        WEWORK_E2E_APP_BIN: join(installDirectory, `${identity.executableName}.exe`),
        WEWORK_E2E_CODEX_BIN: codexBinary,
        WEWORK_E2E_EXECUTOR_BIN: join(installDirectory, 'resources', 'bin', 'wegent-executor.exe'),
        WEWORK_E2E_INSTALLED_RELEASE: '1',
        WEWORK_E2E_REQUIRE_RELEASE_PACKAGE: '1',
        WEWORK_E2E_RESULT_ROOT: startupResultRoot,
        WEWORK_E2E_DESKTOP_READY_TIMEOUT_MS: '600000',
        WEWORK_E2E_STEP_TIMEOUT_MS: '30000',
      },
      logPath: join(resultDirectory, 'release-package-startup.log'),
    })
    evidence.startup = { code: result.code, signal: result.signal }
    assert.equal(
      result.code,
      0,
      `Installed release-package-startup checkpoint exited with ${result.code}: ${result.tail}`
    )
    return evidence.startup
  })
} catch (error) {
  failure = error
} finally {
  if (entry) {
    evidence.cleanup = await uninstallAndVerify(entry)
    if (evidence.cleanup.status !== 'passed' && !failure) {
      failure = new Error(evidence.cleanup.error)
    }
  } else if (evidence.stages.install?.status === 'passed') {
    // The installer may exit after placing files but before exposing its
    // uninstall entry. Recover the registered entry before teardown so a slow
    // registry write cannot leave an isolated installation behind.
    try {
      entry = await waitForWindowsUninstallEntry({
        displayName: identity.productName,
        displayNames: uninstallDisplayNames,
        version,
        attempts: 10,
        delayMs: 1000,
      })
      evidence.uninstallEntries.push(entry)
      evidence.cleanup = await uninstallAndVerify(entry)
      if (evidence.cleanup.status !== 'passed' && !failure) {
        failure = new Error(evidence.cleanup.error)
      }
    } catch (cleanupLookupError) {
      evidence.cleanup = {
        status: 'failed',
        error:
          cleanupLookupError instanceof Error
            ? cleanupLookupError.message
            : String(cleanupLookupError),
      }
      failure ??= cleanupLookupError
    }
  }
  if (!entry && (await pathExists(installDirectory))) {
    try {
      await rm(installDirectory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
      evidence.cleanup = {
        status: 'failed',
        error: `Windows uninstall metadata was unavailable; removed isolated directory ${installDirectory}`,
      }
    } catch (cleanupError) {
      evidence.cleanup = {
        status: 'failed',
        error: `Windows uninstall metadata was unavailable and the isolated directory could not be removed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      }
    }
    failure ??= new Error(evidence.cleanup.error)
  }
  const remainingLocations = await collectWindowsInstallLocations({
    applicationId: identity.identifier,
  })
  evidence.remainingInstallLocations = remainingLocations
  if (remainingLocations.length > 0) {
    failure ??= new Error(
      `Windows uninstall left product installation metadata: ${remainingLocations
        .map(entry => entry.RegistryPath)
        .join(', ')}`
    )
  }
  if (entry && evidence.cleanup?.status === 'passed' && (await pathExists(installDirectory))) {
    evidence.cleanup = {
      ...evidence.cleanup,
      status: 'failed',
      error: `Windows uninstall left the installation directory behind: ${installDirectory}`,
    }
    failure ??= new Error(evidence.cleanup.error)
  }
}

const remainingInstallEntries = productWindowsInstallEntries(
  await collectWindowsUninstallEntries(),
  identity.productName
)
evidence.remainingInstallEntries = remainingInstallEntries.filter(
  entry => entry.DisplayVersion === version
)
if (remainingInstallEntries.length > 0) {
  failure ??= new Error(
    `Windows uninstall left registered entries: ${remainingInstallEntries
      .map(entry => `${entry.DisplayName} (${entry.RegistryPath})`)
      .join(', ')}`
  )
}
evidence.finishedAt = new Date().toISOString()
evidence.status = failure ? 'failed' : 'passed'
evidence.error = failure ? failure.message : null
await persistEvidencePatch({})

if (failure) {
  console.error(failure.message)
  process.exitCode = 1
} else {
  console.log(`Verified Windows ARM64 NSIS install, startup, and uninstall: ${evidencePath}`)
}

async function runStage(name, action) {
  const startedAt = Date.now()
  try {
    const result = await action()
    return { status: 'passed', elapsedMs: Date.now() - startedAt, result }
  } catch (error) {
    evidence.stages[name] = {
      status: 'failed',
      elapsedMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    }
    throw error
  }
}

async function uninstallAndVerify(registeredEntry) {
  const startedAt = Date.now()
  try {
    const command = registeredEntry.QuietUninstallString || registeredEntry.UninstallString
    const parsed = normalizeWindowsUninstallCommand(command)
    const args = windowsCommandArguments(parsed.arguments)
    if (!args.some(argument => argument.toLowerCase() === '/s')) args.push('/S')
    const result = await runCommandToLog({
      command: parsed.executable,
      args,
      cwd: dirname(parsed.executable),
      env: process.env,
      logPath: join(resultDirectory, 'uninstall.log'),
    })
    assert.equal(
      result.code,
      0,
      `Windows NSIS uninstaller exited with ${result.code}: ${result.tail}`
    )
    await waitForRemoval(registeredEntry.RegistryPath, installDirectory)
    return {
      status: 'passed',
      elapsedMs: Date.now() - startedAt,
      code: result.code,
      signal: result.signal,
    }
  } catch (error) {
    return {
      status: 'failed',
      elapsedMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function windowsCommandArguments(value) {
  const args = []
  let current = ''
  let quoted = false
  for (const character of value) {
    if (character === '"') {
      quoted = !quoted
    } else if (/\s/.test(character) && !quoted) {
      if (current) {
        args.push(current)
        current = ''
      }
    } else {
      current += character
    }
  }
  if (current) args.push(current)
  return args
}

async function waitForRemoval(registryPath, directory) {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    const remaining = await collectWindowsUninstallEntries()
    const registered = remaining.some(item => item.RegistryPath === registryPath)
    const directoryExists = await pathExists(directory)
    if (!registered && !directoryExists) return
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1000))
  }
  throw new Error(`Windows uninstall left ${registryPath} or ${directory} behind`)
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}
