import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  createHarnessPackage,
  MODEL_LABEL,
  openWorkbenchMenu,
  setExperimentalFeatures,
} from './harness-app-fixture.mjs'
import { LOCAL_MODEL_CASES } from './shared.mjs'
import { waitForEmbeddedBrowserVisibility } from './embedded-browser-visibility.mjs'
import { verifySplitFrame, waitForElementWidth } from './layout-metrics.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'
import { fetchLocalRuntime } from './runtime-request.mjs'
import {
  readActiveHarnessModelRoutes,
  readPendingHarnessModelRoutes,
} from './harness-app-model-configuration.mjs'

/** Created by this checkpoint so its DSH profile pins the Wework default model. */
const INSTALLED_APP_ID = 'dsh-e2e-multi-model'
/** A second installation whose invalid profile patch keeps DSH from booting. */
const FAILING_APP_ID = 'dsh-e2e-model-failure'
/** A local model that lists normally but cannot register a proxy route. */
const UNAVAILABLE_MODEL_ID = 'desktop-e2e-unavailable-model'
const UNAVAILABLE_MODEL_LABEL = 'Desktop E2E Unavailable'
const LOCAL_MODEL_SETTINGS_STORAGE_KEY = 'wework.localModelSettings.v1'

const DEFAULT_MODEL = LOCAL_MODEL_CASES.find(model => model.protocol === 'chat')
const EXTRA_MODEL = LOCAL_MODEL_CASES.find(model => model.protocol === 'responses')
const UNAVAILABLE_MODEL_UPSTREAM = 'desktop-e2e-unavailable-upstream'

