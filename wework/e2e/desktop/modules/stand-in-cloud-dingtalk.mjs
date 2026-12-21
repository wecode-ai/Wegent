import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { packageDeviceConnectionRuntime } from '../../../scripts/package-connection-runtime.mjs'
import { prepareBundledRuntimeCache } from './bundled-runtime-cache.mjs'
import { openStandInSettings } from './stand-in-profile-navigation.mjs'

const execute = promisify(execFile)
const testId = id => `[data-testid=${JSON.stringify(id)}]`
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
    client && join(dirname(client), 'collectors')
  )
}

async function installPackagedProcessRuntime({ binary, dwsSource, runtimes, delivery, resultDir }) {
  const staging = join(resultDir, 'cloud-device-runtime-stage')
  const archive = join(resultDir, 'wegent-executor-runtime-e2e.tar.gz')
  const checksumPath = `${archive}.sha256`
  await mkdir(staging, { recursive: true })
  try {
    await packageCloudRuntime(runtimes, staging)
    await copyFile(binary, join(staging, basename(binary)))
    await copyFile(dwsSource, join(staging, 'dws'))
    await writeFile(join(staging, 'release.json'), JSON.stringify({ version: 'e2e' }) + '\n')
    await execute('tar', [
      '-czf',
      archive,
      '-C',
      staging,
      basename(binary),
      'dws',
      'connection-runtime',
      'release.json',
    ])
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
    await packageCloudRuntime(runtimes, delivery)
    await copyFile(binary, executable)
    await copyFile(dwsSource, join(delivery, dws))
    return executable
  }
  await installPackagedProcessRuntime({ binary, dwsSource, runtimes, delivery, resultDir })
  return executable
}

export async function verifyCloudDingTalkConnection(control, uiTimeoutMs) {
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
}
