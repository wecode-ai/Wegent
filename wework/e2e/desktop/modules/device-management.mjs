import assert from 'node:assert/strict'
import { getSingleElementMetrics } from './conversation-layout.mjs'
import { testId } from './plugin-regression-fixture.mjs'
import { waitForWorkbenchDebugState } from './workspace-flows.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_SEND_BUTTON_SELECTOR,
  CLOUD_DEVICE_ID,
  readFile,
  selectE2EModel,
  waitForLogPattern,
} from './shared.mjs'

const identity = testId('device-management-identity')
const inventory = testId('device-plugins-inventory')
const skillsInventory = testId('device-skills-inventory')
const catalog = testId('device-auth-catalog')
const failure = testId('device-auth-load-error')
const dialogAlert = testId('device-management-dialog') + ' [role="alert"]'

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
  await verifyDeviceSkillsLoaded(control)
  await control.command('clickWhenEnabled', testId('device-management-tab-auth'))
  await selectDevice(control, local)
  await control.command('waitFor', catalog, { visible: true })
  await control.command('waitFor', failure, { visible: false })
  await selectDevice(control, offline)
  await control.command('waitFor', testId('device-management-offline'), { visible: true })
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        [inventory, skillsInventory, catalog, failure].join(', ')
      )
    ),
    0,
    'Switching to an offline device retained another device’s plugins, skills or connections'
  )
  await closeDeviceManagement(control)
  await verifyMarketplaceScope(control, { remote, local, offline })
}

// Run the successful remote read against the packaged connection runtime already
// used for account authorization. A local catalog cannot satisfy this assertion.
export async function verifyRemoteDeviceConnections(control, deviceId, runtimeLog, fixture) {
  const fromOffset = (await readFile(runtimeLog, 'utf8')).length
  await control.command('navigate', 'body', { value: '/cloud-work' })
  await openDeviceConnections(control, deviceId)
  await expectRemoteCatalog(control, deviceId, runtimeLog, fromOffset)
  await verifyRemoteAndCloudSkills(control, deviceId, fixture)
  await closeDeviceManagement(control)

  await openMarketplace(control, deviceId)
  const marketOffset = (await readFile(runtimeLog, 'utf8')).length
  await openMarketDeviceMenu(control)
  await control.command('clickWhenEnabled', testId('plugin-device-auth'), { visible: true })
  await expectRemoteCatalog(control, deviceId, runtimeLog, marketOffset)
  await closeDeviceManagement(control)
  await verifyCloudPlugin(control, fixture)
  await verifyCloudTrial(control, fixture)
  await verifyInstallFromCloudView(control, fixture)
  await control.command('clickWhenEnabled', testId('plugins-search-clear-button'))
  await selectMarketDevice(control, fixture.local)
  await control.command('waitFor', testId('plugins-installed-strip'), { visible: true })
}

async function expectRemoteCatalog(control, deviceId, runtimeLog, fromOffset) {
  await control.command('waitFor', catalog, { visible: true })
  await waitForLogPattern(
    runtimeLog,
    /runtime:rpc responded .*method=runtime\.connections\.catalog ok=true/,
    { fromOffset }
  )
  await control.command('waitFor', identity, { text: deviceId, visible: true })
  await control.command('waitFor', failure, { visible: false })
}

async function verifyDeviceSkillsLoaded(control, expectedText) {
  await control.command('clickWhenEnabled', testId('device-management-tab-skills'))
  await control.command(
    'waitFor',
    skillsInventory + ' > div',
    expectedText ? { text: expectedText, visible: true } : { visible: true }
  )
  assert.equal(
    Number(await control.command('getElementCount', dialogAlert, { visible: true })),
    0,
    'Loading device Skills reported an error'
  )
  return JSON.parse(await control.command('snapshot', skillsInventory)).text
}

async function verifyRemoteAndCloudSkills(control, remoteDeviceId, fixture) {
  const remoteSkillsText = await verifyDeviceSkillsLoaded(control, fixture.remoteSkillName)
  assert.equal(
    remoteSkillsText.includes(fixture.remoteSkillPath),
    true,
    'Remote device Skills did not read from the remote device Codex home'
  )
  assert.equal(
    remoteSkillsText.includes(fixture.cloudSkillName),
    false,
    'Remote device Skills unexpectedly included another cloud device’s skill'
  )
  await selectDevice(control, CLOUD_DEVICE_ID)
  await control.command('waitFor', skillsInventory + ' > div', {
    text: fixture.cloudSkillName,
    visible: true,
  })
  assert.equal(
    Number(await control.command('getElementCount', dialogAlert, { visible: true })),
    0,
    'Loading Skills on an online cloud device reported an error'
  )
  const cloudSkillsText = JSON.parse(await control.command('snapshot', skillsInventory)).text
  assert.equal(
    cloudSkillsText.includes(fixture.cloudSkillPath),
    true,
    'Cloud device Skills did not read from the cloud device Codex home'
  )
  assert.equal(
    cloudSkillsText.includes(fixture.remoteSkillName),
    false,
    'Cloud device Skills unexpectedly included another remote device’s skill'
  )
  await selectDevice(control, remoteDeviceId)
}

