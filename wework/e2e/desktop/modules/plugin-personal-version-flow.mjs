import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ACTIVE_COMPOSER_SELECTOR,
  CLOUD_DEVICE_ID,
  fetchJson,
  resultDir,
  WORKBENCH_READY_TIMEOUT_MS,
} from './shared.mjs'
import {
  accountPlugin,
  inventory,
  materializedPlugin,
  pluginApi,
  testId,
  until,
} from './plugin-regression-fixture.mjs'
import { waitForSnapshot } from './conversation-layout.mjs'
import { refreshPluginInventory } from './plugin-inventory-state.mjs'
import { captureVerificationScreenshot } from './workspace-flows.mjs'
import { importPersonalArchive, personalManifest } from './plugin-personal-sharing.mjs'
import { createZipFixture } from './zip-fixtures.mjs'
import { holdInstalledPluginRow } from './plugin-write-lease.mjs'
import { verifyPersonalRecipientManagedInstall } from './plugin-personal-recipient-install.mjs'
import {
  prepareAuthorAccountInstall,
  assertAuthorMenuWithoutRepair,
  assertPersonalSourceUnchanged,
  disconnectPersonalPluginRuntime,
  resetPersonalRecipientAccount,
  snapshotPersonalSource,
  switchPersonalPluginAccount,
  uninstallPersonalPluginInUi,
  verifyAuthorAccountUninstall,
  verifyAuthorSourceUninstall,
  verifyPersonalSourcePersistence,
  verifyRecipientUninstallDoesNotRemoveOwner,
  waitForAuthorCloudInstall,
  personalVersionSlug as slug,
  uploadPersonalVersionFixture as uploadVersionFixture,
  deletePersonalPluginListing,
  verifyUnlinkedOldPersonalPackageReinstall,
} from './plugin-personal-uninstall-flow.mjs'

const initialManifestName = 'Desktop E2E Personal Version'
const initialDisplayName = 'Personal Version E2E'
const updatedDisplayName = 'Updated Author Source E2E'
const currentVersion = '1.0.0'
const nextVersion = '1.1.0'

export const authorPluginImportPath = join(
  resultDir,
  'personal-version-fixture',
  'author-import.zip'
)

async function createPackage(
  root,
  version,
  manifestName = slug,
  displayName = updatedDisplayName,
  archivePath = join(root, `${slug}-${version}.zip`)
) {
  await createZipFixture(archivePath, {
    '.codex-plugin/plugin.json': personalManifest(manifestName, version, displayName),
    'skills/version-check/SKILL.md': `---\nname: version-check\ndescription: Check the personal release.\n---\n\nRelease ${version}.\n`,
    'skills/audience-check/SKILL.md':
      '---\nname: audience-check\ndescription: Preserve the shared audience.\n---\n',
  })
  return archivePath
}

export async function importPersonalSource(
  control,
  root,
  version,
  overwrite = false,
  name = slug,
  displayName = updatedDisplayName
) {
  const archivePath = await createPackage(root, version, name, displayName)
  return importPersonalArchive(control, root, archivePath, version, displayName, overwrite)
}