export async function verifyHarnessAppModels(
  control,
  { uiTimeoutMs, electronUserDataDirectory, resultDir, captureScreenshot }
) {
  assert.ok(DEFAULT_MODEL, 'Desktop E2E chat model fixture is missing')
  assert.ok(EXTRA_MODEL, 'Desktop E2E responses model fixture is missing')
  control.setScenario('harness_app_models')

  await setExperimentalFeatures(control, false, uiTimeoutMs)
  await verifyCoreDshModels(control)
  const readyCountBeforeSeed = control.readyCount
  await control.command('reloadMainWindow', 'body', { timeoutMs: 90_000 })
  await control.awaitReadyAfter(readyCountBeforeSeed)
  await injectInvalidLegacyModelForRejectionTest(control)
  await openSmartAppsTab(control, uiTimeoutMs)
  await openOwnedApps(control, uiTimeoutMs)

  const packagePath = await createHarnessPackage(resultDir, INSTALLED_APP_ID, '0.2.0-rc.2', {
    cordisPatch: '[]\n',
  })
  await control.command('dropPaths', '[data-testid="smart-apps-owned-page"]', {
    value: JSON.stringify([
      {
        uri: pathToFileURL(packagePath).href,
        name: `${INSTALLED_APP_ID}.zip`,
        mimeType: 'application/zip',
      },
    ]),
  })
  await control.command('waitFor', `[data-testid="smart-app-created-item-${INSTALLED_APP_ID}"]`, {
    timeoutMs: uiTimeoutMs,
  })
  await selectHarnessAppModel(control, INSTALLED_APP_ID, MODEL_LABEL, uiTimeoutMs)
  const ownedTabId = await control.command(
    'getAttribute',
    '[data-workspace-tab-content][aria-hidden="false"]',
    { value: 'data-workspace-tab-content' }
  )
  assert.ok(ownedTabId, 'The owned Smart apps page did not own a workspace tab')
  const gates = runtimeTransportGates(control)
  await startWithCatalogRefresh(control, { gates, ownedTabId, uiTimeoutMs, resultDir })
  await verifySmartAppSidebar(control)
  await captureScreenshot(control, 'harness-apps-12-multi-model-started.png', 'body')

  const installation = await waitForRunningInstallation(
    electronUserDataDirectory,
    INSTALLED_APP_ID,
    30_000
  )
  const remainingGuest = await verifyIndependentHarnessTabs(control, installation, uiTimeoutMs)
  const instanceDirectory = join(
    electronUserDataDirectory,
    'harness-apps',
    'instances',
    INSTALLED_APP_ID
  )
  const routes = await waitForActiveHarnessModelRoutes(instanceDirectory)
  const defaultRoute = routes.find(route => route.id === 'wework-local')
  assert.ok(defaultRoute, 'The selected Wework model must keep the original default provider')
  const extraRoute = routes.find(route => route.displayName === EXTRA_MODEL.labels[1])
  assert.ok(extraRoute, 'The extra Wework model was not written as its own DSH provider')
  assert.notEqual(
    extraRoute.baseUrl,
    defaultRoute.baseUrl,
    'The extra Wework model reused the selected model proxy route'
  )
  assert.equal(
    routes.some(route => route.displayName === UNAVAILABLE_MODEL_LABEL),
    false,
    'A model whose proxy route failed was still registered as a DSH provider'
  )

  // DSH reads the generated settings itself; its catalog proves it loaded every
  // provider instead of this test only inspecting the file Wework wrote.
  const providerGroups = await waitForDshValue(
    () => dshRequest(control, installation.webUrl, 'session/modelCatalog', {}),
    value => value.groups.some(group => group.id === 'wework-local'),
    30_000
  ).then(value => value.groups)
  assert.equal(
    providerGroups.some(group => group.name === UNAVAILABLE_MODEL_LABEL),
    false,
    'DSH loaded a provider whose proxy route was never registered'
  )
  assert.equal(
    providerGroups.some(group => group.name === MODEL_LABEL),
    false,
    'The selected model must not be duplicated as an extra provider'
  )

  const sessionId = await exerciseModelRoutes(control, installation, {
    resultDir,
    screenshotName: 'harness-apps-13-multi-model-routes.png',
    captureScreenshot,
  })

  // A failed launch must release the routes it registered before DSH started,
  // and it must not disturb the app that is already running.
  const failingPackagePath = await createHarnessPackage(resultDir, FAILING_APP_ID, '0.2.0-rc.2', {
    cordisPatch: '- id: [unterminated\n',
  })
  await selectOwnedAppsTab(control, ownedTabId, uiTimeoutMs)
  await control.command('dropPaths', '[data-testid="smart-apps-owned-page"]', {
    value: JSON.stringify([
      {
        uri: pathToFileURL(failingPackagePath).href,
        name: `${FAILING_APP_ID}.zip`,
        mimeType: 'application/zip',
      },
    ]),
  })
  await control.command('waitFor', `[data-testid="smart-app-created-item-${FAILING_APP_ID}"]`, {
    timeoutMs: uiTimeoutMs,
  })
  await selectHarnessAppModel(control, FAILING_APP_ID, MODEL_LABEL, uiTimeoutMs)
  await control.command('clickWhenEnabled', `[data-testid="harness-app-start-${FAILING_APP_ID}"]`, {
    timeoutMs: 60_000,
  })
  const failedRoutes = await waitForFailedLaunchRoutes(
    electronUserDataDirectory,
    FAILING_APP_ID,
    60_000
  )
  assert.ok(failedRoutes.length > 1, 'The failed launch never registered its model routes')
  await waitForReleasedRoutes(failedRoutes, 120_000)

  const afterFailurePrompt = `HARNESS_AFTER_FAILURE_PROMPT_${randomUUID()}`
  await dshRequest(control, installation.webUrl, 'session/prompt', {
    request: {
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: afterFailurePrompt }],
    },
  })
  await waitForHarnessModelRequest(control, afterFailurePrompt, EXTRA_MODEL.modelId, 30_000)
  await waitForSessionIdle(control, installation.webUrl, sessionId, 30_000)

  // Closing the app tab must stop the runtime and release every route, not just
  // the route used by the selected model.
  const appTabId = await harnessAppTabId(control, INSTALLED_APP_ID)
  await closeHarnessAppTab(control, appTabId, INSTALLED_APP_ID, uiTimeoutMs)
  await waitForSelectorGone(control, remainingGuest, uiTimeoutMs)
  await waitForReleasedRoutes([defaultRoute, extraRoute], 60_000)

  const reopened = await startInstalledHarnessApp(control, INSTALLED_APP_ID, {
    gates,
    uiTimeoutMs,
    electronUserDataDirectory,
  })
  const reopenedRoutes = await waitForActiveHarnessModelRoutes(instanceDirectory)
  const reopenedDefaultRoute = reopenedRoutes.find(route => route.id === 'wework-local')
  const reopenedExtraRoute = reopenedRoutes.find(
    route => route.displayName === EXTRA_MODEL.labels[1]
  )
  assert.ok(reopenedDefaultRoute, 'Reopening the Smart app lost the default model route')
  assert.ok(reopenedExtraRoute, 'Reopening the Smart app lost the extra model route')
  await exerciseModelRoutes(control, reopened, {
    resultDir,
    screenshotName: 'harness-apps-14-reopened-model-routes.png',
    captureScreenshot,
  })

  const reopenedTabId = await harnessAppTabId(control, INSTALLED_APP_ID)
  await closeHarnessAppTab(control, reopenedTabId, INSTALLED_APP_ID, uiTimeoutMs)
  await waitForReleasedRoutes([reopenedDefaultRoute, reopenedExtraRoute], 60_000)

  await verifyCloseDuringTokenHandoff(control, {
    gates,
    ownedTabId,
    uiTimeoutMs,
    electronUserDataDirectory,
    instanceDirectory,
    resultDir,
    captureScreenshot,
  })

  const readyCountBeforeCleanup = control.readyCount
  await control.command('removeLocalStorageItem', 'body', {
    value: LOCAL_MODEL_SETTINGS_STORAGE_KEY,
  })
  await control.command('reloadMainWindow', 'body', { timeoutMs: 90_000 })
  await control.awaitReadyAfter(readyCountBeforeCleanup)
  await control.command('waitFor', '[data-testid="workbench-launcher"]', {
    timeoutMs: uiTimeoutMs,
  })
}

async function verifyCoreDshModels(control) {
  const coreUrl = await control.command('getLocationOrigin', 'body')
  const labels = [MODEL_LABEL, EXTRA_MODEL.labels[1]]
  const catalog = await waitForDshValue(
    () => dshRequest(control, coreUrl, 'session/modelCatalog', {}),
    value =>
      labels.every(label =>
        value.groups.some(group => group.id.startsWith('wework-model-') && group.name === label)
      ),
    30_000
  )
  for (const label of labels) {
    const provider = catalog.groups.find(
      group => group.id.startsWith('wework-model-') && group.name === label
    )
    assert.deepEqual(
      provider.models.map(model => model.id),
      ['wework-selected'],
      `Core DSH did not receive the synchronized Wework model ${label}`
    )
  }
}

async function armHostResponse(gates, id, name, hold = true) {
  await gates.arm({
    id,
    kind: 'response',
    name,
    where: [{ path: 'params.installationId', equals: INSTALLED_APP_ID }],
    hold,
  })
}