const marketSearch = testId('plugins-search-input')
const forDevice = (id, device) => testId(id) + `[data-device-id="${device}"]`
const deviceHeader = device => forDevice('plugin-device-header', device)
const deviceInventory = (device, state) =>
  forDevice('plugin-device-inventory', device) + `[data-state="${state}"]`

async function openMarketplace(control, device) {
  await control.command('clickWhenEnabled', testId('plugins-button'))
  const back = testId('plugin-detail-back-button')
  await control.command('waitFor', [marketSearch, back].join(', '), { visible: true })
  await control.command('clickIfPresent', back)
  await control.command('waitFor', marketSearch, { visible: true })
  await control.command('waitFor', deviceHeader(device), { visible: true })
}

async function openMarketDeviceMenu(control) {
  await control.command('clickWhenEnabled', testId('plugin-device-select'))
  await control.command('waitFor', testId('plugin-device-select-menu'), { visible: true })
}

async function chooseDeviceOption(control, device) {
  await control.command('clickWhenEnabled', testId('plugin-device-select-option-' + device))
  await control.command('waitFor', deviceHeader(device), { visible: true })
}

async function selectMarketDevice(control, device) {
  await openMarketDeviceMenu(control)
  await chooseDeviceOption(control, device)
}

async function openSyncConfirmation(control, remote) {
  await openMarketDeviceMenu(control)
  await control.command('clickWhenEnabled', testId('plugin-device-sync'), { visible: true })
  await control.command('waitFor', identity, { text: remote, visible: true })
  await control.command('waitFor', testId('device-plugin-receipts'), { visible: true })
  await control.command('clickWhenEnabled', testId('device-plugin-sync'))
  const description = '#device-plugin-sync-confirm-description'
  await control.command('waitFor', description, { text: remote, visible: true })
  await control.command('waitFor', description, { text: '所有受管插件', visible: true })
  for (const id of ['device-plugin-sync-confirm-cancel-button', 'device-plugin-sync-confirm']) {
    const button = await getSingleElementMetrics(control, testId(id), id)
    assert.ok(button.hitTestVisible, id + ' must be clickable inside the device dialog')
  }
}

// The last Cloud Work selection is offline. Recover via the marketplace picker,
// preserving the active search and isolating the local and remote inventories.
async function verifyMarketplaceScope(control, { remote, local, offline }) {
  await openMarketplace(control, offline)
  await control.command('waitFor', deviceHeader(offline), { text: '这台设备已离线', visible: true })
  await selectMarketDevice(control, local)
  const localStrip = testId('plugins-installed-strip')
  await control.command('waitFor', localStrip, { visible: true })
  const query = 'wework-device-unmatched-query'
  await control.command('fill', marketSearch, { value: query })
  await control.command('waitFor', testId('plugins-search-result-count'), {
    text: '0',
    visible: true,
  })
  await selectMarketDevice(control, remote)
  assert.equal(await control.command('getValue', marketSearch), query)
  await control.command('clickWhenEnabled', testId('plugins-search-clear-button'))
  await control.command('waitFor', deviceInventory(remote, 'ready') + ' ' + localStrip, {
    visible: true,
  })
  await openSyncConfirmation(control, remote)
  await control.command('clickWhenEnabled', testId('device-plugin-sync-confirm-cancel-button'))
  await control.command('waitFor', '#device-plugin-sync-confirm-description', { visible: false })
  await closeDeviceManagement(control)

  await control.command('clickWhenEnabled', testId('plugins-manage-button'))
  await control.command(
    'waitFor',
    forDevice('plugin-management-remote-list', remote) + '[aria-busy=false]',
    {
      visible: true,
    }
  )
  await control.command('waitFor', deviceHeader(remote), { visible: true })
  await control.command('clickWhenEnabled', testId('plugin-management-back-button'))
  await control.command('waitFor', deviceInventory(remote, 'ready'), { visible: true })
  await selectMarketDevice(control, offline)
  await control.command('waitFor', deviceHeader(offline), { text: '这台设备已离线', visible: true })
  await openMarketDeviceMenu(control)
  const stale = [
    deviceInventory(remote, 'ready'),
    localStrip,
    testId('plugin-device-sync') + ':enabled',
    testId('plugin-device-auth') + ':enabled',
  ]
  assert.equal(
    Number(await control.command('getElementCount', stale.join(', '), { visible: true })),
    0,
    'The offline marketplace exposed another device’s inventory or active controls'
  )
  await chooseDeviceOption(control, local)
  await control.command('waitFor', localStrip, { visible: true })
}

