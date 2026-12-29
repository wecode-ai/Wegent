import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { packageDeviceConnectionRuntime } from '../../../scripts/package-connection-runtime.mjs'
import { prepareBundledRuntimeCache } from './bundled-runtime-cache.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { createPreparationObserver } from './preparation-progress.mjs'
import { SELECTED_DESKTOP_SEGMENT } from './shared.mjs'
import { openStandInSettings } from './stand-in-profile-navigation.mjs'

const execute = promisify(execFile)
const testId = id => `[data-testid=${JSON.stringify(id)}]`
const SHELL_CONNECTION_PACKAGE_ROOTS = [
  'packages/connection-host',
  'packages/coordination-runtime',
  'packages/executor-runtime',
  'packages/plugin-runtime',
]
const STATIC_CONNECTION_PACKAGE_ROOTS = [
  'packages/connection-dingtalk',
  'packages/connection-git',
  'packages/connection-runtime',
]
const REQUIRED_MANAGED_PACKAGE_NAMES = [
  '@wegent/dsh-connection-dingtalk',
  '@wegent/dsh-connection-git',
  '@wegent/dsh-connection-runtime',
]
const REQUIRED_MANAGED_PROVIDER_IDS = [
  '@wegent/dsh-connection-dingtalk/dingtalk',
  '@wegent/dsh-connection-runtime/email',
]
const INSTALLER_SCRIPT_PATH = fileURLToPath(
  new URL('../../../../executor/scripts/local_executor_install.sh', import.meta.url)
)
const INSTALLER_FUNCTIONS = [
  'fetch_url',
  'verify_archive_checksum',
  'resolve_install_owner_pid',
  'write_install_lock_metadata',
  'read_install_lock_pid',
  'release_owned_lock_dir',
  'try_acquire_kernel_install_flock',
  'clear_stale_install_lock_dir',
  'acquire_install_lock',
  'release_install_lock',
  'restore_install_entry',
  'install_runtime_archive',
  'verify_installation',
]

function packageCloudRuntime(runtimes, directory) {
  const client = process.env.WEWORK_E2E_SOCKET_IO_CLIENT
  return packageDeviceConnectionRuntime(
    runtimes,
    process.execPath,
    join(directory, 'connection-runtime'),
    client && join(dirname(client), 'collectors'),
    { shellOnly: true }
  )
}

export async function assertShellOnlyConnectionRuntime(connectionRuntimeDir) {
  const manifest = JSON.parse(
    await readFile(join(connectionRuntimeDir, 'connection-runtime.json'), 'utf8')
  )
  const packageRoots = manifest.packageRoots ?? []
  for (const required of SHELL_CONNECTION_PACKAGE_ROOTS) {
    assert.ok(
      packageRoots.includes(required),
      `Shell-only cloud connection runtime must retain ${required}: ${JSON.stringify(packageRoots)}`
    )
  }
  for (const forbidden of STATIC_CONNECTION_PACKAGE_ROOTS) {
    assert.equal(
      packageRoots.includes(forbidden),
      false,
      `Shell-only cloud connection runtime must exclude static connection package ${forbidden}`
    )
    await assert.rejects(
      access(join(connectionRuntimeDir, forbidden)),
      error => error?.code === 'ENOENT',
      `Shell-only cloud connection runtime must not materialize ${forbidden} on disk`
    )
  }
  return packageRoots
}

