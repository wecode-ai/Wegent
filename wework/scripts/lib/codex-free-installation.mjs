import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import { cp, lstat, readFile, readlink, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const WINDOWS_CODEX_FILENAMES = ['codex.exe', 'codex.cmd', 'codex.bat', 'codex.com']

export function desktopResourceDirectory(appBinary, platform = process.platform) {
  return resolve(
    dirname(appBinary),
    ...(platform === 'darwin' ? ['..', 'Resources'] : ['resources'])
  )
}

async function assertAbsent(path) {
  try {
    await lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  throw new Error(`Codex-free verification found a bundled Codex asset at ${path}`)
}

async function assertNoSystemFallbackCodex(environment, platform) {
  const candidates = []
  if (platform === 'darwin') {
    for (const app of ['ChatGPT.app', 'Codex.app']) {
      candidates.push(join('/Applications', app, 'Contents', 'Resources', 'codex'))
    }
  }
  if (platform === 'win32') {
    // The native resolver checks these locations even when the process PATH omits them.
    const directories = []
    const home = process.platform === 'win32' ? homedir() : undefined
    for (const userProfile of new Set([environment.USERPROFILE, home])) {
      if (!userProfile) continue
      directories.push(join(userProfile, 'AppData', 'Roaming', 'npm'))
      directories.push(join(userProfile, '.cargo', 'bin'))
    }
    const localAppData = environment.LOCALAPPDATA
    if (localAppData) directories.push(join(localAppData, 'npm'))
    for (const directory of directories) {
      for (const filename of WINDOWS_CODEX_FILENAMES) {
        candidates.push(join(directory, filename))
      }
    }
  }
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate)).isFile()) continue
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    throw new Error(`Codex-free verification found a system fallback executable at ${candidate}`)
  }
}

export async function assertCodexFreeInstallation(
  resources,
  environment = process.env,
  platform = process.platform
) {
  if (
    Object.entries(environment).some(
      ([key, value]) =>
        ['CODEX_BINARY_PATH', 'CODEX_BIN', 'WEWORK_E2E_CODEX_BIN'].includes(
          platform === 'win32' ? key.toUpperCase() : key
        ) && value?.trim()
    )
  ) {
    throw new Error('Codex-free verification requires no Codex executable override')
  }
  await assertNoSystemFallbackCodex(environment, platform)
  const manifest = JSON.parse(await readFile(join(resources, 'components.json'), 'utf8'))
  if (!manifest.components || Object.hasOwn(manifest.components, 'codex')) {
    throw new Error(
      'Codex-free verification requires an installation manifest without a Codex component'
    )
  }
  await Promise.all([
    assertAbsent(join(resources, 'codex')),
    assertAbsent(join(resources, 'bin', 'codex')),
    ...WINDOWS_CODEX_FILENAMES.map(filename => assertAbsent(join(resources, 'bin', filename))),
  ])
  const lookup =
    platform === 'win32'
      ? spawnSync('where.exe', ['codex'], { env: environment })
      : spawnSync('/usr/bin/which', ['codex'], { env: environment })
  if (lookup.error || (lookup.status !== 0 && lookup.status !== 1)) {
    throw new Error('Could not inspect Codex availability in the verification process PATH')
  }
  if (lookup.status === 0) {
    throw new Error(
      'Codex-free verification requires an isolated environment without Codex on PATH'
    )
  }
  return manifest
}

export async function assertCodexFreeDesktopBuild(build, environment, platform = process.platform) {
  const appBinary = await realpath(build.appBinary)
  const resources = desktopResourceDirectory(build.appBinary, platform)
  const resourcesPath = desktopResourceDirectory(appBinary, platform)
  if (!(await lstat(build.appBinary)).isFile() || (await realpath(resources)) !== resourcesPath) {
    throw new Error('Codex-free desktop E2E requires the app and resources in the same package')
  }
  const manifest = await assertCodexFreeInstallation(resourcesPath, environment, platform)
  const bundledExecutor = platform === 'win32' ? 'bin/wegent-executor.exe' : 'bin/wegent-executor'
  const executorPath = join(resourcesPath, bundledExecutor)
  if (
    manifest.components.executor?.path !== bundledExecutor ||
    (build.executorBinary && (await realpath(build.executorBinary)) !== executorPath) ||
    (await realpath(executorPath)) !== executorPath ||
    !(await stat(executorPath)).isFile()
  ) {
    throw new Error('Codex-free desktop E2E requires the Executor packaged in the same app')
  }
  return executorPath
}