async function startWithCatalogRefresh(control, { gates, ownedTabId, uiTimeoutMs, resultDir }) {
  const id = 'catalog-refresh-start'
  const webviewId = 'smart-app-webview-open'
  try {
    await gates.arm({
      id: webviewId,
      kind: 'response',
      name: 'browser.open',
      where: [{ path: 'params.label', equals: 'smart-app:' + INSTALLED_APP_ID }],
      hold: true,
    })
    await armHostResponse(gates, id, 'smartApps.start')
    await control.command(
      'clickWhenEnabled',
      `[data-testid="harness-app-start-${INSTALLED_APP_ID}"]`,
      { timeoutMs: 60_000 }
    )
    await control.command('waitFor', `[data-testid="harness-app-launch-${INSTALLED_APP_ID}"]`, {
      timeoutMs: 60_000,
    })
    // The real runtime is running in Electron, but its start response has not
    // reached the launcher. Refreshing the catalog must not cancel this launch.
    await gates.wait(id, undefined, 600_000)
    await refreshModelCatalogDuringLaunch(control, uiTimeoutMs)
    await gates.release(id)
    await control.command('waitFor', `[data-testid="app-iframe-harness-${INSTALLED_APP_ID}"]`, {
      timeoutMs: 600_000,
    })
    await gates.wait(webviewId, undefined, uiTimeoutMs)
    await verifySmartAppLoadingHandoff(control, { gates, webviewId, ownedTabId, uiTimeoutMs })
  } finally {
    await gates.save(resultDir, 'harness-model-catalog-refresh.json', [id, webviewId])
    await gates.reset()
  }
}

async function verifyPendingOverSmartApp(control, { panel, appTabId, app, guest, toggle }) {
  const host = `[data-wework-browser-webview="smart-app:${INSTALLED_APP_ID}"]`
  const partition = () => control.command('getAttribute', `${host} webview`, { value: 'partition' })
  const originalGuest = await partition()
  assert.ok(originalGuest, 'The running Smart app must have a WebView partition')
  const backdrop = `[data-workspace-tab-content=${JSON.stringify(appTabId)}][data-workspace-backdrop="true"][inert]`
  const bounds = async selector => {
    const [box] = JSON.parse(await control.command('getElementMetrics', selector))
    assert.ok(box, `Missing Smart app guest ${selector}`)
    for (const edge of ['left', 'top', 'right', 'bottom']) {
      assert.ok(
        Math.abs(box[edge] - app[edge]) <= 1,
        `Pending must preserve the app's ${edge} edge`
      )
    }
    return box
  }
  await control.command(
    'click',
    `${panel} [data-testid="workspace-tab-select-pending-interactions"]`
  )
  await control.command('waitFor', `${panel} [data-testid="interactions-empty"]`)
  await control.command('waitFor', `${panel} [data-testid="interaction-return-to-workspace"]`, {
    visible: true,
  })
  assert.equal(await control.command('getAttribute', backdrop, { value: 'aria-hidden' }), 'true')
  const behind = await bounds(`${host}[inert][aria-hidden="true"]`)
  assert.equal(await control.command('getComputedStyleValue', host, { value: 'opacity' }), '1')
  assert.equal(behind.hitTestVisible, false, 'The background app must not receive input')
  await control.command('clickAt', 'body', {
    value: JSON.stringify({ x: app.left + app.width / 2, y: app.top + app.height / 2 }),
  })
  await control.command(
    'waitFor',
    `${panel}[data-workspace-tab-content=${JSON.stringify(appTabId)}]`
  )
  await control.command('waitFor', `${toggle}[aria-expanded="true"]`)
  assert.equal(await partition(), originalGuest, 'Returning must reuse the same guest')
  assert.equal((await bounds(guest)).hitTestVisible, true, 'The app must receive input again')
}

async function verifySmartAppSidebar(control) {
  const panel = '[data-workspace-tab-content][aria-hidden="false"]'
  const toggle = '[data-testid="workspace-rail-header"] [data-sidebar-toggle]'
  const guest = `[data-wework-browser-webview="smart-app:${INSTALLED_APP_ID}"]:not([aria-hidden="true"])`
  const [bounds] = JSON.parse(await control.command('getElementMetrics', panel))
  const fullWidth = width => Math.abs(width - bounds.width) <= 1
  const appTabId = await harnessAppTabId(control, INSTALLED_APP_ID)
  const tab = `[data-testid="workspace-tab-select-${appTabId}"]`
  const tabLeft = async () => JSON.parse(await control.command('getElementMetrics', tab))[0].left
  await control.command('waitFor', `${toggle}[aria-expanded="false"]`)
  await waitForElementWidth(
    control,
    guest,
    fullWidth,
    'Smart app with the sidebar initially closed'
  )
  const initialLeft = await tabLeft()
  await control.command('click', '[data-testid="workspace-rail-search"]')
  await control.command('waitFor', '[data-testid="workbench-search-input"]', { visible: true })
  await control.command('click', '[data-testid="workbench-search-close-button"]')
  await control.command('waitFor', `${tab}[aria-selected="true"]`, { visible: true })

  await control.command('click', toggle)
  await control.command('waitFor', `${panel} [data-testid="desktop-view-navigation"]`, {
    visible: true,
  })
  const [sidebar] = JSON.parse(
    await control.command('getElementMetrics', `${panel} [data-testid="desktop-sidebar"]`)
  )
  const app = await waitForElementWidth(
    control,
    guest,
    width => Math.abs(width + sidebar.width - bounds.width) <= 1,
    'Smart app resized beside the open sidebar'
  )
  assert.ok(Math.abs(app.left - sidebar.right) <= 1, 'The Smart app must start at the sidebar edge')
  await verifySplitFrame(control, guest)
  assert.equal(await tabLeft(), initialLeft, 'Expanding the sidebar must keep the tab in place')
  await verifyPendingOverSmartApp(control, { panel, appTabId, app, guest, toggle })

  await control.command('click', `${panel} [data-testid="new-chat-button"]`)
  await control.command(
    'waitFor',
    `${panel} [data-testid="desktop-workbench-surface"][aria-hidden="false"]`,
    {
      visible: true,
    }
  )
  assert.equal(await tabLeft(), initialLeft, 'Switching to the task must keep the app tab in place')
  await control.command('click', tab)
  await control.command('waitFor', `${toggle}[aria-expanded="true"]`)
  await waitForElementWidth(
    control,
    guest,
    width => Math.abs(width - app.width) <= 1,
    'Smart app with its sidebar still open after starting a task'
  )
  await control.command('toggleSidebar', 'body')
  await control.command('waitFor', `${toggle}[aria-expanded="false"]`)
  await waitForElementWidth(control, guest, fullWidth, 'Smart app after collapsing the sidebar')
  assert.equal(await tabLeft(), initialLeft, 'Collapsing the sidebar must keep the tab in place')
  await control.command('click', '[data-testid="workspace-rail-new-task"]')
  await control.command(
    'waitFor',
    '[data-testid="workspace-tab-select-main-workspace"][aria-selected="true"]'
  )
  await control.command('click', tab)
  await control.command('waitFor', `${tab}[aria-selected="true"]`, { visible: true })
  await control.command('waitFor', `${toggle}[aria-expanded="false"]`)
  await waitForElementWidth(control, guest, fullWidth, 'Smart app after returning from a new task')
  assert.equal(
    await tabLeft(),
    initialLeft,
    'Returning to the collapsed app must preserve the tab position'
  )
}