async function installPackagedProcessRuntime({
  binary,
  dwsSource,
  runtimes,
  delivery,
  resultDir,
  observe,
}) {
  const staging = join(resultDir, 'cloud-device-runtime-stage')
  const archive = join(resultDir, 'wegent-executor-runtime-e2e.tar.gz')
  const checksumPath = `${archive}.sha256`
  await mkdir(staging, { recursive: true })
  try {
    await observe('connection-runtime-package', () => packageCloudRuntime(runtimes, staging))
    await copyFile(binary, join(staging, basename(binary)))
    await copyFile(dwsSource, join(staging, 'dws'))
    await writeFile(join(staging, 'release.json'), JSON.stringify({ version: 'e2e' }) + '\n')
    await observe('connection-runtime-archive', () =>
      execute('tar', [
        '-czf',
        archive,
        '-C',
        staging,
        basename(binary),
        'dws',
        'connection-runtime',
        'release.json',
      ])
    )
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(archive)) hash.update(chunk)
    const sha256 = hash.digest('hex')
    await writeFile(checksumPath, `${sha256}  ${basename(archive)}\n`)

    const installerSource = await readFile(INSTALLER_SCRIPT_PATH, 'utf8')
    const functions = INSTALLER_FUNCTIONS.map(name => {
      const match = installerSource.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))
      assert.ok(match, `Missing installer function ${name} in local_executor_install.sh`)
      return match[0]
    }).join('\n')

    await execute(
      'bash',
      [
        '-c',
        `
        set -euo pipefail
        BINARY_NAME="$TEST_BINARY_NAME"
        INSTALL_DIR="$TEST_INSTALL_DIR"
        INSTALL_ASSET_KIND="runtime-archive"
        print_info() { :; }
        print_success() { :; }
        print_warning() { printf '%s\\n' "$*" >&2; }
        print_error() { printf '%s\\n' "$*" >&2; }
        ${functions}
        verify_archive_checksum "$TEST_ARCHIVE" "file://$TEST_CHECKSUM"
        install_runtime_archive "$TEST_ARCHIVE"
        verify_installation
        `,
      ],
      {
        env: {
          ...process.env,
          TEST_BINARY_NAME: basename(binary),
          TEST_INSTALL_DIR: delivery,
          TEST_ARCHIVE: archive,
          TEST_CHECKSUM: checksumPath,
        },
      }
    )

    assert.equal(
      (await readFile(join(delivery, '.install-mode'), 'utf8')).trim(),
      'runtime-archive',
      'Installed Process runtime bundle must commit runtime-archive mode'
    )
    const { stdout } = await execute(join(delivery, 'dws'), ['version', '--format', 'json'])
    const versionInfo = JSON.parse(stdout)
    assert.ok(
      typeof versionInfo?.version === 'string' && versionInfo.version.length > 0,
      `Installed Process dws binary must report a valid version: ${stdout}`
    )
  } finally {
    await rm(staging, { recursive: true, force: true })
    await rm(archive, { force: true })
    await rm(checksumPath, { force: true })
  }
}

export async function prepareCloudConnectionExecutor(binary, resultDir) {
  const observe = createPreparationObserver({ checkpoint: SELECTED_DESKTOP_SEGMENT })
  const resources = dirname(dirname(binary))
  const delivery = join(resultDir, 'cloud-device-bin')
  await mkdir(delivery)
  const runtimes =
    process.env.WEWORK_E2E_HARNESS_RUNTIME_ROOT ||
    (await prepareBundledRuntimeCache(resources, join(resultDir, 'cloud-device-runtimes')))
  const executable = join(delivery, basename(binary))
  const dws = process.platform === 'win32' ? 'dws.exe' : 'dws'
  const dwsSource = join(dirname(binary), dws)
  if (process.platform === 'win32') {
    await observe('connection-runtime-package', () => packageCloudRuntime(runtimes, delivery))
    await assertShellOnlyConnectionRuntime(join(delivery, 'connection-runtime'))
    await copyFile(binary, executable)
    await copyFile(dwsSource, join(delivery, dws))
    return executable
  }
  await observe('connection-runtime-install', () =>
    installPackagedProcessRuntime({ binary, dwsSource, runtimes, delivery, resultDir, observe })
  )
  await assertShellOnlyConnectionRuntime(join(delivery, 'connection-runtime'))
  return executable
}

