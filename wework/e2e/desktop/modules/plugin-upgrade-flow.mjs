import assert from 'node:assert/strict'
import { access, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DEFAULT_STEP_TIMEOUT_MS, fetchJson, resultDir } from './shared.mjs'
import { captureVerificationScreenshot } from './workspace-flows.mjs'
import { cleanupPluginUpgradeFixtures } from './plugin-upgrade-fixture-cleanup.mjs'
import { until } from './plugin-regression-fixture.mjs'
import {
  assertRetainedPluginUnchanged,
  observedRetainedPluginSync,
} from './plugin-sync-observer.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'

const pluginKey = 'desktop-e2e-upgrade'
const oldVersion = '0.1.1'
const newVersion = '0.3.1'
const sharedSkill = 'upgrade-check'
const retiredSkill = 'retired-check'
const addedSkill = 'added-check'
const oldContent = 'Old release upgrade marker'
const newContent = 'New release upgrade marker'
// E2E catalog refresh runs every five seconds; include timer jitter.
const E2E_CATALOG_REFRESH_OBSERVATION_MS = 5_500
const PLUGIN_SYNC_TIMEOUT_MS = 30_000

async function waitForManagedPlugin(manifestPath, managedKey, timeoutMs = PLUGIN_SYNC_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const capabilities = JSON.parse(await readFile(manifestPath, 'utf8'))
      const cachePath = capabilities.plugins[managedKey]?.runtime?.codex_link
      if (cachePath) {
        await access(join(cachePath, '.codex-plugin/plugin.json'))
        return capabilities
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for plugin sync: ${managedKey} in ${manifestPath}`)
}

export async function verifyPluginUpgrade({
  cloudEnvironment: env,
  control,
  codexHome,
  pluginSyncObservation,
  setPhase,
}) {
  const device = await env.waitForConnectedAppDevice()
  const deviceId = device.execution_target_id
  assert.ok(deviceId, 'Plugin fixture needs a registered Runtime route')
  assert.equal(
    deviceId,
    device.socket_device_id,
    'Plugin fixture must use its registered Runtime route'
  )
  assert.ok(pluginSyncObservation, 'Plugin upgrade requires startup Socket sync observation')
  const headers = { Authorization: `Bearer ${env.authToken}`, 'Content-Type': 'application/json' }
  const request = (path, method = 'GET', body) =>
    fetchJson(`${env.backendUrl}/api${path}`, {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  const evidence = []
  const capture = async label => {
    const installed = await request(`/plugins/installed?device_id=${deviceId}`)
    const market = await request(`/plugins/marketplace?device_id=${deviceId}`)
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    const item = market.items.find(item => item.name === pluginKey)
    evidence.push({
      label,
      time: new Date().toISOString(),
      item,
      installed: installed.items.filter(item => item.spec.source.pluginKey === pluginKey),
      snapshot,
    })
    await writeFile(
      join(resultDir, 'plugin-upgrade-evidence.json'),
      JSON.stringify(evidence, null, 2)
    )
    await captureVerificationScreenshot(control, `plugin-upgrade-${label}.png`)
    console.log(
      `[plugin-upgrade] ${label}: ${JSON.stringify({ version: item?.version, update: item?.updateAvailable, device: item?.currentDeviceInstallation })}`
    )
    return { item, snapshot }
  }
  const capabilityManifestPath = join(dirname(codexHome), 'capabilities/manifest-v2.json')
  const readCapabilities = async () => JSON.parse(await readFile(capabilityManifestPath, 'utf8'))
  const managedKey = `${pluginKey}@wegent`
  setPhase('plugin-upgrade-old-install')
  const old = await env.publishPluginRelease({
    slug: pluginKey,
    version: oldVersion,
    skills: { [sharedSkill]: oldContent, [retiredSkill]: 'Retired skill marker' },
  })
  await request(`/plugins/marketplace/${old.pluginId}/install?device_id=${deviceId}`, 'POST')
  const installs = await request(`/plugins/installed?device_id=${deviceId}`)
  const installed = installs.items.find(item => item.spec.pluginId === old.pluginId)
  assert.ok(installed, 'Old fixture install is missing')
  const installedId = installed.metadata.labels.id
  await request(`/plugins/installed/${installedId}?device_id=${deviceId}`, 'PUT', {
    updatePolicy: 'manual',
  })
  const beforeRepair = await waitForManagedPlugin(capabilityManifestPath, managedKey)
  const managed = beforeRepair.plugins[managedKey]
  assert.ok(managed?.store_path, 'Managed package must have an authoritative store path')
  const oldRoot = managed.runtime.codex_link
  assert.equal(typeof oldRoot, 'string', 'Managed package must expose its native cache path')
  assert.equal(
    JSON.parse(await readFile(join(oldRoot, '.codex-plugin/plugin.json'), 'utf8')).version,
    oldVersion
  )
  assert.ok(
    (await readFile(join(oldRoot, 'skills', sharedSkill, 'SKILL.md'), 'utf8')).includes(oldContent)
  )
  await access(join(oldRoot, 'skills', retiredSkill, 'SKILL.md'))
  setPhase('plugin-parallel-installs-are-targeted')
  const parallelFixtures = await Promise.all(
    ['alpha', 'beta'].map(suffix =>
      env.publishPluginRelease({
        slug: `${pluginKey}-${suffix}`,
        version: oldVersion,
        skills: { [sharedSkill]: `Parallel install ${suffix}` },
      })
    )
  )
  const parallelInstalls = await Promise.all(
    parallelFixtures.map(fixture =>
      request(`/plugins/marketplace/${fixture.pluginId}/install?device_id=${deviceId}`, 'POST')
    )
  )
  for (const installation of parallelInstalls) {
    const result = installation.sync.results.find(result => result.plugin_sync?.version === 2)
    assert.ok(result?.success, 'A new runtime must acknowledge targeted plugin synchronization')
    assert.equal(result.scope, 'plugin_delta')
    assert.equal(result.plugin_sync.complete, false)
    assert.deepEqual(
      result.plugins.map(plugin => String(plugin.id)),
      [String(installation.plugin.metadata.labels.id)],
      'Each concurrent install must synchronize only its affected plugin'
    )
  }
  const unchanged = (await readCapabilities()).plugins[managedKey]
  if (unchanged?.plugin_sync_generation > managed.plugin_sync_generation) {
    // A startup full snapshot can finish after baseline capture. Require its
    // exact Socket frame and successful ACK before accepting that generation.
    await until(
      () => observedRetainedPluginSync(pluginSyncObservation, unchanged, managed, deviceId),
      sync => Boolean(sync?.acknowledgement),
      'The retained plugin generation advanced without its exact successful complete-sync ACK'
    )
  }
  assertRetainedPluginUnchanged(unchanged, managed, pluginSyncObservation, deviceId)
  setPhase('plugin-upgrade-from-management')
  const managementPluginId = parallelInstalls[0].plugin.metadata.labels.id
  await request(`/plugins/installed/${managementPluginId}?device_id=${deviceId}`, 'PUT', {
    updatePolicy: 'manual',
  })
  await control.command('click', '[data-testid="plugins-button"]')
  await control.command('clickWhenEnabled', '[data-testid="plugins-manage-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', `[data-testid="installed-plugin-row-${managementPluginId}"]`, {
    timeoutMs: PLUGIN_SYNC_TIMEOUT_MS,
  })
  const managementRelease = await env.publishPluginRelease({
    slug: `${pluginKey}-alpha`,
    version: newVersion,
    skills: { [sharedSkill]: newContent },
  })
  await control.command('click', '[data-testid="plugin-management-surface-marketplaces"]')
  await control.command('click', '[data-testid="plugin-management-surface-wework"]')
  await control.command(
    'clickWhenEnabled',
    `[data-testid="installed-plugin-update-${managementPluginId}"]`,
    { timeoutMs: PLUGIN_SYNC_TIMEOUT_MS }
  )
  await control.command('clickWhenEnabled', '[data-testid="plugin-management-update-confirm"]', {
    timeoutMs: PLUGIN_SYNC_TIMEOUT_MS,
  })
  await waitForValue(
    () => request(`/plugins/marketplace?device_id=${deviceId}`),
    snapshot =>
      snapshot.items.some(
        item =>
          String(item.id) === String(managementRelease.pluginId) &&
          item.currentDeviceInstallation?.actualReleaseId === managementRelease.releaseId &&
          item.currentDeviceInstallation?.state === 'installed'
      ),
    'Updating from management did not install the confirmed release on the current device',
    PLUGIN_SYNC_TIMEOUT_MS
  )
  setPhase('plugin-management-rejects-stale-confirmation')
  const competingId = parallelInstalls[1].plugin.metadata.labels.id
  const competingPath = `/plugins/installed/${competingId}?device_id=${deviceId}`
  await request(competingPath, 'PUT', { updatePolicy: 'manual' })
  const competingSlug = `${pluginKey}-beta`
  const conflictingRelease = await env.publishPluginRelease({
    slug: competingSlug,
    version: '0.2.1',
  })
  await env.publishPluginRelease({ slug: competingSlug, version: newVersion })
  await control.command('click', '[data-testid="plugin-management-surface-marketplaces"]')
  await control.command('click', '[data-testid="plugin-management-surface-wework"]')
  await control.command(
    'clickWhenEnabled',
    `[data-testid="installed-plugin-update-${competingId}"]`,
    {
      timeoutMs: PLUGIN_SYNC_TIMEOUT_MS,
    }
  )
  await control.command('waitFor', '[data-testid="plugin-management-update-confirm"]', {
    text: 'v' + newVersion,
    timeoutMs: PLUGIN_SYNC_TIMEOUT_MS,
  })
  await request(competingPath, 'PUT', { releaseId: conflictingRelease.releaseId })
  await control.command('clickWhenEnabled', '[data-testid="plugin-management-update-confirm"]', {
    timeoutMs: PLUGIN_SYNC_TIMEOUT_MS,
  })
  await control.command(
    'waitFor',
    '[data-testid="plugin-operation-notice"][data-notice-kind="error"]',
    {
      text: '可用版本已变化',
      timeoutMs: PLUGIN_SYNC_TIMEOUT_MS,
    }
  )
  const updatedFixtures = await request(`/plugins/installed?device_id=${deviceId}`)
  const updated = [managementPluginId, competingId].map(id =>
    updatedFixtures.items.find(item => item.metadata.labels.id === id)
  )
  assert.deepEqual(
    updated.map(plugin => plugin?.spec.releaseId),
    [managementRelease.releaseId, conflictingRelease.releaseId]
  )
  const deviceCatalog = await request(`/plugins/marketplace?device_id=${deviceId}`)
  const competingDevice = deviceCatalog.items.find(
    item => String(item.id) === String(conflictingRelease.pluginId)
  )?.currentDeviceInstallation
  assert.equal(competingDevice?.actualReleaseId, conflictingRelease.releaseId)
  await cleanupPluginUpgradeFixtures(
    env,
    updated.map(plugin => ({ plugin })),
    PLUGIN_SYNC_TIMEOUT_MS
  )
  await control.command('click', '[data-testid="plugin-management-back-button"]')
  await control.command('waitFor', `[data-testid="plugin-marketplace-row-${old.pluginId}"]`, {
    timeoutMs: 30000,
  })
  await control.command('click', `[data-testid="plugin-marketplace-row-${old.pluginId}"]`)
  await capture('01-old-installed')
  setPhase('plugin-refresh-restores-missing-package')
  const personalRoot = join(codexHome, 'plugins/cache/wework-personal/reconcile-keep/1.0.0')
  await mkdir(personalRoot, { recursive: true })
  await writeFile(join(personalRoot, 'marker'), 'Keep personal plugin')
  await rm(managed.store_path, { recursive: true })
  await rm(oldRoot, { recursive: true })
  await control.command('click', '[data-testid="plugin-detail-back-button"]')
  let reconciliationRevision = 0
  const refreshAndVerify = async () => {
    await control.command('clickWhenEnabled', '[data-testid="plugins-refresh-button"]')
    reconciliationRevision += 1
    await control.command(
      'waitFor',
      `[data-testid="plugins-refresh-button"][data-reconciliation-revision="${reconciliationRevision}"]`,
      { timeoutMs: 60000 }
    )
    assert.equal(await readFile(join(personalRoot, 'marker'), 'utf8'), 'Keep personal plugin')
  }
  await refreshAndVerify()
  assert.equal(
    JSON.parse(await readFile(join(oldRoot, '.codex-plugin/plugin.json'), 'utf8')).version,
    oldVersion
  )
  const repaired = await readCapabilities()
  assert.deepEqual(repaired.skills, beforeRepair.skills)
  assert.deepEqual(repaired.mcps, beforeRepair.mcps)
  const marketplaceManifest = join(
    codexHome,
    'plugins/marketplaces',
    managed.marketplace,
    '.agents/plugins/marketplace.json'
  )
  const metadataBefore = await stat(marketplaceManifest)
  await refreshAndVerify()
  assert.equal(
    (await stat(marketplaceManifest)).mtimeMs,
    metadataBefore.mtimeMs,
    'An unchanged, verified plugin must not republish native marketplace metadata'
  )
  assert.equal(
    Object.keys((await readCapabilities()).plugins).filter(key => key === managedKey).length,
    1
  )
  await capture('01b-refresh-repaired-and-idempotent')
  await control.command('click', `[data-testid="plugin-marketplace-row-${old.pluginId}"]`)
  setPhase('plugin-upgrade-publish-current')
  await env.publishPluginRelease({
    slug: pluginKey,
    version: newVersion,
    skills: { [sharedSkill]: newContent, [addedSkill]: 'Added skill marker' },
  })
  console.log('[plugin-upgrade] Waiting for the E2E catalog refresh')
  await control.command('waitFor', '[data-testid^="plugin-detail-toggle-"]', {
    text: '更新',
    timeoutMs: 75000,
  })
  await capture('02-update-offered')
  setPhase('plugin-upgrade-click-update')
  await control.command('click', '[data-testid^="plugin-detail-toggle-"]')
  await control.command('waitFor', '[data-testid="plugin-update-confirm-button"]')
  await captureVerificationScreenshot(control, 'plugin-upgrade-update-confirmation.png')
  await control.command('click', '[data-testid="plugin-update-confirm-button-cancel-button"]')
  const cancelled = await capture('02b-update-cancelled')
  assert.equal(cancelled.item.currentDeviceInstallation.actualReleaseId, old.releaseId)
  await control.command('click', '[data-testid^="plugin-detail-toggle-"]')
  await control.command('waitFor', '[data-testid="plugin-update-confirm-button"]')
  await control.command('click', '[data-testid="plugin-update-confirm-button"]')
  await control.command('waitFor', '[data-testid^="plugin-detail-toggle-"]', {
    text: '立即对话',
    timeoutMs: 30000,
  })
  await capture('03-after-update-click')
  console.log('[plugin-upgrade] Observing update and its next catalog refresh')
  await new Promise(resolve => setTimeout(resolve, E2E_CATALOG_REFRESH_OBSERVATION_MS))
  const refreshed = await capture('04-after-refresh')
  assert.ok(
    refreshed.snapshot.testIds.includes(`plugin-detail-actions-${installedId}`),
    'A catalog refresh must preserve the cloud installation identity after an upgrade'
  )
  assert.ok(
    refreshed.snapshot.testIds.includes(`plugin-auto-update-toggle-${installedId}`),
    'An upgraded cloud installation must retain its update policy controls'
  )
  const newRoot = (await readCapabilities()).plugins[managedKey].runtime.codex_link
  assert.notEqual(newRoot, oldRoot, 'Updated content must use a distinct native cache path')
  const currentManifestPath = join(newRoot, '.codex-plugin/plugin.json')
  const currentManifest = JSON.parse(await readFile(currentManifestPath, 'utf8'))
  assert.equal(currentManifest.version, newVersion)
  const updatedSkill = await readFile(join(newRoot, 'skills', sharedSkill, 'SKILL.md'), 'utf8')
  assert.ok(updatedSkill.includes(newContent))
  assert.ok(!updatedSkill.includes(oldContent))
  await access(join(newRoot, 'skills', addedSkill, 'SKILL.md'))
  await assert.rejects(access(join(newRoot, 'skills', retiredSkill)), { code: 'ENOENT' })
  assert.ok(
    (await readFile(join(managed.store_path, 'skills', sharedSkill, 'SKILL.md'), 'utf8')).includes(
      oldContent
    ),
    'Updating the native cache must preserve the immutable previous package'
  )
  await writeFile(
    join(resultDir, 'plugin-upgrade-actual-manifest-after-update.json'),
    JSON.stringify(currentManifest, null, 2)
  )
  const beforeUninstall = await readCapabilities()
  const removedEntry = beforeUninstall.plugins[managedKey]
  assert.equal(removedEntry.runtime.codex_link, newRoot)
  assert.equal(newRoot, join(codexHome, 'plugins/cache/wegent', pluginKey, newVersion))
  const residueBackup = join(resultDir, 'plugin-reconciliation-residue')
  await cp(removedEntry.store_path, residueBackup, { recursive: true })
  setPhase('plugin-upgrade-uninstall')
  await control.command('click', `[data-testid="plugin-detail-actions-${installedId}"]`)
  await control.command('waitFor', `[data-testid="plugin-detail-uninstall-${installedId}"]`)
  await control.command('click', `[data-testid="plugin-detail-uninstall-${installedId}"]`)
  await control.command('click', '[data-testid="plugin-uninstall-confirm-button"]')
  await control.command('waitFor', '[data-testid^="plugin-detail-toggle-"]', { text: '安装插件' })
  const uninstalled = await capture('05-after-uninstall')
  assert.ok(
    !uninstalled.snapshot.text.includes('立即对话'),
    'Uninstalled detail must not offer chat'
  )
  const remaining = await request(`/plugins/installed?device_id=${deviceId}`)
  assert.equal(
    remaining.items.some(item => item.spec.pluginId === old.pluginId),
    false,
    'Uninstall left the cloud install active'
  )
  await waitForValue(
    readCapabilities,
    capabilities => capabilities.plugins[managedKey] === undefined,
    'Uninstall did not remove the managed plugin from the local capability manifest',
    PLUGIN_SYNC_TIMEOUT_MS
  )
  // Immutable packages remain available to running agents; Codex owns its cache.
  await access(removedEntry.store_path)
  setPhase('plugin-refresh-cleans-cloud-uninstall-residue')
  // Reproduce a missed device cleanup after a successful cloud uninstall.
  await access(removedEntry.store_path)
  await cp(residueBackup, newRoot, { recursive: true })
  const stale = await readCapabilities()
  stale.plugins[managedKey] = removedEntry
  const sharedPluginKey = `${pluginKey}-shared`
  const sharedManagedKey = `${sharedPluginKey}@wework-personal`
  const sharedStorePath = `${removedEntry.store_path}-shared`
  const sharedClaudeRoot = removedEntry.runtime.claude_link
    ? join(
        dirname(dirname(dirname(removedEntry.runtime.claude_link))),
        'wework-personal',
        sharedPluginKey,
        newVersion
      )
    : undefined
  const sharedCodexRoot = join(
    dirname(dirname(dirname(removedEntry.runtime.codex_link))),
    'wework-personal',
    sharedPluginKey,
    newVersion
  )
  await cp(residueBackup, sharedStorePath, { recursive: true })
  if (sharedClaudeRoot) await cp(residueBackup, sharedClaudeRoot, { recursive: true })
  await cp(residueBackup, sharedCodexRoot, { recursive: true })
  stale.plugins[sharedManagedKey] = {
    ...removedEntry,
    name: sharedPluginKey,
    key: sharedManagedKey,
    marketplace: 'wework-personal',
    installed_plugin_id: Number(removedEntry.installed_plugin_id) + 100000,
    store_path: sharedStorePath,
    runtime: {
      ...(sharedClaudeRoot ? { claude_link: sharedClaudeRoot } : {}),
      codex_link: sharedCodexRoot,
    },
  }
  await writeFile(capabilityManifestPath, JSON.stringify(stale))
  await control.command('click', '[data-testid="plugin-detail-back-button"]')
  await refreshAndVerify()
  assert.equal((await readCapabilities()).plugins[managedKey], undefined)
  assert.equal((await readCapabilities()).plugins[sharedManagedKey], undefined)
  await access(removedEntry.store_path)
  await access(newRoot)
  await access(sharedStorePath)
  if (sharedClaudeRoot) await access(sharedClaudeRoot)
  await access(sharedCodexRoot)
  await capture('05b-refresh-cleared-uninstalled-residue')
  await control.command('click', `[data-testid="plugin-marketplace-row-${old.pluginId}"]`)
  setPhase('plugin-upgrade-reinstall')
  await control.command('click', '[data-testid="plugin-detail-back-button"]')
  await control.command('waitFor', `[data-testid="plugin-marketplace-row-${old.pluginId}"]`)
  await control.command('click', `[data-testid="plugin-marketplace-row-${old.pluginId}"]`)
  await capture('06-reopened-after-uninstall')
  await control.command('click', '[data-testid^="plugin-detail-toggle-"]')
  await control.command('waitFor', '[data-testid="install-plugin-dialog-confirm"]', {
    timeoutMs: 30000,
  })
  await control.command('click', '[data-testid="install-plugin-dialog-confirm"]')
  // Observe the whole reinstall window: an older removal receipt must never
  // relabel the newly accepted install as uninstalling.
  const reinstallDeadline = Date.now() + PLUGIN_SYNC_TIMEOUT_MS
  let reinstallReady = false
  while (Date.now() < reinstallDeadline) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    assert.ok(!snapshot.text.includes('正在卸载'), 'Reinstall must not show old removal state')
    if (snapshot.text.includes('立即对话')) {
      reinstallReady = true
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(reinstallReady, 'Reinstall must converge before the receipt deadline')
  await control.command('waitFor', '[data-testid^="plugin-detail-toggle-"]', {
    text: '立即对话',
    timeoutMs: 30000,
  })
  const reinstalled = await capture('07-reinstalled')
  assert.equal(reinstalled.item.currentDeviceInstallation?.state, 'installed')
  assert.equal(
    reinstalled.item.currentDeviceInstallation?.actualReleaseId,
    reinstalled.item.currentDeviceInstallation?.desiredReleaseId
  )
  assert.equal(JSON.parse(await readFile(currentManifestPath, 'utf8')).version, newVersion)
  assert.ok(
    (await readFile(join(newRoot, 'skills', sharedSkill, 'SKILL.md'), 'utf8')).includes(newContent)
  )
  assert.equal(
    refreshed.item.updateAvailable,
    false,
    'Successfully updated plugin must not offer another update after refresh'
  )
  // The next checkpoint section verifies release notifications outside this page.
  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', '[data-testid="chat-message-input"]')
}
