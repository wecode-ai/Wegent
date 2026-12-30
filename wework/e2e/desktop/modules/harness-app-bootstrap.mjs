import {
  LEGACY_INSTALLATION_ID,
  MODEL_LABEL,
  openWorkbenchMenu,
  setExperimentalFeatures,
  waitForElementCount,
  ZIP_BACKPRESSURE_CONTENT,
} from './harness-app-fixture.mjs'
import assert from 'node:assert/strict'
import { telemetryEvents } from './response-protocol.mjs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { verifyDownloadedDshRuntimeCache } from './dsh-runtime-cache.mjs'
import { fetchLocalRuntime } from './runtime-request.mjs'
import { request } from 'node:http'
import { SELECTED_DESKTOP_SEGMENT } from './shared.mjs'
import { createPreparationObserver } from './preparation-progress.mjs'
import { waitForValue } from './wait.mjs'

export async function prepareHarnessAppUi(
  control,
  { uiTimeoutMs, captureScreenshot, electronUserDataDirectory, resultDir, legacyPackagePath }
) {
  const observe = createPreparationObserver({ checkpoint: SELECTED_DESKTOP_SEGMENT })
  const showTaskSidebar = async experiments => {
    await setExperimentalFeatures(control, experiments, uiTimeoutMs)
    await control.command('navigate', 'body', { value: '/' })
    await control.command(
      'waitFor',
      '[data-testid="desktop-view-navigation"] [data-testid="workbench-launcher"]',
      { visible: true, timeoutMs: uiTimeoutMs }
    )
  }
  await showTaskSidebar(true)
  await openWorkbenchMenu(control, uiTimeoutMs)
  await captureScreenshot(control, 'harness-apps-00-experiments-on.png', 'body')
  await control.command('click', '[data-testid="workbench-launcher"]')

  await showTaskSidebar(false)
  await captureScreenshot(control, 'harness-apps-01-sidebar-entry.png', 'body')
  await openWorkbenchMenu(control, uiTimeoutMs)
  await control.command('waitFor', '[data-testid="workbench-launcher-list"] [role="status"]', {
    visible: true,
    text: '还没有自定义工作台',
    timeoutMs: uiTimeoutMs,
  })
  await captureScreenshot(control, 'harness-apps-02-workbench-menu.png', 'body')
  await control.command('click', '[data-testid="workspace-tab-add-smart-app"]')
  await control.command(
    'waitFor',
    '[data-testid="applications-tab-smart-app"][aria-selected="true"]',
    {
      timeoutMs: uiTimeoutMs,
    }
  )
  await control.command('waitFor', '[data-testid="smart-apps-marketplace-page"]', {
    timeoutMs: uiTimeoutMs,
  })
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        '[data-testid="applications-smart-app-experimental-badge"]'
      )
    ),
    0,
    'The workbench tab must not be marked experimental'
  )
  const marketplaceRequest = await control.awaitTelemetryEvent('smart_app_marketplace_opened')
  const marketplaceEvent = telemetryEvents(marketplaceRequest.payload).find(
    event => event.event === 'smart_app_marketplace_opened'
  )
  assert.equal(marketplaceEvent?.properties.domain, 'smart_app')
  await control.command('waitFor', '[data-testid="sidebar-worklists-scroll"]', {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', '[data-testid="smart-apps-section-nav"]', {
    text: '市场',
    timeoutMs: uiTimeoutMs,
  })
  await captureScreenshot(control, 'harness-apps-03-marketplace.png', 'body')
  const marketplaceSnapshot = JSON.parse(await control.command('snapshot', 'body'))
  assert.ok(
    marketplaceSnapshot.location.includes('/sites?app_type=smart_app'),
    `Smart app marketplace did not open from the workbench menu: ${marketplaceSnapshot.location}`
  )
  const marketplaceText = await control.command(
    'getText',
    '[data-testid="smart-apps-marketplace-page"]'
  )
  assert.ok(
    !marketplaceText.includes('创建智能应用') && !marketplaceText.includes('导入应用'),
    'Smart app marketplace unexpectedly exposed creation actions'
  )
  await control.command('waitFor', '[data-testid="smart-app-marketplace-item-1"]', {
    text: 'DSH E2E Smoke',
    timeoutMs: uiTimeoutMs,
  })
  await control.command('click', '[data-testid="smart-app-marketplace-item-1"] > button')
  await control.command('waitFor', '[data-testid="smart-app-details"]', {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', '[data-testid="smart-app-details-content"]', {
    text: '主要能力',
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', '[data-testid="smart-app-details-footer"]', {
    text: '下载并安装',
    timeoutMs: uiTimeoutMs,
  })
  await captureScreenshot(control, 'harness-apps-03-details.png', 'body')
  await control.command('press', 'body', { key: 'Escape' })
  await waitForElementCount(
    control,
    '[data-testid="smart-app-details"]',
    0,
    uiTimeoutMs,
    'Smart app details dialog did not close after Escape'
  )
  await control.command('click', '[data-testid="smart-app-marketplace-install-1"]')
  await control.command('waitFor', '[data-testid="harness-app-preview"]', {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('clickWhenEnabled', '[data-testid="harness-app-install-confirm"]', {
    timeoutMs: uiTimeoutMs,
  })
  const installRequest = await control.awaitTelemetryEvent('smart_app_install_succeeded')
  const installEvent = telemetryEvents(installRequest.payload).find(
    event => event.event === 'smart_app_install_succeeded'
  )
  assert.ok(installEvent, 'Smart App install telemetry event was missing')
  assert.equal(installEvent?.properties.domain, 'smart_app')
  assert.equal('smart_app_name' in installEvent.properties, false)
  await control.command('waitFor', '[data-testid="harness-app-start-market-1"]', {
    timeoutMs: uiTimeoutMs,
  })
  const downloadedInstallations = JSON.parse(
    await readFile(join(electronUserDataDirectory, 'harness-apps/installations.json'), 'utf8')
  )
  const installed = downloadedInstallations.find(item => item.id === 'market-1')
  assert.ok(installed, 'Downloaded Smart App was not registered')
  assert.equal(
    await readFile(
      join(installed.packagePath, 'packages/bundle/smoke-app/lib/zip-backpressure.txt'),
      'utf8'
    ),
    ZIP_BACKPRESSURE_CONTENT,
    'Electron truncated the downloaded Smart App asset during extraction'
  )
  const officialManagementTabId = await control.command(
    'getAttribute',
    '[data-workspace-tab-content][aria-hidden="false"]',
    { value: 'data-workspace-tab-content' }
  )
  assert.ok(
    officialManagementTabId,
    'Official Harness management page did not expose its workspace tab ID'
  )
  await control.command('click', '[data-testid="harness-app-start-market-1"]')
  await control.command('waitFor', '[data-testid="harness-app-launch-market-1"]', {
    timeoutMs: 60_000,
  })
  await control.command('waitFor', '[data-testid="app-iframe-harness-market-1"]', {
    timeoutMs: 600_000,
  })
  const installations = JSON.parse(
    await readFile(join(electronUserDataDirectory, 'harness-apps', 'installations.json'), 'utf8')
  )
  assert.equal(
    installations.find(item => item.id === 'market-1')?.runtimeVersion,
    '0.2.0-rc.2',
    'A Smart app with desktop capabilities must use the authenticated runtime'
  )
  const appPages = '[data-testid="app-iframe-harness-market-1"]'
  const pages = await openSmartAppInOverflowingStrip(control, appPages, uiTimeoutMs)
  const stopTargets = await prepareSmartAppStop(control, appPages, pages, uiTimeoutMs)
  await control.command('click', `[data-testid="workspace-tab-select-${officialManagementTabId}"]`)
  await control.command(
    'waitFor',
    `[data-testid="workspace-tab-select-${officialManagementTabId}"][aria-selected="true"]`,
    {
      timeoutMs: uiTimeoutMs,
    }
  )
  await captureScreenshot(control, 'harness-apps-03a-official-running.png', 'body')
  await control.command('waitFor', '[data-testid="smart-app-marketplace-actions-1"]', {
    timeoutMs: 60_000,
  })
  await control.command('click', '[data-testid="smart-app-marketplace-actions-1"]')
  await control.command('waitFor', `[data-testid="smart-app-stop-menu-market-1"]`, {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('click', `[data-testid="smart-app-stop-menu-market-1"]`)
  await waitForElementCount(control, appPages, 0, uiTimeoutMs, 'Stop left a Smart app page open')
  await control.command(
    'waitFor',
    `[data-testid="workspace-tab-select-${officialManagementTabId}"][aria-selected="true"]`
  )
  await control.command('waitFor', '[data-testid="harness-app-start-market-1"]', {
    timeoutMs: 30_000,
  })
  await verifyStoppedSmartAppTabs(control, stopTargets, uiTimeoutMs)
  await control.command('click', '[data-testid="smart-apps-section-marketplace"]')
  await control.command('waitFor', '[data-testid="smart-apps-marketplace-page"]', {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('click', '[data-testid="smart-apps-section-owned"]')
  await control.command('waitFor', '[data-testid="smart-apps-owned-page"]', {
    timeoutMs: uiTimeoutMs,
  })

  await observe('legacy-app-verification', () =>
    verifyLegacyAppLaunch(control, {
      legacyPackagePath,
      electronUserDataDirectory,
      uiTimeoutMs,
    })
  )
  const legacyRuntimeCache = await observe('legacy-cache-verification', () =>
    verifyDownloadedDshRuntimeCache(join(resultDir, 'harness-runtime'), '0.1.0-rc.8')
  )

  return { legacyRuntimeCache }
}

async function chooseAnotherSmartAppTab(control, appPages, count, timeoutMs) {
  const menu = '[data-testid="workspace-tab-add-menu"]'
  const tabId = () =>
    control.command(
      'getAttribute',
      `[data-workspace-tab-content][aria-hidden="false"] ${appPages}`,
      {
        value: 'data-workspace-tab-id',
      }
    )
  const first = await tabId()
  assert.ok(first, 'The original Smart app must be active')
  // Restoring focus to the old tab after a menu selection would scroll the new one out of view.
  await control.command('click', `[data-testid="workspace-tab-select-${first}"]`)
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-add"]', { visible: true })
  await control.command('waitFor', `${menu} [data-testid="workspace-tab-add-task"]`, {
    visible: true,
    enabled: true,
  })
  const app = `${menu} [data-testid="workspace-tab-add-smart-app-market-1"]`
  await control.command('scrollIntoView', app, { visible: true })
  assert.equal(Number(await control.command('getElementCount', appPages)), count)
  assert.equal(await tabId(), first, 'Opening New tab must leave the original page selected')
  await control.command('clickWhenEnabled', app, { visible: true })
  await waitForElementCount(
    control,
    appPages,
    count + 1,
    timeoutMs,
    'Expected another Smart app page'
  )
  const second = await tabId()
  assert.ok(second && second !== first, 'Choosing the Smart app must select a new page')
  await control.command(
    'waitFor',
    `[data-testid="workspace-tab-select-${second}"][aria-selected="true"]`
  )
  return { first, second }
}

async function openSmartAppInOverflowingStrip(control, appPages, timeoutMs) {
  // On macOS the new header fits all three tabs at 720px. Use the wrapped row
  // with less than three tab widths left after the New tab button and padding.
  const width = process.platform === 'darwin' ? 344 : 760
  const strip = '[data-testid="workspace-tab-strip"]'
  const add = '[data-testid="workspace-tab-add"]'
  const metrics = async selector => JSON.parse(await control.command('getElementMetrics', selector))
  const previous = await control.command('setMainWindowSize', 'body', {
    value: JSON.stringify({ width, height: 700 }),
  })
  try {
    const [, button] = await waitForValue(
      () => metrics(`${strip}, ${add}`),
      ([tabs, plus]) =>
        tabs?.viewportWidth === width &&
        tabs.scrollWidth > tabs.clientWidth &&
        plus?.hitTestVisible,
      'The narrow tab strip must overflow with New tab reachable',
      timeoutMs
    )
    const pages = await chooseAnotherSmartAppTab(control, appPages, 1, timeoutMs)
    const { second } = pages
    // The entering tab starts narrower than its slot. Check the final close button position.
    await waitForValue(
      () =>
        control.command('getComputedStyleValue', `[data-testid="workspace-tab-${second}"]`, {
          value: 'transform',
        }),
      transform => transform === 'none',
      'The new Smart app tab did not finish entering',
      timeoutMs
    )
    const [tabs, close, plus] = await metrics(
      `${strip}, [data-testid="workspace-tab-close-${second}"], ${add}`
    )
    assert.equal(tabs.viewportWidth, width)
    assert.ok(
      tabs.scrollWidth > tabs.clientWidth && tabs.scrollLeft > 0,
      'The strip must scroll to the new tab'
    )
    for (const target of [button, close, plus]) {
      assert.ok(target.hitTestVisible, 'New tab and Close must be clickable')
      assert.ok(target.width >= 44, 'Narrow window controls must keep their full hit area')
      assert.equal(target.visibleIntersection.width, target.width)
      assert.equal(target.visibleIntersection.height, target.height)
    }
    assert.ok(
      close.right <= tabs.right && tabs.right <= plus.left,
      'The tab must not overlap New tab'
    )
    await control.command('setMainWindowSize', 'body', {
      value: JSON.stringify({ width: 375, height: 700 }),
    })
    await waitForValue(
      () => metrics(`${strip}, ${add}`),
      ([list, target]) =>
        list?.viewportWidth === 375 &&
        list.top >= 48 &&
        target?.hitTestVisible &&
        target.visibleIntersection?.width === 44,
      'New tab must remain available on its own row below the window controls',
      timeoutMs
    )
    if (process.platform === 'win32' || process.platform === 'linux') {
      const controls = await metrics(
        '[data-testid="chrome-titlebar"] :is([data-testid="application-menu-button"], [data-sidebar-toggle], [data-testid="workbench-launcher"], [data-testid="window-frame-controls"] button)'
      )
      assert.equal(controls.length, 6, 'Expected three rail buttons and three window controls')
      for (const target of controls) {
        assert.ok(target.hitTestVisible && target.width >= 44, 'Keep the window controls usable')
        assert.equal(target.visibleIntersection.width, target.width)
      }
    }
    return pages
  } finally {
    await control.command('setMainWindowSize', 'body', { value: previous })
  }
}

async function launchCatalog(control) {
  return JSON.parse(
    await control.command('getHarnessAppLaunchDiagnostics', 'body', { value: 'market-1' })
  )
}

async function prepareSmartAppStop(control, appPages, { first, second }, timeoutMs) {
  // Keep the original launcher and a copy pinned, plus one page that must close.
  const pinned = [second, first]
  const { second: unpinned } = await chooseAnotherSmartAppTab(control, appPages, 2, timeoutMs)
  for (const id of pinned) {
    await control.command('contextMenu', `[data-testid="workspace-tab-select-${id}"]`)
    await control.command('clickWhenEnabled', '[data-testid="workspace-tab-pin"]')
    await waitForElementCount(
      control,
      `[data-testid="workspace-tab-close-${id}"]`,
      0,
      timeoutMs,
      'Pinning a Smart app tab did not remove its close button'
    )
  }
  // Electron mounts guests outside their tab panels, so track their labels before stopping.
  const guests = []
  for (const id of [...pinned, unpinned]) {
    const label = await control.command(
      'getAttribute',
      `${appPages}[data-workspace-tab-id="${id}"]`,
      {
        value: 'data-embedded-browser-label',
      }
    )
    assert.ok(label, 'Expected a Smart app guest label')
    guests.push(`webview[data-wework-browser-label="${label}"]`)
  }
  const selector = guests.join(', ')
  await waitForElementCount(control, selector, 3, timeoutMs, 'Expected three Smart app WebViews')
  assert.equal((await launchCatalog(control))?.installationId, 'market-1')
  return { pinned, unpinned, guests: selector }
}

async function verifyStoppedSmartAppTabs(control, { pinned, unpinned, guests }, timeoutMs) {
  await waitForElementCount(control, guests, 0, timeoutMs, 'Stop left a Smart app WebView mounted')
  await waitForElementCount(
    control,
    `[data-workspace-tab-content="${unpinned}"]`,
    0,
    timeoutMs,
    'Stop left the unpinned Smart app tab open'
  )
  await control.command('dispatchLocalModelSettingsChangedThenMacrotask', 'body')
  assert.equal(await launchCatalog(control), null, 'Stop left a Smart app launcher subscribed')
  // Keep management active. Selecting the stopped tab would resume the app.
  for (const id of pinned) {
    const tab = `[data-testid="workspace-tab-select-${id}"]`
    await control.command('waitFor', `${tab}[aria-selected="false"]`)
    await control.command(
      'waitFor',
      `[data-workspace-tab-content="${id}"] [data-testid="harness-app-resume-market-1"]`
    )
    await control.command('contextMenu', tab)
    await control.command('clickWhenEnabled', '[data-testid="workspace-tab-unpin"]')
    await control.command('clickWhenEnabled', `[data-testid="workspace-tab-close-${id}"]`)
    await waitForElementCount(control, tab, 0, timeoutMs, 'Could not close the unpinned tab')
  }
}

async function verifyLegacyAppLaunch(
  control,
  { legacyPackagePath, electronUserDataDirectory, uiTimeoutMs }
) {
  const id = LEGACY_INSTALLATION_ID
  await control.command('dropPaths', '[data-testid="smart-apps-owned-page"]', {
    value: JSON.stringify([
      {
        uri: pathToFileURL(legacyPackagePath).href,
        name: `${id}.zip`,
        mimeType: 'application/zip',
      },
    ]),
  })
  await control.command('waitFor', `[data-testid="smart-app-created-item-${id}"]`, {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('navigate', 'body', { value: '/sites?app_type=smart_app&view=owned' })
  const modelSelector = `[data-testid="harness-app-model-${id}"]`
  await control.command('waitFor', modelSelector, {
    enabled: true,
    timeoutMs: uiTimeoutMs,
  })
  await control.command('select', modelSelector, { by: 'label', value: MODEL_LABEL })
  const managementTabId = await control.command(
    'getAttribute',
    '[data-workspace-tab-content][aria-hidden="false"]',
    { value: 'data-workspace-tab-content' }
  )
  assert.ok(managementTabId, 'The legacy fixture management tab was not available')
  await control.command('clickWhenEnabled', `[data-testid="harness-app-start-${id}"]`, {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', `[data-testid="app-iframe-harness-${id}"]`, {
    timeoutMs: 600_000,
  })
  const installations = JSON.parse(
    await readFile(join(electronUserDataDirectory, 'harness-apps', 'installations.json'), 'utf8')
  )
  const legacy = installations.find(item => item.id === id)
  assert.equal(legacy?.state, 'running')
  assert.equal(legacy.error, null)
  assert.equal(legacy.runtimeVersion, '0.1.0-rc.8')
  assert.match(legacy.webUrl, /^http:\/\/127\.0\.0\.1:\d+\/?$/)
  const page = await fetch(legacy.webUrl)
  assert.equal(page.status, 401, 'An unauthenticated client could access the legacy runtime')
  const api = await fetch(new URL('/api/settings.describe', legacy.webUrl))
  assert.equal(api.status, 401, 'An unauthenticated client could access the legacy API')
  await verifyLegacyWebSocketAuthentication(legacy.webUrl)
  const authenticatedPage = await fetchLocalRuntime(
    control,
    new URL('/wework/legacy-compatibility-page', legacy.webUrl)
  )
  assert.equal(authenticatedPage.status, 200)
  assert.match(
    await authenticatedPage.text(),
    /<html[\s>]/i,
    'The legacy app did not serve its application'
  )
  const profile = JSON.parse(
    await readFile(
      join(
        electronUserDataDirectory,
        'harness-apps',
        'instances',
        id,
        'profiles',
        'smoke',
        'package.json'
      ),
      'utf8'
    )
  )
  assert.ok(
    !Object.keys(profile.dependencies).some(name =>
      ['@wegent/dsh-electron-host', '@wework/dsh-browser-auth'].includes(name)
    ),
    'A legacy runtime must not expose the privileged Electron host bridge'
  )
  const hostResponse = await fetchLocalRuntime(
    control,
    new URL('/wework/electron-host/v1/invoke', legacy.webUrl),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'desktop.getInfo', params: {} }),
    }
  )
  assert.equal(hostResponse.status, 405, 'A legacy app exposed the privileged invoke endpoint')
  await removeLegacyAppFixture(control, id, managementTabId, uiTimeoutMs)
}

async function verifyLegacyWebSocketAuthentication(baseUrl) {
  const status = await new Promise((resolve, reject) => {
    const outgoing = request(new URL('/api/events', baseUrl), {
      headers: { Connection: 'Upgrade', Upgrade: 'websocket' },
      signal: AbortSignal.timeout(10_000),
    })
    outgoing.on('response', response => {
      response.resume()
      resolve(response.statusCode)
    })
    outgoing.on('upgrade', (response, socket) => {
      socket.destroy()
      resolve(response.statusCode)
    })
    outgoing.on('error', reject)
    outgoing.end()
  })
  assert.equal(status, 401, 'An unauthenticated client could upgrade the legacy WebSocket')
}

async function removeLegacyAppFixture(control, id, managementTabId, uiTimeoutMs) {
  const legacyTabId = await control.command(
    'getAttribute',
    '[data-workspace-tab-content][aria-hidden="false"]',
    { value: 'data-workspace-tab-content' }
  )
  assert.ok(legacyTabId, 'The legacy Smart app did not expose its workspace tab ID')
  await control.command('click', `[data-testid="workspace-tab-close-${legacyTabId}"]`)
  await control.command('click', `[data-testid="workspace-tab-select-${managementTabId}"]`)
  await control.command('waitFor', `[data-testid="smart-app-actions-${id}"]`, {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('click', `[data-testid="smart-app-actions-${id}"]`)
  await control.command('clickWhenEnabled', `[data-testid="smart-app-remove-local-${id}"]`)
  await control.command('waitFor', '[data-testid="smart-app-remove-local-confirm"]', {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('click', '[data-testid="smart-app-remove-local-confirm"]')
  await waitForElementCount(
    control,
    `[data-testid="smart-app-created-item-${id}"]`,
    0,
    uiTimeoutMs,
    'The legacy Smart app fixture was not removed'
  )
}
