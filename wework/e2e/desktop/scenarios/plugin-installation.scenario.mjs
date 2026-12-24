import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDesktopScenario as createToggleScenario } from './plugin-toggle-persistence.scenario.mjs'
import {
  authorPluginImportPath,
  importPersonalSource,
  verifyPersonalPluginVersionSubmission,
} from '../modules/plugin-personal-version-flow.mjs'
import {
  deletePersonalPluginListing,
  uploadPersonalVersionFixture,
  verifyInstalledPersonalPluginDeletion,
  verifyPersonalPublicationDeletion,
} from '../modules/plugin-personal-uninstall-flow.mjs'
import { DEFAULT_STEP_TIMEOUT_MS, fetchJson, resultDir } from '../modules/shared.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'
import { signInDesktopCloud } from '../modules/desktop-cloud-login.mjs'
import { createZipFixture } from '../modules/zip-fixtures.mjs'
import { verifyAccountConnectionRelease } from '../modules/account-connection-release.mjs'
import { prepareCloudConnectionExecutor } from '../modules/stand-in-cloud-dingtalk.mjs'
import { createCloudTemporaryConnectionStory } from '../modules/cloud-temporary-connection.mjs'
import {
  accountPlugin,
  assertInstallButton,
  inventory,
  openPlugin,
  pluginApi,
  testId,
  uninstallInUi,
  until,
} from '../modules/plugin-regression-fixture.mjs'
import { refreshPluginInventory } from '../modules/plugin-inventory-state.mjs'