async function verifyAuthorCloudInstall({ cloud, control, request, recipient, root }) {
  const device = await cloud.device(CLOUD_DEVICE_ID)
  assert.equal(device?.device_type, 'cloud', 'Author installation requires a real cloud device')
  const getListing = async name =>
    (await request('/plugins/marketplace')).items.find(
      item => item.name === name && item.accessRole === 'owner'
    )
  const detailRow = name =>
    `[data-testid^="plugin-marketplace-row-"] > button[aria-label*="${name}"]`
  const startChat = async name => {
    await control.command('clickIfPresent', testId('plugin-detail-back-button'))
    await control.command('clickWhenEnabled', detailRow(name))
    return waitForSnapshot(
      control,
      snapshot =>
        snapshot.testIds.includes('plugin-detail-actions-bar') &&
        snapshot.text.split('\n').some(text => /^(立即对话|Start chat)$/i.test(text)),
      'Installed author source did not expose the existing Start chat action'
    )
  }

  for (const alreadyShared of [false, true]) {
    const name = alreadyShared ? 'author-install-shared-e2e' : 'author-install-private-e2e'
    const fixtureRoot = join(root, name)
    await mkdir(fixtureRoot, { recursive: true })
    const sourceVersion = alreadyShared ? nextVersion : '1.2.0'
    if (alreadyShared) {
      const initialized = await uploadVersionFixture({
        request,
        backendUrl: cloud.backendUrl,
        packageBytes: await readFile(await createPackage(fixtureRoot, currentVersion, name, name)),
        version: currentVersion,
        pluginSlug: name,
        targets: [{ entityType: 'user', entityId: String(recipient.id) }],
      })
      assert.equal(
        (await request(`/plugins/submissions/${initialized.submissionId}/complete`, 'POST'))
          .submission.status,
        'approved'
      )
      await createPackage(fixtureRoot, sourceVersion, name, name, authorPluginImportPath)
    } else {
      await importPersonalSource(control, fixtureRoot, sourceVersion, false, name, name)
      await control.command('uninstallInstalledPlugin', 'body', {
        value: `${name}@wework-personal`,
      })
    }
    const previous = await getListing(name)
    const accessPath = item => `/plugins/marketplace/${item.id}/access`
    const previousAccess = previous ? await request(accessPath(previous)) : null
    assert.equal(Boolean(previous?.latestReleaseId), alreadyShared)
    assert.equal(await accountPlugin(cloud, name), undefined, 'Unexpected initial account install')

    await control.command('navigate', 'body', { value: '/plugins' })
    await control.command('waitFor', testId('plugins-search-input'))
    await control.command('click', testId('plugins-distribution-tab-personal'))
    await control.command('fill', testId('plugins-search-input'), { value: name })
    if (!alreadyShared) {
      await refreshPluginInventory(control)
      await control.command('clickWhenEnabled', detailRow(name))
      await control.command('holdLocalExecutorRequests', 'body', {
        value: JSON.stringify({
          method: 'executor.plugins.personal.package',
          phase: 'after-response',
          maxHeldCount: 1,
        }),
      })
      try {
        await control.command('clickWhenEnabled', 'button[data-testid^="plugin-detail-toggle-"]')
        await control.command('clickWhenEnabled', testId('install-plugin-dialog-confirm'))
        const held = JSON.parse(await control.command('awaitLocalExecutorRequestHold', 'body'))
        assert.equal(held.heldCount, 1, 'First private installation did not reach real packaging')
        await control.command('clickWhenEnabled', 'button[data-testid^="plugin-detail-actions-"]')
        await control.command(
          'clickWhenEnabled',
          '[role="menuitem"][data-testid^="plugin-detail-delete-"]'
        )
        await control.command('waitFor', testId('delete-personal-plugin-dialog'))
        assert.match(
          await control.command('getText', testId('delete-personal-plugin-dialog')),
          /本地插件源码|local source/i
        )
      } finally {
        await control.command('releaseLocalExecutorRequestHold', 'body')
      }
    } else {
      await control.command('clickWhenEnabled', testId('plugins-create-button'))
      await control.command('clickWhenEnabled', testId('plugins-import-plugin-option'))
      await control.command('clickWhenEnabled', testId('plugin-import-select'))
      await control.command('waitFor', testId('plugin-import-preview'), { text: name })
      await control.command('clickWhenEnabled', testId('plugin-import-confirm'))
      await control.command('waitFor', testId('plugin-import-dialog'), { visible: false })
    }
    if (alreadyShared) {
      await startChat(name)
    }

    let install = await until(
      () => accountPlugin(cloud, name),
      Boolean,
      `The author did not get an account installation for ${name}`
    )
    const listing = await getListing(name)
    assert.equal(install.spec.pluginId, Number(listing.id))
    assert.equal(install.spec.releaseId, listing.latestReleaseId)
    assert.equal(listing.visibility, 'personal')
    const access = await request(accessPath(listing))
    if (alreadyShared) {
      assert.equal(listing.latestReleaseId, previous.latestReleaseId)
      assert.deepEqual(access, previousAccess)
    } else {
      assert.equal(access.scope, 'private')
      assert.deepEqual(access.targets, [])
      assert.equal(access.allowCopy, false)
    }
    let source = await snapshotPersonalSource(control, listing)
    if (alreadyShared) {
      await writeFile(
        join(source.sourcePath, 'unpublished-local-note.txt'),
        'Keep my local changes'
      )
      source = await snapshotPersonalSource(control, listing)
    }
    const manifest = JSON.parse(
      await readFile(join(source.sourcePath, '.codex-plugin', 'plugin.json'), 'utf8')
    )
    assert.equal(manifest.version, sourceVersion)
    const home = cloud.remoteExecutorEnv.WEGENT_EXECUTOR_HOME
    await until(
      () => materializedPlugin(home, install.metadata.labels.id),
      plugin => plugin?.version === (alreadyShared ? currentVersion : sourceVersion),
      `The cloud device did not install the selected release of ${name}`
    )
    await waitForAuthorCloudInstall(cloud, listing)
    await assertPersonalSourceUnchanged(source)
    if (alreadyShared) {
      // Historical links lack account scope. Repair only their metadata through the UI.
      const registry = JSON.parse(await readFile(source.registryPath, 'utf8'))
      for (const link of registry.cloudLinks ?? []) {
        if (link.localPluginName === name) delete link.accountScope
      }
      await writeFile(source.registryPath, JSON.stringify(registry))
      const originalFiles = source.files
      const originalReleaseId = source.link.cloudReleaseId
      // Reopen the catalog from its entry point. Full device reconciliation
      // requires the missing account scope that the explicit action repairs.
      await control.command('navigate', 'body', { value: '/' })
      await control.command('waitFor', testId('plugins-search-input'), { visible: false })
      await control.command('clickWhenEnabled', testId('plugins-button'))
      await control.command('waitFor', testId('plugins-search-input'))
      await control.command('click', testId('plugins-distribution-tab-personal'))
      await control.command('fill', testId('plugins-search-input'), { value: name })
      await control.command('clickWhenEnabled', detailRow(name))
      await control.command('clickWhenEnabled', 'button[data-testid^="plugin-detail-actions-"]')
      await control.command(
        'clickWhenEnabled',
        '[role="menuitem"][data-testid^="plugin-detail-sync-account-"]'
      )
      await until(
        async () => JSON.parse(await readFile(source.registryPath, 'utf8')).cloudLinks,
        links =>
          links.some(
            link =>
              link.localPluginName === name &&
              link.cloudPluginId === Number(listing.id) &&
              link.accountScope?.userId === listing.ownerUserId &&
              link.accountScope?.backendUrl.replace(/\/+$/, '') ===
                cloud.backendUrl.replace(/\/+$/, '')
          ),
        'Sync to current account did not repair the author source account scope'
      )
      await control.command('clickWhenEnabled', testId('plugin-detail-back-button'))
      await refreshPluginInventory(control)
      source = await snapshotPersonalSource(control, listing)
      assert.deepEqual(source.files, originalFiles, 'Account relinking changed the author source')
      assert.equal(source.link.cloudReleaseId, originalReleaseId)
      assert.equal(source.link.accountScope?.userId, listing.ownerUserId)
      await assertPersonalSourceUnchanged(source)
      const afterRefresh = await startChat(name)
      assert.ok(afterRefresh.testIds.includes('plugin-detail-actions-bar'))
      await assertAuthorMenuWithoutRepair(control)
    }
    if (!alreadyShared) {
      await control.command('clickWhenEnabled', testId('plugin-delete-confirm-button'))
      await waitForSnapshot(
        control,
        snapshot =>
          snapshot.testIds.includes('delete-personal-plugin-dialog') &&
          /将删除云端插件|Delete the cloud plugin/i.test(snapshot.text),
        'A local-only preview did not refresh after background account installation'
      )
      assert.ok(await accountPlugin(cloud, name), 'The old delete preview removed account intent')
      await assertPersonalSourceUnchanged(source)
      await control.command('clickWhenEnabled', testId('plugin-delete-cancel-button'))
      await startChat(name)
    }
    await control.command('clickWhenEnabled', testId('plugin-detail-back-button'))

    if (!alreadyShared) {
      await uninstallPersonalPluginInUi(control, listing)
      await until(
        () => accountPlugin(cloud, name),
        plugin => !plugin,
        'Uninstall did not remove the account installation'
      )
      await until(
        () => materializedPlugin(home, install.metadata.labels.id),
        plugin => !plugin,
        'Uninstall did not remove the cloud package'
      )
      await assertPersonalSourceUnchanged(source)
      await control.command('clickIfPresent', testId('plugin-detail-back-button'))
      await refreshPluginInventory(control)
      await control.command('fill', testId('plugins-search-input'), { value: name })
      await control.command('clickWhenEnabled', detailRow(name))
      const fence = await holdInstalledPluginRow(cloud, install.metadata.labels.id)
      try {
        await control.command('clickWhenEnabled', testId('plugin-prompt-0'))
        await control.command('clickWhenEnabled', testId('install-plugin-dialog-confirm'))
        await fence.waitFor('blocked')
        await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR)
        await waitForSnapshot(
          control,
          snapshot =>
            snapshot.testIds.includes('plugin-trial-template-strip') &&
            snapshot.text.includes('Check the personal plugin release.'),
          'A pending account install blocked the existing example flow'
        )
      } finally {
        await fence.release()
      }
      install = await waitForAuthorCloudInstall(cloud, listing)
      await assertPersonalSourceUnchanged(source)

      await uninstallPersonalPluginInUi(control, listing)
      await until(
        () => accountPlugin(cloud, name),
        plugin => !plugin,
        'Navigation fixture did not remove the previous account install'
      )
      const retainedInstallId = install.metadata.labels.id
      await control.command('clickIfPresent', testId('plugin-detail-back-button'))
      await refreshPluginInventory(control)
      await control.command('fill', testId('plugins-search-input'), { value: name })
      await control.command('clickWhenEnabled', detailRow(name))
      await control.command('holdLocalExecutorRequests', 'body', {
        value: JSON.stringify({
          method: 'runtime.codex.plugin.install_local_first',
          phase: 'after-response',
          maxHeldCount: 1,
        }),
      })
      try {
        await control.command('clickWhenEnabled', 'button[data-testid^="plugin-detail-toggle-"]')
        await control.command('clickWhenEnabled', testId('install-plugin-dialog-confirm'))
        const held = await until(
          async () =>
            JSON.parse(await control.command('getLocalExecutorRequestHoldSnapshot', 'body')),
          snapshot => snapshot?.heldCount === 1,
          'Author reinstall did not commit before page departure'
        )
        assert.equal(held.heldCount, 1, 'Author reinstall did not commit before page departure')
        assert.equal(await accountPlugin(cloud, name), undefined)
        await deletePersonalPluginListing(request, listing.id)
        assert.equal(await getListing(name), undefined, 'Deleted source remained in the catalog')
        await control.command('navigate', 'body', { value: '/' })
        await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR)
      } finally {
        await control.command('releaseLocalExecutorRequestHold', 'body')
      }
      install = await waitForAuthorCloudInstall(cloud, listing)
      assert.equal(install.metadata.labels.id, retainedInstallId)
      assert.equal(install.spec.pluginId, Number(listing.id))
      assert.equal(install.spec.releaseId, listing.latestReleaseId)
      await assertPersonalSourceUnchanged(source)
      const version = '1.2.1'
      install = await verifyUnlinkedOldPersonalPackageReinstall({
        cloud,
        request,
        plugin: listing,
        oldPackage: await readFile(await createPackage(fixtureRoot, sourceVersion, name, name)),
        newPackage: await readFile(await createPackage(fixtureRoot, version, name, name)),
        version,
      })
      await assertPersonalSourceUnchanged(source)
    }
    await pluginApi(cloud, `/plugins/installed/${install.metadata.labels.id}`, 'DELETE')
  }
}