async function readManagedPackagesAccountState(managedPackagesRoot, expectedRevision) {
  let entries
  try {
    entries = await readdir(managedPackagesRoot, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const accountDir = join(managedPackagesRoot, entry.name)
    try {
      const state = JSON.parse(await readFile(join(accountDir, 'state.json'), 'utf8'))
      if (state.schemaVersion === 1 && state.revision === expectedRevision) {
        return { accountDir, state }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return null
}

export async function verifyCloudManagedConnectionPackages({
  cloud,
  remoteRpc,
  resultDir,
  uiTimeoutMs,
}) {
  const shellOnlyPackageRoots = await assertShellOnlyConnectionRuntime(
    join(resultDir, 'cloud-device-bin', 'connection-runtime')
  )
  const stagedCatalog = cloud.managedConnectionPackagesCatalog
  assert.ok(
    stagedCatalog?.revision && Array.isArray(stagedCatalog.items),
    'Cloud backend must stage managed connection packages for shell-only cloud devices'
  )
  for (const pkgName of REQUIRED_MANAGED_PACKAGE_NAMES) {
    assert.ok(
      stagedCatalog.items.some(item => item.name === pkgName),
      `Staged managed connection catalog must include ${pkgName}`
    )
  }

  const headers = { Authorization: `Bearer ${cloud.authToken}` }
  const catalogResponse = await fetch(
    `${cloud.backendUrl}/api/users/me/managed-connection-packages`,
    {
      headers,
      signal: AbortSignal.timeout(uiTimeoutMs),
    }
  )
  assert.equal(
    catalogResponse.status,
    200,
    'Backend managed connection packages catalog endpoint must return HTTP 200'
  )
  const backendCatalog = await catalogResponse.json()
  assert.equal(backendCatalog.revision, stagedCatalog.revision)
  assert.deepEqual(backendCatalog.items, stagedCatalog.items)

  const cachedResponse = await fetch(
    `${cloud.backendUrl}/api/users/me/managed-connection-packages?revision=${encodeURIComponent(stagedCatalog.revision)}`,
    {
      headers,
      signal: AbortSignal.timeout(uiTimeoutMs),
    }
  )
  assert.equal(cachedResponse.status, 200)
  const cachedCatalog = await cachedResponse.json()
  assert.equal(cachedCatalog.revision, stagedCatalog.revision)
  assert.equal(
    cachedCatalog.items,
    null,
    'Managed connection catalog query with current revision must omit unchanged items'
  )

  const remoteCatalog = await until(
    () => remoteRpc('runtime.connections.catalog', {}),
    catalog =>
      REQUIRED_MANAGED_PROVIDER_IDS.every(providerId =>
        catalog?.items?.some(item => item.id === providerId)
      ),
    'Shell-only cloud device did not dynamically load backend-managed connection providers',
    uiTimeoutMs
  )

  const managedPackagesRoot = join(
    dirname(cloud.remoteCodexHome),
    'connections',
    'managed-packages'
  )
  const downloaded = await until(
    () => readManagedPackagesAccountState(managedPackagesRoot, stagedCatalog.revision),
    Boolean,
    'Shell-only cloud device did not persist verified managed connection package state on disk',
    uiTimeoutMs
  )
  for (const staged of stagedCatalog.items) {
    const installed = downloaded.state.items.find(item => item.key === staged.name)
    assert.ok(
      installed,
      `Cloud device managed packages state must include downloaded ${staged.name}`
    )
    assert.equal(installed.version, staged.version)
    assert.equal(installed.checksum, `sha256:${staged.sha256}`)
    assert.equal(installed.bytes, staged.bytes)
  }
  const verifiedProviders = REQUIRED_MANAGED_PROVIDER_IDS.filter(providerId =>
    remoteCatalog.items.some(item => item.id === providerId)
  )
  assert.deepEqual(verifiedProviders, REQUIRED_MANAGED_PROVIDER_IDS)
  return {
    shellOnlyPackageRoots,
    revision: stagedCatalog.revision,
    packageKeys: downloaded.state.items.map(item => item.key),
    verifiedProviders,
  }
}

export async function verifyCloudDingTalkConnection(
  control,
  uiTimeoutMs,
  { cloud, remoteRpc, resultDir } = {}
) {
  const managedPackagesEvidence =
    cloud && remoteRpc && resultDir
      ? await verifyCloudManagedConnectionPackages({ cloud, remoteRpc, resultDir, uiTimeoutMs })
      : null
  await openStandInSettings(control)
  await control.command('clickWhenEnabled', testId('stand-in-primary-connections-open'))
  await control.command('clickWhenEnabled', testId('stand-in-add-dingtalk-connection'), {
    timeoutMs: uiTimeoutMs,
  })
  // A fresh cloud device can need the plugin or account authorization.
  const dingTalkControls = [
    testId('stand-in-install-dependencies-@wegent/dsh-connection-dingtalk/dingtalk'),
    testId('stand-in-dingtalk-authorization'),
    testId('stand-in-dingtalk-add-scope'),
  ].join(', ')
  await control.command('waitFor', dingTalkControls, { visible: true, timeoutMs: uiTimeoutMs })
  assert.equal(
    await control.command('getElementCount', testId('stand-in-connections-retry')),
    '0',
    'Opening DingTalk on the cloud assistant must load its provider without a request error'
  )
  await control.command('clickWhenEnabled', testId('stand-in-primary-profile-close'))
  return managedPackagesEvidence
}