async function personalPluginRequest(cloud, path, method = 'GET', body) {
  try {
    return await fetchJson(`${cloud.backendUrl}/api${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cloud.authToken}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(DEFAULT_STEP_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(`Personal plugin fixture ${method} ${path} failed`, { cause: error })
  }
}

async function publishPersonalWarningFixture(cloud, slug) {
  const root = join(resultDir, slug)
  const archivePath = join(root, `${slug}.zip`)
  await mkdir(root, { recursive: true })
  await createZipFixture(archivePath, {
    '.codex-plugin/plugin.json': JSON.stringify({
      name: slug,
      version: '1.0.0',
      description: 'Verify personal plugin installation confirmation',
      skills: './skills/',
    }),
    [`skills/${slug}/SKILL.md`]: `---\nname: ${slug}\ndescription: Verify personal plugin installation.\n---\n`,
  })
  const request = (...args) => personalPluginRequest(cloud, ...args)
  const initialized = await uploadPersonalVersionFixture({
    request,
    backendUrl: cloud.backendUrl,
    packageBytes: await readFile(archivePath),
    version: '1.0.0',
    pluginSlug: slug,
    targets: [],
  })
  const completed = await request(
    `/plugins/submissions/${initialized.submissionId}/complete`,
    'POST'
  )
  assert.equal(completed.submission.status, 'approved')
  assert.equal(completed.plugin.sourceProvider, 'user')
  assert.equal(completed.plugin.visibility, 'personal')
  return { pluginId: initialized.pluginId, slug }
}

async function verifyPluginSourceTabs(control) {
  const order = JSON.parse(
    await control.command('getTestIdOrder', testId('plugins-market-toolbar'))
  )
  assert.deepEqual(
    order.filter(id => id.startsWith('plugins-distribution-tab-')),
    ['all', 'official', 'public', 'workspace', 'personal', 'builtin'].map(
      source => `plugins-distribution-tab-${source}`
    ),
    'Marketplace source tabs must keep built-in plugins after personal creations'
  )
  const builtin = order.indexOf('plugins-distribution-tab-builtin')
  assert.ok(
    order.every((id, index) => !id.startsWith('plugins-marketplace-tab-') || index > builtin),
    'User-added marketplaces must remain accessible after the shared source tabs'
  )
}

async function verifyInstalledPluginSourceOrder(control, fixtureInstalledId) {
  const timeoutMs = 10_000
  await control.command('clickWhenEnabled', testId('plugins-manage-button'), { timeoutMs })
  await control.command('clickWhenEnabled', testId('plugin-management-surface-wework'), {
    timeoutMs,
  })
  const list = testId('plugin-management-installed-list')
  await control.command('waitFor', list, { timeoutMs })
  const labels = [
    ['OpenAI官方', 'OpenAI official'],
    ['Wework官方', 'Wework official'],
    ['企业内部', 'Enterprise internal'],
    ['个人创建', 'Personal creations'],
    ['内置插件', 'Built-in Plugins'],
    ['第三方市场', 'Third-party marketplace'],
  ]
  const { sources, ranks } = await until(
    async () => {
      const order = JSON.parse(await control.command('getTestIdOrder', list, { timeoutMs }))
      const origins = order.filter(id => id.startsWith('installed-plugin-origin-'))
      const sources = []
      for (const id of origins) {
        sources.push((await control.command('getText', testId(id), { timeoutMs })).trim())
      }
      const ranks = sources.map(source => labels.findIndex(variants => variants.includes(source)))
      return {
        sources,
        ranks,
        fixtureSource: ranks[origins.indexOf(`installed-plugin-origin-${fixtureInstalledId}`)],
      }
    },
    value => value.fixtureSource === 1 && value.ranks.includes(4),
    'The newly installed Wework official fixture and bundled sources did not reach management',
    timeoutMs
  )
  assert.ok(ranks.includes(1), 'The real Wework official fixture must appear in management')
  assert.ok(ranks.includes(4), 'Real bundled plugins must appear in management')
  assert.ok(
    ranks.every(rank => rank >= 0),
    `Unknown installed source labels: ${sources}`
  )
  assert.ok(
    ranks.every((rank, index) => index === 0 || rank >= ranks[index - 1]),
    `Installed plugin sources must follow the marketplace source order: ${sources}`
  )
  await control.command('clickWhenEnabled', testId('plugin-management-back-button'), { timeoutMs })
  await control.command('waitFor', testId('plugins-market-toolbar'), { timeoutMs })
}

async function verifyWeworkMarketplaceInstall(control, cloud, timeoutMs, visibility) {
  const slug = `official-${visibility}-install-warning-e2e`
  const release = await cloud.publishPluginRelease({
    slug,
    version: '1.0.0',
    visibility,
    skills: { [slug]: 'Verify Wework official and internal plugin installation' },
  })
  const listing = await pluginApi(cloud, `/plugins/marketplace/${release.pluginId}`)
  assert.equal(listing.sourceProvider, 'wegent')
  assert.equal(listing.visibility, visibility)
  try {
    await openPlugin(control, { ...release, slug })
    await control.command('clickWhenEnabled', testId('plugins-refresh-button'), { timeoutMs })
    await control.command(
      'clickWhenEnabled',
      testId(`plugin-marketplace-install-${release.pluginId}`)
    )
    await control.command('waitFor', testId('install-plugin-dialog-confirm'), { enabled: true })
    const dialog = JSON.parse(await control.command('snapshot', testId('install-plugin-dialog')))
    assert.equal(
      dialog.testIds.includes('plugin-install-unofficial-warning'),
      false,
      `${visibility} Wework plugins must not show the unofficial-plugin warning`
    )
    assert.equal(await accountPlugin(cloud, slug), undefined)
    await control.command('clickWhenEnabled', testId('install-plugin-dialog-confirm'), {
      timeoutMs,
    })
    await control.command('waitFor', testId(`plugin-marketplace-actions-${release.pluginId}`), {
      timeoutMs,
    })
    const installed = await accountPlugin(cloud, slug)
    assert.ok(installed, 'Official plugin confirmation must install the plugin')
    if (visibility === 'public')
      await verifyInstalledPluginSourceOrder(control, installed.metadata.labels.id)
  } finally {
    const installed = await accountPlugin(cloud, slug)
    if (installed) {
      await pluginApi(cloud, `/plugins/installed/${installed.metadata.labels.id}`, 'DELETE')
    }
  }
}

async function verifyBundledCatalogImage(control, slug) {
  const before = await inventory(control)
  assert.ok(before.sharedInventory.deviceId)
  assert.ok(Number.isSafeInteger(before.catalogRevalidation.sequence))
  const observedAt = Date.now()
  const selector = `${testId(`plugin-marketplace-row-personal-disk:${slug}`)} img`
  const applied = await until(
    async () => (await inventory(control)).catalogRevalidation,
    value =>
      value.sequence > before.catalogRevalidation.sequence &&
      value.appliedAt >= observedAt &&
      value.deviceId === before.sharedInventory.deviceId,
    'Automatic cloud revalidation did not commit and publish the current device catalog',
    DEFAULT_STEP_TIMEOUT_MS
  )
  // A live Codex row can replace the disk row between renderer commands.
  // Capture the source and dimensions of the same decoded image.
  const [{ src, ...image }] = await until(
    async () =>
      JSON.parse(await control.command('getImageLoadState', selector, { value: 'includeSource' })),
    values =>
      values.length === 1 &&
      values[0].complete &&
      values[0].naturalWidth > 0 &&
      values[0].naturalHeight > 0,
    'The personal-disk card image did not decode after automatic cloud revalidation applied',
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.ok(decodeURIComponent(src).includes(`/${slug}/assets/`))
  console.log(
    '[bundled-marketplace-logo] PASS',
    JSON.stringify({
      slug,
      source: 'personal-disk',
      ...image,
      observedAt,
      beforeSequence: before.catalogRevalidation.sequence,
      applied,
    })
  )
}

async function verifyBundledMarketplaceInstall(control, timeoutMs) {
  const slug = 'wework-web-search-builtin'
  const bundled = await until(
    async () => JSON.parse(await control.command('getBundledPluginUpdates', 'body')),
    value => value.states?.[slug]?.status === 'ready',
    'The bundled search plugin did not finish its initial installation',
    timeoutMs
  )
  assert.ok(bundled.marketplace?.defaultPluginNames.includes(slug))
  await openPlugin(control, { slug })
  await verifyPluginSourceTabs(control)
  await refreshPluginInventory(control, timeoutMs)
  await verifyBundledCatalogImage(control, slug)
  const listing = JSON.parse(await control.command('snapshot', 'body'))
  const rows = listing.testIds.filter(
    id => id.startsWith('plugin-marketplace-row-') && id.includes(slug)
  )
  assert.equal(rows.length, 1, 'Expected one real bundled search marketplace row')
  const fixture = { slug, pluginId: rows[0].slice('plugin-marketplace-row-'.length) }
  await uninstallInUi(control, fixture)
  await assertInstallButton(control, fixture)
  for (const action of ['cancel', 'confirm']) {
    await control.command(
      'clickWhenEnabled',
      testId(`plugin-marketplace-install-${fixture.pluginId}`)
    )
    await control.command('waitFor', testId('install-plugin-dialog-confirm'), { enabled: true })
    const dialog = JSON.parse(await control.command('snapshot', testId('install-plugin-dialog')))
    assert.equal(
      dialog.testIds.includes('plugin-install-unofficial-warning'),
      false,
      'An application-bundled plugin must not be described as unofficial'
    )
    assert.equal(
      (await inventory(control)).sharedInventory.installedPlugins.some(
        plugin => plugin.pluginKey === slug
      ),
      false,
      'The bundled plugin must remain uninstalled until confirmation'
    )
    await control.command('clickWhenEnabled', testId(`install-plugin-dialog-${action}`))
    if (action === 'cancel') await assertInstallButton(control, fixture)
  }
  await control.command('waitFor', testId(`plugin-marketplace-actions-${fixture.pluginId}`))
  await until(
    () => inventory(control),
    value => value.sharedInventory.installedPlugins.some(plugin => plugin.pluginKey === slug),
    'Confirming the bundled plugin did not restore its real installed membership'
  )
}

// Extend the CI-covered installation checkpoint without changing its existing assertions.
export function createDesktopScenario(options) {
  const toggle = createToggleScenario(options)
  const temporaryConnections = createCloudTemporaryConnectionStory(options)
  let cloud
  let apiProxy
  const publicationDeletion = {}
  const installedDeletion = {}
  return {
    ...toggle,
    prepareRemoteExecutor: binary => prepareCloudConnectionExecutor(binary, resultDir),
    async handleHttp(...args) {
      return (await temporaryConnections.handleHttp(...args)) || toggle.handleHttp(...args)
    },
    appEnvironment: {
      ...toggle.appEnvironment,
      WEWORK_E2E_OPEN_DIALOG_PATH: authorPluginImportPath,
    },
    setCloudEnvironment(value) {
      cloud = value
      toggle.setCloudEnvironment(value)
    },
    async verify(control) {
      await cloud.waitForConnectedAppDevice()
      await verifyBundledMarketplaceInstall(control, options.workbenchReadyTimeoutMs)
      const slug = 'unofficial-install-warning-e2e'
      const release = await publishPersonalWarningFixture(cloud, slug)
      const fixture = { ...release, slug }
      try {
        await openPlugin(control, fixture)
        await control.command('clickWhenEnabled', testId('plugins-refresh-button'), {
          timeoutMs: options.workbenchReadyTimeoutMs,
        })
        const install = testId(`plugin-marketplace-install-${release.pluginId}`)
        await control.command('waitFor', install, {
          timeoutMs: options.workbenchReadyTimeoutMs,
        })
        // Refresh keeps the catalog visible while reconciliation blocks installs.
        await control.command('clickWhenEnabled', install)
        await control.command('waitFor', testId('plugin-install-unofficial-warning'))
        assert.equal(await accountPlugin(cloud, slug), undefined)
        await control.command('click', testId('install-plugin-dialog-cancel'))
        await control.command('waitFor', install)
        assert.equal(await accountPlugin(cloud, slug), undefined)
        await control.command('clickWhenEnabled', install)
        await control.command('waitFor', testId('plugin-install-unofficial-warning'))
        await control.command('clickWhenEnabled', testId('install-plugin-dialog-confirm'), {
          timeoutMs: options.workbenchReadyTimeoutMs,
        })
        await control.command('waitFor', testId(`plugin-marketplace-actions-${release.pluginId}`), {
          timeoutMs: options.workbenchReadyTimeoutMs,
        })
        assert.ok(await accountPlugin(cloud, slug), 'Confirmation must install the real plugin')
      } finally {
        const installed = await accountPlugin(cloud, slug)
        if (installed) {
          await pluginApi(cloud, `/plugins/installed/${installed.metadata.labels.id}`, 'DELETE')
        }
        await deletePersonalPluginListing(
          (...args) => personalPluginRequest(cloud, ...args),
          release.pluginId
        )
      }
      for (const visibility of ['workspace', 'public']) {
        await verifyWeworkMarketplaceInstall(
          control,
          cloud,
          options.workbenchReadyTimeoutMs,
          visibility
        )
      }
      await verifyAccountConnectionRelease(
        control,
        cloud,
        (...args) => personalPluginRequest(cloud, ...args),
        join(resultDir, 'account-connection-releases'),
        options.uiTimeoutMs
      )
      await temporaryConnections.verify(control, cloud)
      await verifyPersonalPluginVersionSubmission({
        cloudEnvironment: cloud,
        control,
        executorHome: options.executorHome,
        codexHome: join(options.executorHome, 'codex'),
        userDataDirectory: options.electronUserDataDirectory,
        restartDesktopApp: options.restartDesktopApp,
        verifySharedLifecycle: async restartDesktopApp => {
          toggle.setRestartDesktopApp(restartDesktopApp)
          await toggle.verify(control)
        },
      })
      apiProxy = await new TransportFaultProxy(cloud.backendUrl).start()
      await signInDesktopCloud(control, cloud, { backendUrl: apiProxy.url })
      const prepareSource = async name => {
        const root = join(resultDir, 'personal-publication-delete-fixture')
        await mkdir(root, { recursive: true })
        await importPersonalSource(control, root, '1.0.0', false, name, name)
      }
      await verifyPersonalPublicationDeletion({
        cloud,
        control,
        apiProxy,
        report: publicationDeletion,
        prepareSource,
      })
      await verifyInstalledPersonalPluginDeletion({
        cloud,
        control,
        prepareSource,
        report: installedDeletion,
      })
    },
    diagnostics: () => ({ publicationDeletion, installedDeletion, requests: apiProxy?.requests }),
    async cleanup() {
      await apiProxy?.stop()
    },
  }
}
