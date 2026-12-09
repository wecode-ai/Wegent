import assert from 'node:assert/strict'
import { copyFile, mkdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { packageDeviceConnectionRuntime } from '../../../scripts/package-connection-runtime.mjs'
import { prepareBundledRuntimeCache } from './bundled-runtime-cache.mjs'
import { openStandInSettings } from './stand-in-profile-navigation.mjs'

const testId = id => `[data-testid=${JSON.stringify(id)}]`

export async function prepareCloudConnectionExecutor(binary, resultDir) {
  const resources = dirname(dirname(binary))
  const delivery = join(resultDir, 'cloud-device-bin')
  await mkdir(delivery)
  const runtimes =
    process.env.WEWORK_E2E_HARNESS_RUNTIME_ROOT ||
    (await prepareBundledRuntimeCache(resources, join(resultDir, 'cloud-device-runtimes')))
  await packageDeviceConnectionRuntime(
    runtimes,
    process.execPath,
    join(delivery, 'connection-runtime')
  )
  const executable = join(delivery, basename(binary))
  await copyFile(binary, executable)
  const dws = process.platform === 'win32' ? 'dws.exe' : 'dws'
  await copyFile(join(dirname(binary), dws), join(delivery, dws))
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