export async function verifyPersonalPluginVersionSubmission({
  cloudEnvironment,
  control,
  restartDesktopApp: restartDesktopProcess,
  executorHome,
  codexHome,
  userDataDirectory,
  verifySharedLifecycle,
}) {
  assert.equal(
    typeof verifySharedLifecycle,
    'function',
    'The existing plugin lifecycle is required'
  )
  const flowStartedAt = Date.now()
  const commandStart = control.commandHistory.length
  const runtimeCost = { processRestarts: [], accountSwitches: [], phases: [] }
  let sharedLifecycleDurationMs = 0
  let sharingLifecycle = false
  let phaseStartedAt = flowStartedAt
  const recordPhase = phase => {
    const completedAt = Date.now()
    const cost = { phase, durationMs: completedAt - phaseStartedAt }
    runtimeCost.phases.push(cost)
    console.log(`[personal-plugin-phase-cost] ${JSON.stringify(cost)}`)
    phaseStartedAt = completedAt
  }
  const restartDesktopApp = async options => {
    const startedAt = Date.now()
    await restartDesktopProcess(options)
    const runtimeHomeSwitch = Boolean(options?.appEnvironmentOverrides?.WEGENT_EXECUTOR_HOME)
    // Controller readiness precedes the lazy workbench mount and startup route
    // restoration. Use the mounted shell's navigation after it becomes ready.
    await control.command('waitFor', testId('new-chat-button'), {
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    if (runtimeHomeSwitch) {
      await control.command('clickWhenEnabled', testId('plugins-button'))
      await control.command('waitFor', testId('plugins-search-input'))
    }
    runtimeCost.processRestarts.push({
      deviceSwitch: options?.expectNewDeviceIdentity === true,
      runtimeHomeSwitch,
      sharedLifecycle: sharingLifecycle,
      durationMs: Date.now() - startedAt,
    })
  }
  await control.command('navigate', 'body', { value: '/' })
  const root = join(resultDir, 'personal-version-fixture')
  await mkdir(root, { recursive: true })
  const request = (path, method = 'GET', body) =>
    fetchJson(`${cloudEnvironment.backendUrl}/api${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cloudEnvironment.authToken}`,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  const recipient = await request('/admin/users', 'POST', {
    user_name: `personal-version-recipient-${process.pid}`,
    password: `Personal-version-E2E-${process.pid}-A1!`,
    role: 'user',
    auth_source: 'password',
  })
  const login = await request('/auth/login', 'POST', {
    user_name: recipient.user_name,
    password: `Personal-version-E2E-${process.pid}-A1!`,
  })
  assert.ok(login.access_token, 'The real recipient login did not return an access token')
  const recipientCloud = { backendUrl: cloudEnvironment.backendUrl, authToken: login.access_token }
  await verifyAuthorCloudInstall({ cloud: cloudEnvironment, control, request, recipient, root })
  const packageBytes = await readFile(
    await createPackage(root, currentVersion, initialManifestName, initialDisplayName)
  )
  const initialized = await request('/plugins/submissions/init', 'POST', {
    slug,
    displayName: initialDisplayName,
    version: currentVersion,
    filename: `${slug}.zip`,
    sha256: createHash('sha256').update(packageBytes).digest('hex'),
    sizeBytes: packageBytes.length,
    listingType: 'plugin',
    purpose: 'restricted_share',
    visibility: 'personal',
    targets: [
      { entityType: 'user', entityId: String(recipient.id), displayName: recipient.user_name },
    ],
    allowCopy: true,
  })
  const uploaded = await fetch(new URL(initialized.uploadUrl, cloudEnvironment.backendUrl), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/zip' },
    body: packageBytes,
  })
  assert.equal(uploaded.ok, true, `Personal fixture upload failed: HTTP ${uploaded.status}`)
  const completed = await request(
    `/plugins/submissions/${initialized.submissionId}/complete`,
    'POST'
  )
  assert.equal(completed.submission.status, 'approved')
  const pluginPath = `/plugins/marketplace/${initialized.pluginId}`
  const before = await request(pluginPath)
  const accessBefore = await request(`${pluginPath}/access`)
  assert.equal(before.name, initialManifestName)
  assert.equal(before.displayName, initialDisplayName)
  assert.equal(before.version, currentVersion)
  assert.equal(accessBefore.targets.length, 1)
  assert.equal(accessBefore.allowCopy, true)

  // The cloud fixture owns the old release; native import creates the real editable source.
  await importPersonalSource(control, root, nextVersion)
  await control.command('navigate', 'body', { value: '/plugins' })
  await control.command('waitFor', testId('plugins-search-input'))
  await control.command('click', testId('plugins-distribution-tab-personal'))
  await control.command('fill', testId('plugins-search-input'), { value: initialDisplayName })
  // Native import invalidates its read cache without updating the mounted page.
  await control.command('clickWhenEnabled', testId('plugins-refresh-button'))
  await control.command('waitFor', testId(`plugin-marketplace-row-${initialized.pluginId}`))
  await control.command('click', testId(`plugin-marketplace-row-${initialized.pluginId}`))
  await control.command('waitFor', testId('plugin-version-submit-notice'), { text: nextVersion })
  await captureVerificationScreenshot(control, 'personal-plugin-version-pending.png')
  const marketplaceDetail = await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('plugin-detail-capabilities') &&
      snapshot.testIds.filter(id => id.startsWith('plugin-skill-open-')).length === 2 &&
      snapshot.testIds.some(id => id.startsWith('plugin-detail-share-')),
    'The personal marketplace detail did not expose both fixture Skills and sharing',
    10_000
  )
  const skillNames = ({ testIds }) =>
    testIds
      .filter(id => id.startsWith('plugin-skill-open-'))
      .map(id => id.slice('plugin-skill-open-'.length))
      .map(name => (name.startsWith(slug + ':') ? name.slice(slug.length + 1) : name))
      .sort()
  const marketplaceSkills = skillNames(marketplaceDetail)
  assert.deepEqual(marketplaceSkills, ['audience-check', 'version-check'])
  // Saving the existing audience must not publish the author's pending local version.
  await control.command('clickWhenEnabled', 'button[data-testid^="plugin-detail-share-"]')
  await control.command('clickWhenEnabled', testId('plugin-share-intent-continue'))
  await control.command('waitFor', testId(`plugin-share-target-remove-user-${recipient.id}`))
  const shareHeader = await control.command('getText', `${testId('plugin-share-dialog')} header p`)
  assert.equal(shareHeader.trim().split(' · ').at(-1), `v${before.version}`)
  await control.command('clickWhenEnabled', testId('plugin-share-save-scope'))
  await control.command('waitFor', testId('plugin-share-dialog'), { visible: false })
  const afterShare = await request(pluginPath)
  assert.equal(afterShare.latestReleaseId, before.latestReleaseId)
  assert.equal((await pluginApi(recipientCloud, pluginPath)).version, before.version)
  assert.equal(afterShare.listingType, 'plugin')
  assert.deepEqual(await request(`${pluginPath}/access`), accessBefore)
  await control.command('click', testId('plugin-detail-back-button'))
  await control.command('clickWhenEnabled', testId('plugins-manage-button'))
  const managedSourceRow = `[data-testid^="installed-plugin-row-"] > button[aria-label*="${updatedDisplayName}"]`
  await control.command('waitFor', managedSourceRow, { timeoutMs: 10_000 })
  await control.command('clickWhenEnabled', managedSourceRow)
  const managementDetail = await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('plugin-detail-capabilities') &&
      snapshot.testIds.includes('plugin-version-submit-notice') &&
      snapshot.testIds.some(id => id.startsWith('plugin-detail-share-')) &&
      skillNames(snapshot).length === marketplaceSkills.length,
    `The management entry did not open the complete personal plugin detail with Skills ${JSON.stringify(marketplaceSkills)}`
  )
  assert.deepEqual(
    skillNames(managementDetail),
    marketplaceSkills,
    'Management and marketplace details exposed different Skills'
  )
  await control.command('waitFor', 'button[data-testid^="plugin-detail-share-"]', {
    enabled: true,
    timeoutMs: 10_000,
  })
  await control.command('waitFor', testId('plugin-version-submit-notice'), {
    text: currentVersion,
    timeoutMs: 10_000,
  })
  await control.command('waitFor', testId('plugin-version-submit-notice'), {
    text: nextVersion,
    timeoutMs: 10_000,
  })
  await control.command('waitFor', testId('plugin-version-submit-open'), {
    enabled: true,
    timeoutMs: 10_000,
  })
  await control.command('click', testId('plugin-detail-back-button'))
  await control.command('waitFor', testId('plugin-management-page-content'), {
    timeoutMs: 10_000,
  })
  await control.command('click', testId('plugin-management-back-button'))
  await control.command('waitFor', testId('plugins-search-input'), { timeoutMs: 10_000 })
  await control.command('click', testId('plugins-distribution-tab-personal'))
  await control.command('fill', testId('plugins-search-input'), { value: initialDisplayName })
  await control.command(
    'clickWhenEnabled',
    testId(`plugin-marketplace-row-${initialized.pluginId}`)
  )
  await control.command('waitFor', testId('plugin-version-submit-notice'), {
    text: nextVersion,
    timeoutMs: 10_000,
  })
  await control.command('click', testId('plugin-version-submit-open'))
  await control.command('waitFor', testId('plugin-version-submit-drawer'))
  await control.command('waitFor', testId('plugin-version-submit-current'), {
    text: currentVersion,
  })
  await control.command('waitFor', testId('plugin-version-submit-next'), { text: nextVersion })
  await control.command('click', testId('plugin-version-submit-close'))
  assert.equal((await request(pluginPath)).latestReleaseId, before.latestReleaseId)
  assert.deepEqual(await request(`${pluginPath}/access`), accessBefore)

  await control.command('click', testId('plugin-version-submit-open'))
  await control.command('waitFor', testId('plugin-version-submit-drawer'))
  await control.command('fill', testId('plugin-version-submit-notes'), {
    value: 'Update the personal source while preserving its existing audience.',
  })
  await captureVerificationScreenshot(control, 'personal-plugin-version-confirm.png')
  await control.command('clickWhenEnabled', testId('plugin-version-submit-confirm'), {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  let after = await until(
    () => request(pluginPath),
    plugin => plugin.version === nextVersion,
    'Submitting the new personal source did not advance the shared release'
  )
  assert.notEqual(after.latestReleaseId, before.latestReleaseId)
  assert.equal(after.id, before.id, 'Normalized name submission created another cloud Plugin')
  assert.equal(after.name, slug, 'The latest real source manifest was not applied to the listing')
  assert.equal(after.displayName, updatedDisplayName)
  assert.deepEqual(await request(`${pluginPath}/access`), accessBefore)
  await waitForSnapshot(
    control,
    snapshot =>
      !snapshot.testIds.includes('plugin-version-submit-drawer') &&
      !snapshot.testIds.includes('plugin-version-submit-notice'),
    'A successful personal version submission left the pending-version notice visible'
  )
  await captureVerificationScreenshot(control, 'personal-plugin-version-shared.png')
  recordPhase('version-submission')
  const ownerAccount = await prepareAuthorAccountInstall({
    control,
    cloudEnvironment,
    plugin: after,
    executorHome,
  })
  recordPhase('author-account-install')
  // Cross-account checks need real membership, but not a second Runtime yet.
  await pluginApi(recipientCloud, `/plugins/marketplace/${after.id}/install`, 'POST')
  const recipientAccount = await accountPlugin(recipientCloud, after.name)
  assert.ok(recipientAccount, 'The cross-account fixture omitted recipient membership')
  assert.equal(recipientAccount.spec.pluginId, Number(after.id))
  assert.equal(recipientAccount.spec.releaseId, after.latestReleaseId)
  recordPhase('recipient-account-fixture')
  let crossAccountUninstall
  try {
    runtimeCost.accountSwitches.push(await switchPersonalPluginAccount(control, recipientCloud))
    await control.command('navigate', 'body', { value: '/plugins' })
    await control.command('clickIfPresent', testId('plugin-detail-back-button'))
    await control.command('waitFor', testId('plugins-search-input'))
    await control.command('click', testId('plugins-distribution-tab-personal'))
    await control.command('fill', testId('plugins-search-input'), { value: slug })
    // Account changes reload the catalog and reconcile the existing local source.
    await control.command('clickWhenEnabled', testId('plugins-refresh-button'))
    await control.command('waitFor', testId(`plugin-marketplace-row-${initialized.pluginId}`))
    await control.command('click', testId(`plugin-marketplace-row-${initialized.pluginId}`))
    await control.command('click', 'button[data-testid^="plugin-detail-actions-"]')
    await waitForSnapshot(
      control,
      snapshot =>
        !snapshot.testIds.some(
          id =>
            id.startsWith('plugin-detail-share-') ||
            id.startsWith('plugin-detail-edit-') ||
            id.startsWith('plugin-detail-delete-')
        ) &&
        !snapshot.testIds.includes('plugin-detail-manage-access') &&
        !snapshot.testIds.includes('plugin-version-submit-open') &&
        snapshot.testIds.some(id => id.startsWith('plugin-detail-uninstall-')),
      'The recipient inherited author actions from the local personal source'
    )
    await captureVerificationScreenshot(control, 'personal-plugin-recipient-read-only.png')
    await expectHttpStatus(
      cloudEnvironment.backendUrl,
      `${pluginPath}/owner`,
      login.access_token,
      404
    )
    crossAccountUninstall = await verifyRecipientUninstallDoesNotRemoveOwner({
      control,
      cloudEnvironment,
      recipientCloud,
      plugin: after,
      source: ownerAccount.source,
      ownerIdentity: ownerAccount.identity,
    })

    const recipientRuntimeWork = () =>
      fetchJson(`${cloudEnvironment.backendUrl}/api/runtime-work`, {
        headers: { Authorization: `Bearer ${login.access_token}` },
      })
    const workBeforeEdit = await recipientRuntimeWork()
    assert.ok(
      Number.isSafeInteger(workBeforeEdit.totalTasks),
      'Runtime work omitted the task count'
    )
    await control.command('navigate', 'body', {
      value: `/plugins/create?edit=${encodeURIComponent(slug)}`,
    })
    await control.command('waitFor', testId('plugin-create-prompt-input'))
    await control.command('fill', testId('plugin-create-prompt-input'), {
      value: 'Update the scheduling capability of this shared plugin.',
    })
    await control.command('clickWhenEnabled', testId('plugin-create-submit-button'))
    await waitForSnapshot(
      control,
      snapshot =>
        snapshot.testIds.includes('plugin-create-workspace') &&
        /只能编辑自己创建或复制|created or copied|plugin not found|404/i.test(snapshot.text),
      'The recipient direct-edit URL did not reject the retained author source'
    )
    const workAfterEdit = await recipientRuntimeWork()
    assert.equal(
      workAfterEdit.totalTasks,
      workBeforeEdit.totalTasks,
      'The rejected recipient edit created a real runtime task'
    )
    await captureVerificationScreenshot(
      control,
      'personal-plugin-recipient-direct-edit-rejected.png'
    )
    await writeFile(
      join(root, 'recipient-direct-edit-rejected.json'),
      `${JSON.stringify({ before: workBeforeEdit.totalTasks, after: workAfterEdit.totalTasks })}\n`
    )
  } finally {
    runtimeCost.accountSwitches.push(await switchPersonalPluginAccount(control, cloudEnvironment))
  }
  recordPhase('recipient-cross-account')
  await verifyAuthorAccountUninstall({
    control,
    cloudEnvironment,
    recipientCloud,
    plugin: after,
    source: ownerAccount.source,
    ownerIdentity: ownerAccount.identity,
    executorHome,
    access: accessBefore,
  })
  recordPhase('author-account-uninstall')
  // Verify the uninstalled source across the existing installation checkpoint's
  // real restarts, while preserving that checkpoint's own fixtures and assertions.
  const authorLifecycle = await verifyAuthorSourceUninstall({
    control,
    cloudEnvironment,
    recipientCloud,
    plugin: after,
    access: accessBefore,
    codexHome,
    verifyRestartPersistence: async verifyUninstalled => {
      recordPhase('author-source-uninstall')
      const startedAt = Date.now()
      sharingLifecycle = true
      try {
        await verifyPersonalSourcePersistence({
          runLifecycle: verifySharedLifecycle,
          restartDesktopApp,
          verifyUninstalled,
        })
      } finally {
        sharingLifecycle = false
      }
      sharedLifecycleDurationMs = Date.now() - startedAt
      recordPhase('shared-plugin-lifecycle')
    },
    version: '1.1.1',
    prepareSource: version => importPersonalSource(control, root, version, true),
  })
  after = authorLifecycle.plugin
  recordPhase('author-source-reinstall')
  const resetRecipientInstallId = await resetPersonalRecipientAccount({
    cloudEnvironment,
    recipientCloud,
    plugin: after,
    source: authorLifecycle.source,
    recipient: authorLifecycle.recipient,
    access: accessBefore,
  })
  recordPhase('recipient-account-reset')
  // End on the clean recipient Runtime. The checkpoint owns teardown, so there
  // is no return to the author Home or dedicated source-persistence restart.
  const managedRecipient = await verifyPersonalRecipientManagedInstall({
    cloudEnvironment,
    control,
    restartDesktopApp,
    plugin: after,
    recipientToken: login.access_token,
    recipientId: recipient.id,
    userDataDirectory,
  })
  await assertPersonalSourceUnchanged(authorLifecycle.source)
  assert.equal(await accountPlugin(cloudEnvironment, after.name), undefined)
  assert.ok(managedRecipient.runtimeInstanceId, 'The recipient Runtime omitted its identity')
  const recipientDevice = await until(
    async () =>
      (await pluginApi(recipientCloud, '/devices')).items?.find(
        device =>
          device.runtime_instance_id === managedRecipient.runtimeInstanceId &&
          device.app_device_id === managedRecipient.deviceId &&
          device.status === 'online'
      ),
    Boolean,
    'The managed package has no online recipient Runtime registration'
  )
  await disconnectPersonalPluginRuntime(control, recipientCloud, after)
  await until(
    () => pluginApi(recipientCloud, '/devices'),
    devices =>
      devices.items?.some(
        device => device.id === recipientDevice.id && device.status === 'offline'
      ),
    'The recipient device must be offline before revocation verification'
  )
  recordPhase('recipient-managed-install')
  const ownerContract = await verifyOwnerApiContract({
    control,
    cloudEnvironment,
    pluginPath,
    pluginId: after.id,
    recipientToken: login.access_token,
    request,
  })
  const recipientAccess = await verifyRecipientAccessBoundary({
    backendUrl: cloudEnvironment.backendUrl,
    recipientToken: login.access_token,
    pluginPath,
    request,
    expectedAccess: accessBefore,
  })
  const rejectedPackage = await verifyWrongPackageRejected({
    cloudEnvironment,
    root,
    pluginPath,
    request,
    expectedPlugin: after,
    expectedAccess: accessBefore,
  })
  // Only the device socket is offline. HTTP revalidation must retire the
  // recipient's open catalog without a reload or a device removal receipt.
  await control.command('navigate', 'body', { value: '/plugins' })
  await control.command('waitFor', testId('plugins-search-input'))
  await control.command('fill', testId('plugins-search-input'), { value: after.name })
  const stripId = `plugins-installed-strip-item-${managedRecipient.installedId}`
  const rowId = `plugin-marketplace-row-${after.id}`
  await control.command('waitFor', testId(rowId))
  await control.command('waitFor', testId(stripId))
  const revokedAccess = await verifyRevocationDuringSubmission({
    cloudEnvironment,
    root,
    pluginPath,
    request,
    recipientToken: login.access_token,
  })
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('plugins-search-input') &&
      !snapshot.testIds.includes(rowId) &&
      !snapshot.testIds.includes(stripId),
    'Revocation left a stale marketplace row or installed shortcut in the recipient catalog'
  )
  // Make the same listing visible again before the next periodic refresh.
  // Only the explicit install may bring back the recipient shortcut.
  const grant = () =>
    request(`${pluginPath}/access`, 'PUT', {
      scope: 'restricted',
      targets: [{ entityType: 'user', entityId: String(recipient.id) }],
    })
  await grant()
  await pluginApi(recipientCloud, `${pluginPath}/install`, 'POST')
  // A legacy account install without a catalog ID must not mask a different revocation.
  const legacyKey = 'unlinked-recipient-install'
  const [, aliased] = await cloudEnvironment.executeDatabaseTransaction([
    {
      sql: "INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) VALUES (%s,'InstalledPlugin','default',%s,%s,1,NOW(),NOW())",
      params: [
        recipient.id,
        legacyKey,
        JSON.stringify({
          metadata: { name: legacyKey, namespace: 'default' },
          spec: {
            source: { type: 'marketplace', providerKey: 'codex-local', pluginKey: legacyKey },
            displayName: legacyKey,
            installState: 'installed',
          },
        }),
      ],
    },
    // The cached cloud row carries the other installation's local alias.
    {
      sql: "UPDATE kinds SET json=JSON_SET(json,'$.spec.sourcePayload.localId',CAST(LAST_INSERT_ID() AS CHAR)) WHERE user_id=%s AND kind='InstalledPlugin' AND namespace='default' AND id=%s AND is_active=1",
      params: [recipient.id, managedRecipient.installedId],
    },
  ])
  assert.equal(aliased.affected, 1)
  // The offline device cannot complete a sync. Wait for the HTTP inventory itself.
  await control.command('clickWhenEnabled', testId('plugins-refresh-button'))
  await control.command('waitFor', testId(rowId))
  await control.command('waitFor', testId(stripId))
  const revalidation = async () => (await inventory(control)).catalogRevalidation.sequence
  const initial = await revalidation()
  const applied = await until(
    revalidation,
    sequence => sequence > initial,
    'Recipient catalog did not revalidate'
  )
  await control.command('waitFor', testId(stripId))
  await request(`${pluginPath}/access`, 'PUT', { scope: 'private', targets: [] })
  await grant()
  assert.equal(await revalidation(), applied, 'Catalog refreshed between revocation and regrant')
  const account = await pluginApi(recipientCloud, '/plugins/installed')
  assert.equal(
    account.items.find(item => item.spec.source.pluginKey === slug),
    undefined
  )
  assert.ok(account.items.some(item => item.spec.source.pluginKey === legacyKey))
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes(rowId) &&
      snapshot.testIds.includes(`plugin-marketplace-install-${after.id}`) &&
      !snapshot.testIds.includes(stripId),
    'Regrant restored a revoked install instead of just the marketplace listing'
  )
  recordPhase('http-contracts')
  assert.equal(
    runtimeCost.processRestarts.length,
    3,
    'Personal publication added a process restart'
  )
  assert.ok(
    runtimeCost.processRestarts.every(restart => !restart.deviceSwitch),
    'Personal publication must reuse the initialized Electron device'
  )
  assert.deepEqual(
    runtimeCost.processRestarts.map(restart => restart.runtimeHomeSwitch),
    [false, false, true],
    'Both shared restarts must retain the author Home before the final recipient switch'
  )
  assert.deepEqual(
    runtimeCost.processRestarts.map(restart => restart.sharedLifecycle),
    [true, true, false],
    'Personal publication must add only the final recipient Runtime restart'
  )
  assert.equal(runtimeCost.accountSwitches.length, 2)
  const flowCommands = control.commandHistory.slice(commandStart)
  const accountCommands = flowCommands.filter(command => command.action === 'setCloudSessionToken')
  assert.equal(accountCommands.length, 2)
  assert.ok(
    accountCommands.every(command => command.value === '[redacted]'),
    'Account-switch diagnostics exposed a backend token'
  )
  const rendererReloads = flowCommands.filter(
    command => command.action === 'reloadMainWindow'
  ).length
  const runtimeReconnects = flowCommands.filter(
    command => command.action === 'reconnectLocalExecutorCloud'
  ).length
  assert.equal(rendererReloads, 0, 'Personal publication added a full renderer reload')
  assert.equal(runtimeReconnects, 2)
  const inventoryRefreshes = flowCommands.filter(
    command =>
      ['click', 'clickWhenEnabled'].includes(command.action) &&
      command.selector === testId('plugins-refresh-button')
  ).length
  const durationMs = Date.now() - flowStartedAt
  const cost = {
    ...runtimeCost,
    rendererReloads,
    runtimeReconnects,
    inventoryRefreshes,
    durationMs,
    sharedLifecycleDurationMs,
  }
  console.log(`[personal-plugin-cost] ${JSON.stringify(cost)}`)
  await writeFile(
    join(root, 'verification.json'),
    `${JSON.stringify(
      {
        before,
        after,
        access: accessBefore,
        managedRecipient,
        resetRecipientInstallId,
        crossAccountUninstall,
        ownerContract,
        recipientAccess,
        rejectedPackage,
        revokedAccess,
        runtimeCost: cost,
      },
      null,
      2
    )}\n`
  )
  // The isolated cloud fixture and executor teardown own this account and local source.
  return { recipient, recipientCloud }
}