async function verifySmartAppLoadingHandoff(
  control,
  { gates, webviewId, ownedTabId, uiTimeoutMs }
) {
  const surface = '[data-testid="app-iframe-harness-' + INSTALLED_APP_ID + '"]'
  const guest = '[data-wework-browser-webview="smart-app:' + INSTALLED_APP_ID + '"]'
  const appTabId = await harnessAppTabId(control, INSTALLED_APP_ID)
  const appTab = '[data-testid="workspace-tab-select-' + appTabId + '"]'
  const feedback = surface + ' [role="status"]'
  const hiddenGuest = guest + '[aria-hidden="true"] webview'

  await control.command('waitFor', feedback, { visible: true, timeoutMs: uiTimeoutMs })
  await control.command('waitFor', hiddenGuest, { timeoutMs: uiTimeoutMs })
  assert.equal(await control.command('getStyle', guest, { value: 'opacity' }), '0')
  const partition = await control.command('getAttribute', hiddenGuest, { value: 'partition' })
  assert.ok(partition, 'The loading Smart app did not retain its hidden Electron guest')

  await selectOwnedAppsTab(control, ownedTabId, uiTimeoutMs)
  await control.command('click', appTab)
  await control.command('waitFor', appTab + '[aria-selected="true"]', { timeoutMs: uiTimeoutMs })
  await control.command('waitFor', feedback, { visible: true, timeoutMs: uiTimeoutMs })

  assert.equal(await control.command('getStyle', guest, { value: 'opacity' }), '0')

  await gates.release(webviewId)
  const revealedGuest = guest + ':not([aria-hidden="true"]) webview'
  await control.command('waitFor', revealedGuest, { visible: true, timeoutMs: uiTimeoutMs })
  assert.equal(await control.command('getStyle', guest, { value: 'opacity' }), '1')
  assert.equal(
    await control.command('getAttribute', revealedGuest, { value: 'partition' }),
    partition,
    'The Smart app replaced its guest instead of revealing it'
  )
  await control.command('waitFor', feedback, { visible: false, timeoutMs: uiTimeoutMs })
}

async function selectOwnedAppsTab(control, tabId, uiTimeoutMs) {
  const tabSelector = `[data-testid="workspace-tab-select-${tabId}"]`
  await control.command('click', tabSelector)
  await control.command('waitFor', `${tabSelector}[aria-selected="true"]`, {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', '[data-testid="smart-apps-owned-page"]', {
    visible: true,
    timeoutMs: uiTimeoutMs,
  })
}

async function refreshModelCatalogDuringLaunch(control, uiTimeoutMs) {
  const refreshedLabel = `${UNAVAILABLE_MODEL_LABEL} Refreshed`
  const configs = await readLocalModelConfigs(control)
  assert.ok(configs.some(config => config.id === UNAVAILABLE_MODEL_ID))
  await injectInvalidLegacyModelForRejectionTest(control, refreshedLabel)
  // Read the connected launcher's real catalog without navigating to Owned
  // Apps, whose independent provider can be disconnected by React Activity.
  const deadline = Date.now() + uiTimeoutMs
  while (Date.now() < deadline) {
    const snapshot = JSON.parse(
      await control.command('getHarnessAppLaunchDiagnostics', 'body', {
        value: INSTALLED_APP_ID,
      })
    )
    if (snapshot?.modelLabels.includes(refreshedLabel)) return
    await delay(100)
  }
  assert.fail('The connected launcher did not receive the real catalog refresh')
}

