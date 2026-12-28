import assert from 'node:assert/strict'
import { testId } from './plugin-regression-fixture.mjs'
import { readFile, waitForLogPattern } from './shared.mjs'

const identity = testId('device-management-identity')
const inventory = testId('device-plugins-inventory')
const catalog = testId('device-auth-catalog')
const failure = testId('device-auth-load-error')

async function openDeviceConnections(control, deviceId) {
  await control.command('clickWhenEnabled', testId('cloud-work-select-' + deviceId))
  await control.command('clickWhenEnabled', testId('device-management-open-' + deviceId))
  await control.command('waitFor', identity, { text: deviceId, visible: true })
  await control.command('waitFor', inventory, { visible: true })
  await control.command('clickWhenEnabled', testId('device-management-tab-auth'))
}

async function selectDevice(control, deviceId) {
  await control.command('clickWhenEnabled', testId('device-management-select'))
  await control.command('clickWhenEnabled', testId('device-management-select-option-' + deviceId))
  await control.command('waitFor', identity, { text: deviceId, visible: true })
}

async function closeDeviceManagement(control) {
  await control.command('clickWhenEnabled', testId('device-management-close'))
  await control.command('waitFor', testId('device-management-dialog'), { visible: false })
}

// This fixture runs a standalone Executor without a connection host. Only the
// desktop supplies connections, even though both devices can report plugins.
export async function verifyDeviceManagementScope(control, { remote, local, offline }) {
  await openDeviceConnections(control, remote)
  await control.command('waitFor', failure, { text: '连接服务暂不可用', visible: true })
  await control.command('waitFor', testId('device-auth-retry'), { visible: true })
  assert.equal(
    Number(await control.command('getElementCount', catalog)),
    0,
    'A missing connection host must not be presented as a successful catalog'
  )
  await selectDevice(control, local)
  await control.command('waitFor', catalog, { visible: true })
  await control.command('waitFor', failure, { visible: false })
  await selectDevice(control, offline)
  await control.command('waitFor', testId('device-management-offline'), { visible: true })
  assert.equal(
    Number(await control.command('getElementCount', [inventory, catalog, failure].join(', '))),
    0,
    'Switching to an offline device retained another device’s plugins or connections'
  )
  await closeDeviceManagement(control)
}

// Run the successful remote read against the packaged connection runtime already
// used for account authorization. A local catalog cannot satisfy this assertion.
export async function verifyRemoteDeviceConnections(control, deviceId, runtimeLog) {
  const fromOffset = (await readFile(runtimeLog, 'utf8')).length
  await control.command('navigate', 'body', { value: '/cloud-work' })
  await openDeviceConnections(control, deviceId)
  await control.command('waitFor', catalog, { visible: true })
  await waitForLogPattern(
    runtimeLog,
    /runtime:rpc responded .*method=runtime\.connections\.catalog ok=true/,
    { fromOffset }
  )
  await control.command('waitFor', identity, { text: deviceId, visible: true })
  await control.command('waitFor', failure, { visible: false })
  await closeDeviceManagement(control)
}