async function expectHttpStatus(backendUrl, path, token, status, method = 'GET', body) {
  const response = await fetch(`${backendUrl}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000),
  })
  assert.equal(response.status, status, `${method} ${path} returned an unexpected status`)
  return response.json()
}

async function verifyRecipientAccessBoundary({
  backendUrl,
  recipientToken,
  pluginPath,
  request,
  expectedAccess,
}) {
  await expectHttpStatus(backendUrl, pluginPath, recipientToken, 200)
  await expectHttpStatus(backendUrl, `${pluginPath}/access`, recipientToken, 404)
  await expectHttpStatus(backendUrl, `${pluginPath}/access`, recipientToken, 404, 'PUT', {
    scope: 'private',
    targets: [],
    allowCopy: false,
  })
  assert.deepEqual(await request(`${pluginPath}/access`), expectedAccess)
  return { canRead: true, aclReadStatus: 404, aclWriteStatus: 404 }
}

async function verifyOwnerApiContract({
  control,
  cloudEnvironment,
  pluginPath,
  pluginId,
  recipientToken,
  request,
}) {
  await control.command('navigate', 'body', { value: '/' })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('plugins-workspace'),
    'Owner API fixture changes require the plugin workspace to unmount'
  )
  const [original] = await cloudEnvironment.queryDatabase(
    'SELECT visibility, status FROM plugins WHERE id = %s',
    [Number(pluginId)]
  )
  assert.ok(original, 'The owner API fixture plugin is missing')
  const verified = []
  try {
    for (const visibility of ['personal', 'workspace', 'public']) {
      for (const status of ['published', 'unpublished', 'pending_review', 'deleted']) {
        await cloudEnvironment.executeDatabase(
          'UPDATE plugins SET visibility = %s, status = %s WHERE id = %s',
          [visibility, status, Number(pluginId)]
        )
        const ownerStatus = status === 'deleted' && visibility !== 'personal' ? 404 : 200
        if (ownerStatus === 200) {
          assert.deepEqual(await request(`${pluginPath}/owner`), { pluginId: Number(pluginId) })
        } else {
          await expectHttpStatus(
            cloudEnvironment.backendUrl,
            `${pluginPath}/owner`,
            cloudEnvironment.authToken,
            ownerStatus
          )
        }
        await expectHttpStatus(
          cloudEnvironment.backendUrl,
          `${pluginPath}/owner`,
          recipientToken,
          404
        )
        verified.push({ visibility, status, owner: ownerStatus, recipient: 404 })
      }
    }
  } finally {
    await cloudEnvironment.executeDatabase(
      'UPDATE plugins SET visibility = %s, status = %s WHERE id = %s',
      [original.visibility, original.status, Number(pluginId)]
    )
  }
  return verified
}

async function verifyWrongPackageRejected({
  cloudEnvironment,
  root,
  pluginPath,
  request,
  expectedPlugin,
  expectedAccess,
}) {
  const version = '1.2.0'
  const archivePath = join(root, `${slug}-wrong-source.zip`)
  await createZipFixture(archivePath, {
    '.codex-plugin/plugin.json': JSON.stringify({
      name: `${slug}-wrong-source`,
      version,
      description: 'Reject a package belonging to another source.',
      skills: './skills/',
    }),
    'skills/wrong-source/SKILL.md':
      '---\nname: wrong-source\ndescription: A different source identity.\n---\n',
  })
  const initialized = await uploadVersionFixture({
    request,
    backendUrl: cloudEnvironment.backendUrl,
    packageBytes: await readFile(archivePath),
    version,
  })
  const rejection = await expectHttpStatus(
    cloudEnvironment.backendUrl,
    `/plugins/submissions/${initialized.submissionId}/complete`,
    cloudEnvironment.authToken,
    422,
    'POST'
  )
  assert.equal(rejection.detail, 'Personal plugin slug must match the manifest name')
  const unchanged = await request(pluginPath)
  assert.equal(unchanged.name, expectedPlugin.name)
  assert.equal(unchanged.latestReleaseId, expectedPlugin.latestReleaseId)
  assert.deepEqual(await request(`${pluginPath}/access`), expectedAccess)
  const failed = await request(`/plugins/submissions/${initialized.submissionId}`)
  assert.equal(failed.status, 'rejected')
  return {
    status: 422,
    submissionId: initialized.submissionId,
    latestReleaseId: unchanged.latestReleaseId,
  }
}

async function verifyRevocationDuringSubmission({
  cloudEnvironment,
  root,
  pluginPath,
  request,
  recipientToken,
}) {
  const version = '1.3.0'
  const initialized = await uploadVersionFixture({
    request,
    backendUrl: cloudEnvironment.backendUrl,
    packageBytes: await readFile(await createPackage(root, version)),
    version,
  })
  const revoked = await request(`${pluginPath}/access`, 'PUT', {
    scope: 'private',
    targets: [],
    allowCopy: false,
  })
  const completed = await request(
    `/plugins/submissions/${initialized.submissionId}/complete`,
    'POST'
  )
  assert.equal(completed.submission.status, 'approved')
  assert.equal(completed.plugin.latestReleaseId, initialized.releaseId)
  assert.equal(completed.plugin.version, version)
  const access = await request(`${pluginPath}/access`)
  const permissions = ({ pluginId, scope, targets, allowCopy }) => ({
    pluginId,
    scope,
    targets,
    allowCopy,
  })
  assert.deepEqual(permissions(access), permissions(revoked))
  assert.equal(revoked.pluginId, initialized.pluginId)
  assert.equal(revoked.scope, 'private')
  assert.deepEqual(revoked.targets, [])
  assert.equal(revoked.allowCopy, false)
  // PUT reports affected installations; GET defaults this non-persisted count to zero.
  assert.equal(revoked.revocationPendingCount, 1)
  assert.equal(access.revocationPendingCount, 0)
  // The recipient is offline after the managed-install phase; its account removal
  // must be committed even though physical cleanup waits for device reconnection.
  assert.equal(
    await accountPlugin(
      { backendUrl: cloudEnvironment.backendUrl, authToken: recipientToken },
      slug
    ),
    undefined,
    'Publishing a release restored the revoked recipient account installation'
  )
  await expectHttpStatus(cloudEnvironment.backendUrl, pluginPath, recipientToken, 404)
  return {
    latestReleaseId: initialized.releaseId,
    access,
    affectedInstallationCount: revoked.revocationPendingCount,
    recipientMembershipRemoved: true,
    recipientReadStatus: 404,
  }
}