async function verifyCloseDuringTokenHandoff(
  control,
  {
    gates,
    ownedTabId,
    uiTimeoutMs,
    electronUserDataDirectory,
    instanceDirectory,
    resultDir,
    captureScreenshot,
  }
) {
  const ids = ['closing-handoff', 'closing-take', 'reopening-start']
  try {
    await armHostResponse(gates, ids[0], 'smartApps.storeAdditionalProxyTokens')
    await armHostResponse(gates, ids[1], 'smartApps.takeAdditionalProxyTokens')
    await selectOwnedAppsTab(control, ownedTabId, uiTimeoutMs)
    await control.command(
      'clickWhenEnabled',
      `[data-testid="harness-app-start-${INSTALLED_APP_ID}"]`,
      { timeoutMs: 60_000 }
    )
    // The retained Owned Apps page can still hold the previous running
    // registration. Starting again must invalidate it before the new tab mounts.
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          `[data-testid="app-iframe-harness-${INSTALLED_APP_ID}"]`
        )
      ),
      0,
      'Starting a stopped app must not mount its stale running URL'
    )
    await gates.wait(ids[0], undefined, 600_000)
    const oldRoutes = await waitForActiveHarnessModelRoutes(instanceDirectory)
    assert.ok(oldRoutes.length > 1, 'The held launch did not register default and extra routes')
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          `[data-testid="app-iframe-harness-${INSTALLED_APP_ID}"]`
        )
      ),
      0,
      'Token handoff must finish before publishing the running app tab'
    )
    const closingTabId = await control.command(
      'getAttribute',
      `[data-workspace-tab-content]:has([data-testid="harness-app-launch-${INSTALLED_APP_ID}"])`,
      { value: 'data-workspace-tab-content' }
    )
    assert.ok(closingTabId, 'The starting Smart app did not own a workspace tab')
    await closeHarnessAppTab(control, closingTabId, INSTALLED_APP_ID, uiTimeoutMs)

    await armHostResponse(gates, ids[2], 'smartApps.start', false)
    // Reentering Owned Apps fetches the real host state. The old runtime is
    // still running while its token handoff is held, so reopen through Open.
    await selectOwnedAppsTab(control, ownedTabId, uiTimeoutMs)
    await control.command(
      'clickWhenEnabled',
      `[data-testid="harness-app-open-${INSTALLED_APP_ID}"]`,
      {
        timeoutMs: 60_000,
      }
    )
    await control.command('waitFor', `[data-testid="harness-app-launch-${INSTALLED_APP_ID}"]`, {
      timeoutMs: 60_000,
    })
    // The reopened owner must survive in the background even when the old
    // launch clears installation-wide progress state before the queue advances.
    await selectOwnedAppsTab(control, ownedTabId, uiTimeoutMs)
    assert.equal(await gates.read(ids[2]), null, 'Reopening raced the old token handoff')
    await gates.release(ids[0])
    await gates.wait(ids[1])
    assert.equal(await gates.read(ids[2]), null, 'Reopening raced the old route release')
    await gates.release(ids[1])
    await gates.wait(ids[2], undefined, 600_000)
    await control.command('waitFor', `[data-testid="app-iframe-harness-${INSTALLED_APP_ID}"]`, {
      timeoutMs: 600_000,
    })
    await waitForReleasedRoutes(oldRoutes, 60_000)
    const reopened = await waitForRunningInstallation(
      electronUserDataDirectory,
      INSTALLED_APP_ID,
      30_000
    )
    const newRoutes = await waitForActiveHarnessModelRoutes(instanceDirectory)
    assert.ok(newRoutes.length > 1, 'Rapid reopen lost the additional provider')
    for (const route of newRoutes) {
      assert.equal(
        oldRoutes.some(old => old.baseUrl === route.baseUrl),
        false,
        'Rapid reopen reused a released model route'
      )
    }
    await exerciseModelRoutes(control, reopened, {
      resultDir,
      screenshotName: 'harness-apps-15-rapid-reopen-model-routes.png',
      captureScreenshot,
    })
    await closeHarnessAppTab(
      control,
      await harnessAppTabId(control, INSTALLED_APP_ID),
      INSTALLED_APP_ID,
      uiTimeoutMs
    )
    await waitForReleasedRoutes(newRoutes, 60_000)
  } finally {
    await gates.save(resultDir, 'harness-model-token-handoff.json', ids)
    await gates.reset()
  }
}