export async function assertCodexFreeDesktopLaunch(
  appBinary,
  environment,
  platform = process.platform
) {
  const executorPath = await assertCodexFreeDesktopBuild({ appBinary }, environment, platform)
  for (const [key, value] of Object.entries(environment)) {
    const name = platform === 'win32' ? key.toUpperCase() : key
    if (
      !['WEWORK_EXECUTOR_PATH', 'WEWORK_EXECUTOR_SIDECAR', 'WEGENT_EXECUTOR_BINARY'].includes(name)
    )
      continue
    const override = value?.trim()
    if (override && (!isAbsolute(override) || (await realpath(override)) !== executorPath)) {
      throw new Error(`Codex-free desktop launch requires the packaged Executor in ${key}`)
    }
  }

  // The app may otherwise activate a previously downloaded component over the bundle.
  const dataDirectory =
    environment.WEWORK_COMPONENT_DATA_DIRECTORY?.trim() || environment.WEWORK_USER_DATA_DIR?.trim()
  if (!dataDirectory || !isAbsolute(dataDirectory)) {
    throw new Error('Codex-free desktop launch requires an explicit component data directory')
  }
  let state
  try {
    state = JSON.parse(
      await readFile(join(dataDirectory, 'managed-components', 'state.json'), 'utf8')
    )
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  for (const set of [state?.current, state?.pending, state?.previous]) {
    if (set?.components?.executor || set?.components?.codex) {
      throw new Error('Codex-free desktop launch cannot use a managed Codex or Executor component')
    }
  }
}

export async function prepareCodexFreeLinuxCheckpoint(environment, destination) {
  const appName = basename(environment.WEWORK_E2E_APP_BIN)
  const source = await realpath(dirname(environment.WEWORK_E2E_APP_BIN))
  const appBinary = join(destination, appName)
  const resources = desktopResourceDirectory(appBinary, 'linux')
  const executorBinary = join(resources, 'bin', 'wegent-executor')
  const manifestPath = join(resources, 'components.json')
  const ignored = [
    join('resources', 'codex'),
    join('resources', 'bin', 'codex'),
    join('resources', 'bin', 'codex.exe'),
  ]
  const included = path => !ignored.some(name => path === name || path.startsWith(name + sep))

  // Require the entry points and resource metadata to belong to this package.
  for (const path of [appName, 'resources/components.json', 'resources/bin/wegent-executor']) {
    const file = join(source, path)
    if (!(await lstat(file)).isFile() || (await realpath(file)) !== file) {
      throw new Error(`Codex-free desktop E2E requires a regular packaged file at ${path}`)
    }
  }
  const sourceExecutor = join(source, 'resources', 'bin', 'wegent-executor')
  if ((await realpath(environment.WEWORK_E2E_EXECUTOR_BIN)) !== sourceExecutor) {
    throw new Error('Codex-free desktop E2E requires the source Executor packaged in the app')
  }
  await cp(source, destination, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
    async filter(path) {
      if (!included(relative(source, path))) return false
      if (!(await lstat(path)).isSymbolicLink()) return true
      const target = relative(source, await realpath(path))
      if (
        isAbsolute(await readlink(path)) ||
        isAbsolute(target) ||
        target === '..' ||
        target.startsWith('..' + sep) ||
        !included(target)
      ) {
        throw new Error(`Codex-free desktop E2E cannot copy an escaping package link: ${path}`)
      }
      return true
    },
  })
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  delete manifest.components.codex
  await writeFile(manifestPath, JSON.stringify(manifest))

  const nextEnvironment = {
    ...environment,
    WEWORK_E2E_APP_BIN: appBinary,
    WEWORK_E2E_EXECUTOR_BIN: executorBinary,
    WEWORK_E2E_WITHOUT_CODEX: '1',
  }
  delete nextEnvironment.WEWORK_E2E_CODEX_BIN
  delete nextEnvironment.CODEX_BINARY_PATH
  delete nextEnvironment.CODEX_BIN
  await assertCodexFreeDesktopBuild({ appBinary, executorBinary }, nextEnvironment, 'linux')
  return nextEnvironment
}