async function verifyCloudTrial(control, { pluginId, ordinaryMessage, modelResponseTimeoutMs }) {
  await control.command(
    'clickWhenEnabled',
    testId('plugin-device-status-' + pluginId) + '[data-state="installed"]'
  )
  await control.command('clickWhenEnabled', 'button[data-testid^="plugin-detail-toggle-"]', {
    visible: true,
  })
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, { visible: true })
  const { workbench: draft } = await waitForWorkbenchDebugState(
    control,
    ({ workbench }) =>
      workbench?.standaloneDeviceId === CLOUD_DEVICE_ID &&
      workbench.standaloneDevicePinned &&
      !workbench.currentRuntimeTask &&
      workbench.composer?.currentInputLength > 0,
    'Plugin trial did not open a fresh draft on the selected cloud device'
  )
  const original = await control.command('getValue', ACTIVE_COMPOSER_SELECTOR)
  assert.ok(original.trim(), 'The cloud trial did not populate the composer')
  await control.command('refreshRuntimeWork', 'body')
  await selectE2EModel(control)
  const input = await control.command('getValue', ACTIVE_COMPOSER_SELECTOR)
  assert.equal(input, original, 'Runtime refresh changed the plugin trial draft')
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: input + ' ' + ordinaryMessage })
  await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, { enabled: true, visible: true })
  await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: ordinaryMessage + ' completed',
    visible: true,
    timeoutMs: modelResponseTimeoutMs,
  })
  await waitForWorkbenchDebugState(
    control,
    ({ workbench }) =>
      workbench?.currentRuntimeTask?.deviceId === CLOUD_DEVICE_ID &&
      workbench.composer?.standaloneChatKey > draft.composer.standaloneChatKey &&
      workbench.standaloneDevicePinned === false,
    'The completed trial must run on the cloud device and release its draft target'
  )
  await openMarketplace(control, CLOUD_DEVICE_ID)
}

async function verifyInstallFromCloudView(control, { extraSlug, extraRelease, api }) {
  await control.command('fill', marketSearch, { value: extraSlug })
  const action = testId('plugin-device-status-' + extraRelease.pluginId)
  await control.command('clickWhenEnabled', action + '[data-state="absent"]')
  await control.command('clickWhenEnabled', 'button[data-testid^="plugin-detail-toggle-"]', {
    text: '安装到账号',
    visible: true,
  })
  await control.command('clickWhenEnabled', testId('install-plugin-dialog-confirm'))
  await control.command('waitFor', testId('plugin-operation-notice'), {
    text: '已添加到账号',
    timeoutMs: 20000,
  })
  const account = await api('/plugins/installed')
  assert.ok(
    account.items.some(item => item.spec.source.pluginKey === extraSlug),
    'Installing in cloud view must persist to the account'
  )
  await control.command('clickWhenEnabled', testId('plugin-detail-back-button'))
  await control.command('waitFor', deviceHeader(CLOUD_DEVICE_ID), { visible: true })
  await control.command('fill', marketSearch, { value: extraSlug })
  await control.command(
    'waitFor',
    ['pending', 'downloading', 'installing', 'installed']
      .map(state => action + '[data-state="' + state + '"]')
      .join(', '),
    { visible: true }
  )
}

// An account install and an actual package on the cloud executor already exist
// in this checkpoint. Check both membership and the version after a real sync.
async function verifyCloudPlugin(control, { slug, pluginId, version }) {
  await selectMarketDevice(control, CLOUD_DEVICE_ID)
  await openSyncConfirmation(control, CLOUD_DEVICE_ID)
  await control.command('clickWhenEnabled', testId('device-plugin-sync-confirm'))
  await control.command('waitFor', testId('device-management-dialog'), {
    text: '已发送同步请求',
    visible: true,
  })
  await closeDeviceManagement(control)
  await control.command('fill', marketSearch, { value: slug })
  const inventory = deviceInventory(CLOUD_DEVICE_ID, 'ready')
  await control.command('waitFor', inventory + ` [data-plugin-key="${slug}"]`, { visible: true })
  const installedAction = testId('plugin-device-status-' + pluginId) + '[data-state="installed"]'
  await control.command('clickWhenEnabled', installedAction, { visible: true })
  const detail = forDevice('plugin-detail-device-status', CLOUD_DEVICE_ID)
  await control.command('waitFor', detail + `[data-state="installed"][data-version="${version}"]`, {
    text: '已安装',
    visible: true,
  })
  await control.command('clickWhenEnabled', 'button[data-testid^="plugin-detail-actions-"]')
  await control.command(
    'clickWhenEnabled',
    '[role="menuitem"][data-testid^="plugin-detail-uninstall-"]',
    {
      text: '从所有设备卸载',
      visible: true,
    }
  )
  await control.command('waitFor', testId('uninstall-plugin-dialog'), {
    text: '从所有设备卸载',
    visible: true,
  })
  await control.command('clickWhenEnabled', testId('plugin-uninstall-cancel-button'))
  await control.command('waitFor', testId('uninstall-plugin-dialog'), { visible: false })
  await control.command('clickWhenEnabled', testId('plugin-detail-back-button'))
  await control.command('waitFor', marketSearch, { visible: true })
  await control.command('fill', marketSearch, { value: slug })
  await control.command('waitFor', installedAction, { visible: true })
  await control.command('waitFor', deviceHeader(CLOUD_DEVICE_ID), { visible: true })
}