async function openOwnedApps(control, uiTimeoutMs) {
  await control.command('navigate', 'body', {
    value: '/sites?app_type=smart_app&view=owned',
  })
  await control.command('waitFor', '[data-testid="smart-apps-owned-page"]', {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('click', '[data-testid="smart-apps-section-owned"]')
}

async function openSmartAppsTab(control, uiTimeoutMs) {
  await control.command('navigate', 'body', { value: '/' })
  await openWorkbenchMenu(control, uiTimeoutMs)
  await control.command('click', '[data-testid="workspace-tab-add-smart-app"]')
  await control.command('waitFor', '[data-testid="smart-apps-marketplace-page"]', {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', '[data-testid="smart-apps-section-owned"]', {
    timeoutMs: uiTimeoutMs,
  })
}

async function selectHarnessAppModel(control, installationId, label, uiTimeoutMs) {
  const selector = `[data-testid="harness-app-model-${installationId}"]`
  await control.command('waitFor', selector, {
    enabled: true,
    stableMs: 300,
    timeoutMs: uiTimeoutMs,
  })
  await control.command('select', selector, { by: 'label', value: label })
  await control.command('waitFor', selector, {
    text: label,
    enabled: true,
    stableMs: 300,
    timeoutMs: uiTimeoutMs,
  })
}

async function harnessAppTabId(control, installationId) {
  const tabId = await control.command(
    'getAttribute',
    `[data-testid="app-iframe-harness-${installationId}"]`,
    { value: 'data-workspace-tab-id' }
  )
  assert.ok(tabId, 'Harness app did not expose its workspace tab ID')
  return tabId
}

async function closeHarnessAppTab(control, tabId, installationId, uiTimeoutMs) {
  const tabSelector = `[data-testid="workspace-tab-select-${tabId}"]`
  await control.command('click', tabSelector)
  await control.command('waitFor', `${tabSelector}[aria-selected="true"]`, {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('click', `[data-testid="workspace-tab-close-${tabId}"]`)
  await waitForSelectorGone(control, `[data-testid="app-iframe-harness-${installationId}"]`, 30_000)
  await waitForSelectorGone(control, `[data-testid="harness-app-launch-${installationId}"]`, 30_000)
}

async function waitForSelectorGone(control, selector, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (Number(await control.command('getElementCount', selector)) === 0) return
    await delay(100)
  }
  throw new Error(`Timed out waiting for "${selector}" to disappear`)
}

async function openAdditionalHarnessTab(control, installationId, originalId) {
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-add"]')
  await control.command(
    'clickWhenEnabled',
    `[data-testid="workspace-tab-add-menu"] [data-testid="workspace-tab-add-smart-app-${installationId}"]`
  )
  const selected = `[data-testid="workspace-tab-strip"] [data-testid^="workspace-tab-select-"][aria-selected="true"]:not([data-tab-id="${originalId}"])`
  await control.command('waitFor', selected, { visible: true })
  const id = await control.command('getAttribute', selected, { value: 'data-tab-id' })
  assert.ok(id, 'The launcher did not select a new Smart app tab')
  await control.command(
    'waitFor',
    `[data-testid="workspace-tab-select-${originalId}"][aria-selected="false"]`
  )
  return id
}

async function visibleHarnessPage(control, installation, id, timeoutMs) {
  const surface = `[data-testid="app-iframe-harness-${installation.id}"][data-workspace-tab-id="${id}"]`
  await control.command('waitFor', surface, { visible: true })
  const label = await control.command('getAttribute', surface, {
    value: 'data-embedded-browser-label',
  })
  assert.ok(label, 'The Smart app tab did not expose a WebView')
  const guest = `[data-wework-browser-webview="${label}"]`
  await control.command('waitFor', `${guest}:not([aria-hidden="true"]) webview`, { visible: true })
  const state = await waitForEmbeddedBrowserVisibility(
    control,
    label,
    true,
    timeoutMs,
    `Smart app guest ${label} did not become active`
  )
  assert.equal(new URL(state.url).origin, new URL(installation.webUrl).origin)
  return { label, guest }
}

async function verifyIndependentHarnessTabs(control, installation, timeoutMs) {
  const key = '__harnessTabMarker'
  const markTab = async id => {
    const { label, guest } = await visibleHarnessPage(control, installation, id, timeoutMs)
    const marker = { value: JSON.stringify({ label, key, value: id }) }
    await control.command('setEmbeddedBrowserWindowValue', 'body', marker)
    return { id, label, guest, marker }
  }
  const checkTab = async tab => {
    await control.command('waitFor', `${tab.guest}:not([aria-hidden="true"]) webview`, {
      visible: true,
    })
    assert.equal(
      await control.command('getEmbeddedBrowserWindowValue', 'body', tab.marker),
      tab.id,
      'The Smart app tab lost or shared its document state'
    )
  }
  const first = await markTab(await harnessAppTabId(control, installation.id))
  const firstLocation = new URL(JSON.parse(await control.command('snapshot', 'body')).location)
  assert.equal(firstLocation.searchParams.get('workspaceTab'), first.id)
  const storageKey = '__harnessSharedStorage'
  await control.command('setEmbeddedBrowserLocalStorageItem', 'body', {
    value: JSON.stringify({ label: first.label, key: storageKey, value: first.id }),
  })
  const second = await markTab(await openAdditionalHarnessTab(control, installation.id, first.id))
  assert.notEqual(first.guest, second.guest)
  const firstTab = `[data-testid="workspace-tab-select-${first.id}"]`
  const secondTab = `[data-testid="workspace-tab-select-${second.id}"]`
  const originalTitle = await control.command('getText', secondTab)
  const rename = '[data-testid="workspace-tab-rename"]'
  const title = '[data-testid="workspace-tab-title"]'
  const save = '[data-testid="workspace-tab-save-name"]'
  await control.command('contextMenu', firstTab)
  await control.command('clickWhenEnabled', rename)
  await control.command('fill', title, { value: '   ' })
  await control.command('waitFor', `${save}:disabled`)
  await control.command('fill', title, { value: '  Canvas A  ' })
  await control.command('clickWhenEnabled', save)
  await control.command('waitFor', `${firstTab}[aria-selected="false"]`, { text: 'Canvas A' })
  assert.equal(await control.command('getText', secondTab), originalTitle)
  await control.command('contextMenu', secondTab)
  await control.command('clickWhenEnabled', rename)
  await control.command('fill', title, { value: 'Discarded' })
  await control.command('click', '[data-testid="workspace-tab-title-cancel-button"]')
  assert.equal(await control.command('getText', secondTab), originalTitle)
  await control.command('navigate', 'body', { value: '/settings/general' })
  await control.command('clickWhenEnabled', '[data-testid="settings-back-button"]')
  await control.command('waitFor', `${secondTab}[aria-selected="true"]`, { text: originalTitle })
  await checkTab(second)
  assert.equal(
    await control.command('getEmbeddedBrowserLocalStorageItem', 'body', {
      value: JSON.stringify({ label: second.label, key: storageKey }),
    }),
    first.id,
    'The second tab did not share same-origin storage with the first'
  )
  // Replay the original navigation entry, including its stale title.
  await control.command('navigate', 'body', {
    value: `/app/harness-${encodeURIComponent(installation.id)}${firstLocation.search}`,
  })
  await control.command('waitFor', `${firstTab}[aria-selected="true"]`, { text: 'Canvas A' })
  await checkTab(first)
  await control.command('waitFor', `${second.guest}[aria-hidden="true"] webview`)
  for (const tab of [second, first, second]) {
    await control.command('click', `[data-testid="workspace-tab-select-${tab.id}"]`)
    await checkTab(tab)
    const other = tab === first ? second : first
    await control.command('waitFor', `${other.guest}[aria-hidden="true"] webview`)
  }
  assert.equal(await control.command('getText', firstTab), 'Canvas A')
  await control.command('click', `[data-testid="workspace-tab-close-${first.id}"]`)
  await waitForSelectorGone(control, first.guest, timeoutMs)
  await checkTab(second)
  return second.guest
}

async function startInstalledHarnessApp(
  control,
  installationId,
  { gates, uiTimeoutMs, electronUserDataDirectory }
) {
  await openOwnedApps(control, uiTimeoutMs)
  // Hold the existing restart at the real host response, then close its initiating tab.
  const gate = 'shared-start'
  const launch = `[data-testid="harness-app-launch-${installationId}"]`
  let startedUrl
  let second
  try {
    await armHostResponse(gates, gate, 'smartApps.start')
    await control.command(
      'clickWhenEnabled',
      `[data-testid="harness-app-start-${installationId}"]`,
      {
        timeoutMs: 60_000,
      }
    )
    await control.command('waitFor', launch, { timeoutMs: 60_000 })
    const start = await gates.wait(gate, undefined, 600_000)
    startedUrl = start.value.result.webUrl
    const first = await control.command(
      'getAttribute',
      `[data-workspace-tab-content]:has(${launch})`,
      {
        value: 'data-workspace-tab-content',
      }
    )
    assert.ok(first, 'The starting Smart app was missing its tab')
    second = await openAdditionalHarnessTab(control, installationId, first)
    const pending = `[data-workspace-tab-content="${second}"] ${launch}`
    await control.command('waitFor', pending, { visible: true })
    await control.command('click', `[data-testid="workspace-tab-close-${first}"]`)
    await waitForSelectorGone(control, `[data-workspace-tab-content="${first}"]`, uiTimeoutMs)
    await control.command('waitFor', pending, { visible: true })
  } finally {
    await gates.reset()
  }
  await control.command('waitFor', `[data-testid="app-iframe-harness-${installationId}"]`, {
    timeoutMs: 600_000,
  })
  const running = await waitForRunningInstallation(
    electronUserDataDirectory,
    installationId,
    30_000
  )
  assert.equal(running.webUrl, startedUrl, 'Closing the first tab restarted the shared runtime')
  await visibleHarnessPage(control, running, second, uiTimeoutMs)
  return running
}

async function exerciseModelRoutes(
  control,
  installation,
  { resultDir, screenshotName, captureScreenshot }
) {
  const models = await dshRequest(control, installation.webUrl, 'session/modelCatalog', {})
  const defaultProvider = models.groups.find(group => group.id === 'wework-local')
  assert.ok(defaultProvider, 'DSH did not expose the original default model provider')
  assert.deepEqual(
    defaultProvider.models.map(model => model.id),
    ['wework-selected'],
    'The default provider no longer exposes the selected Wework model'
  )
  const extraProvider = models.groups.find(group => group.name === EXTRA_MODEL.labels[1])
  assert.ok(extraProvider, 'DSH did not load the extra Wework model provider')
  const extraModelId = extraProvider.models[0]?.id
  assert.ok(extraModelId, 'The extra Wework provider exposed no model')

  const workspace = join(resultDir, 'harness-app-models-workspace')
  await mkdir(workspace, { recursive: true })
  assert.deepEqual(
    { provider: models.default.provider, model: models.default.model },
    { provider: 'wework-local', model: 'wework-selected' },
    'The DSH catalog lost the original default model route'
  )
  const { sessionId } = await dshRequest(control, installation.webUrl, 'session/create', {
    request: { cwd: workspace },
  })

  const defaultPrompt = `HARNESS_DEFAULT_MODEL_PROMPT_${randomUUID()}`
  await dshRequest(control, installation.webUrl, 'session/prompt', {
    request: {
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: defaultPrompt }],
    },
  })
  await waitForHarnessModelRequest(control, defaultPrompt, DEFAULT_MODEL.modelId, 30_000)
  await waitForSessionIdle(control, installation.webUrl, sessionId, 30_000)
  await assertSessionModel(control, installation.webUrl, sessionId, {
    provider: 'wework-local',
    model: 'wework-selected',
  })

  await dshRequest(control, installation.webUrl, 'session/selectModel', {
    request: { sessionId, provider: extraProvider.id, model: extraModelId },
  })
  const extraPrompt = `HARNESS_EXTRA_MODEL_PROMPT_${randomUUID()}`
  await dshRequest(control, installation.webUrl, 'session/prompt', {
    request: {
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: extraPrompt }],
    },
  })
  const extraRequest = await waitForHarnessModelRequest(
    control,
    extraPrompt,
    EXTRA_MODEL.modelId,
    30_000
  )
  assert.notEqual(
    extraRequest.body.model,
    DEFAULT_MODEL.modelId,
    'Selecting the extra provider did not reach a different upstream model'
  )
  assert.equal(
    control.modelRequests.some(request => request.body?.model === UNAVAILABLE_MODEL_UPSTREAM),
    false,
    'A model with an incomplete proxy configuration still reached the model service'
  )
  await waitForSessionIdle(control, installation.webUrl, sessionId, 30_000)
  await assertSessionModel(control, installation.webUrl, sessionId, {
    provider: extraProvider.id,
    model: extraModelId,
  })
  await captureScreenshot(control, screenshotName, 'body')
  return sessionId
}

async function readLocalModelConfigs(control) {
  const raw = await control.command('getNativeModelFixtureConfigs', 'body')
  const parsed = JSON.parse(raw)
  assert.ok(Array.isArray(parsed), 'Local model settings are not an array')
  return parsed
}

/** Keep one malformed historical record to verify rejection, never to configure normal models. */
async function injectInvalidLegacyModelForRejectionTest(
  control,
  displayName = UNAVAILABLE_MODEL_LABEL
) {
  const existing = JSON.parse(
    (await control.command('getLocalStorageItem', 'body', {
      value: LOCAL_MODEL_SETTINGS_STORAGE_KEY,
    })) || '[]'
  )
  await control.command('setLocalStorageItem', 'body', {
    value: JSON.stringify({
      key: LOCAL_MODEL_SETTINGS_STORAGE_KEY,
      value: JSON.stringify([
        ...existing.filter(model => model.id !== UNAVAILABLE_MODEL_ID),
        {
          id: UNAVAILABLE_MODEL_ID,
          displayName,
          modelId: UNAVAILABLE_MODEL_UPSTREAM,
          // Native configuration correctly rejects this URL. A historical malformed
          // record must also never become an executable Smart app route.
          baseUrl: '',
          apiFormat: 'openai-chat-completions',
          requestPath: '/chat/completions',
          toolProfile: 'function',
          enabled: true,
          catalogReady: true,
          updatedAt: new Date().toISOString(),
        },
      ]),
    }),
  })
  await control.command('dispatchLocalModelSettingsChangedThenMacrotask', 'body')
}

async function waitForRunningInstallation(userDataDirectory, installationId, timeoutMs) {
  const startedAt = Date.now()
  const registryPath = join(userDataDirectory, 'harness-apps', 'installations.json')
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const installations = JSON.parse(await readFile(registryPath, 'utf8'))
      const installation = installations.find(item => item.id === installationId)
      if (installation?.state === 'running' && installation.webUrl) return installation
    } catch {
      // The registry is rewritten while the app starts.
    }
    await delay(100)
  }
  throw new Error(`Smart app ${installationId} did not report a running DSH instance`)
}

async function waitForActiveHarnessModelRoutes(instanceDirectory) {
  // DSH imports startup settings into this profile before exposing its providers.
  return waitForDshValue(
    () => readActiveHarnessModelRoutes(instanceDirectory),
    routes => routes.length > 1,
    30_000
  )
}

async function dshRequest(control, baseUrl, method, payload) {
  const response = await fetchLocalRuntime(
    control,
    new URL(`api/${method}`, normalizeBaseUrl(baseUrl)),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method,
        payload: { args: payload },
      }),
      timeoutMs: 60_000,
    }
  )
  assert.equal(response.ok, true, `DSH ${method} returned HTTP ${response.status}`)
  const message = await response.json()
  assert.equal(message.type, 'server-response', `DSH ${method} returned an unexpected message`)
  assert.equal(
    message.result.ok,
    true,
    `DSH ${method} failed: ${JSON.stringify(message.result.error)}`
  )
  return message.result.value
}

function normalizeBaseUrl(baseUrl) {
  return baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
}

async function waitForDshValue(read, accept, timeoutMs) {
  const startedAt = Date.now()
  let lastError = null
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const value = await read()
      if (accept(value)) return value
    } catch (error) {
      lastError = error
    }
    await delay(200)
  }
  if (lastError) throw lastError
  throw new Error('DSH did not expose the expected model providers')
}

async function waitForSessionIdle(control, baseUrl, sessionId, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const { items } = await dshRequest(control, baseUrl, 'session/list', { _request: {} })
    const session = items.find(item => item.sessionId === sessionId)
    if (session && !session.running) return
    await delay(100)
  }
  throw new Error(`DSH session ${sessionId} did not finish its turn`)
}

async function assertSessionModel(control, baseUrl, sessionId, expected) {
  const projections = await dshRequest(control, baseUrl, 'session/projections', {
    request: { sessionId },
  })
  const selection = projections?.values.modelSelection?.lastUsed
  assert.ok(selection, 'The DSH session did not persist its model selection')
  assert.deepEqual(
    { provider: selection.provider, model: selection.model },
    expected,
    'The DSH session did not persist the model route consumed by its request'
  )
}

async function waitForHarnessModelRequest(control, prompt, expectedModelId, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const request = control.modelRequests.find(
      entry =>
        entry.scenario === 'harness_app_models' && JSON.stringify(entry.body ?? {}).includes(prompt)
    )
    if (request) {
      assert.equal(
        request.body.model,
        expectedModelId,
        `The harness app reached ${request.body.model} instead of ${expectedModelId}`
      )
      return request
    }
    await delay(100)
  }
  throw new Error(`The harness app never sent its model request to ${expectedModelId}`)
}

async function waitForFailedLaunchRoutes(userDataDirectory, installationId, timeoutMs) {
  const startedAt = Date.now()
  const instanceDirectory = join(userDataDirectory, 'harness-apps', 'instances', installationId)
  let routes = []
  while (Date.now() - startedAt < timeoutMs) {
    try {
      routes = await readPendingHarnessModelRoutes(instanceDirectory)
      if (routes.length > 1) break
    } catch {
      // The launch has not written its runtime settings yet.
    }
    await delay(100)
  }
  assert.ok(routes.length > 1, 'The failed launch never wrote its model routes')
  return routes
}

async function waitForReleasedRoutes(routes, timeoutMs) {
  const startedAt = Date.now()
  let remaining = routes
  while (Date.now() - startedAt < timeoutMs) {
    remaining = []
    for (const route of routes) {
      if (!(await isHarnessRouteReleased(route.baseUrl))) remaining.push(route)
    }
    if (!remaining.length) return
    await delay(200)
  }
  throw new Error(
    `Harness model routes were not released: ${remaining
      .map(route => route.displayName || route.id)
      .join(', ')}`
  )
}

async function isHarnessRouteReleased(baseUrl) {
  const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'wework-local-router' },
    body: JSON.stringify({
      model: 'wework-selected',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'route release probe' }],
    }),
    signal: AbortSignal.timeout(10_000),
  })
  return response.status === 404
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}
