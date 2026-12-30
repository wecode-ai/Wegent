import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { WORKBENCH_READY_TIMEOUT_MS, withTimeout } from './shared.mjs'
import { waitForEmbeddedBrowserVisibility } from './embedded-browser-visibility.mjs'
import { fetchLocalRuntimeJson } from './runtime-request.mjs'
import { dshRequest, waitForDshValue, delay, openWorkbenchMenu } from './harness-app-fixture.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'

export async function harnessAppTabId(control, installationId) {
  const tabId = await control.command(
    'getAttribute',
    `[data-testid="app-iframe-harness-${installationId}"]`,
    { value: 'data-workspace-tab-id' }
  )
  assert.ok(tabId, 'Harness app did not expose its workspace tab ID')
  return tabId
}

export async function closeHarnessAppTab(control, tabId, installationId, uiTimeoutMs) {
  const tabSelector = `[data-testid="workspace-tab-select-${tabId}"]`
  await control.command('click', tabSelector)
  await control.command('waitFor', `${tabSelector}[aria-selected="true"]`, {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('click', `[data-testid="workspace-tab-close-${tabId}"]`)
  await waitForSelectorGone(control, `[data-testid="app-iframe-harness-${installationId}"]`, 30_000)
  await waitForSelectorGone(control, `[data-testid="harness-app-launch-${installationId}"]`, 30_000)
}

export async function waitForSelectorGone(control, selector, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (Number(await control.command('getElementCount', selector)) === 0) return
    await delay(100)
  }
  throw new Error(`Timed out waiting for "${selector}" to disappear`)
}

export async function openAdditionalHarnessTab(control, installationId, originalId) {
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

export async function visibleHarnessPage(control, installation, id, timeoutMs) {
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

async function renameCanvas(control, tab, title) {
  await control.command('contextMenu', tab)
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-rename"]')
  await control.command('fill', '[data-testid="workspace-tab-title"]', { value: title })
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-save-name"]')
  await control.command('waitFor', tab, { text: title })
}

async function detachCanvas(control, tab, title, timeoutMs) {
  await control.command('contextMenu', tab)
  const count = control.readyCount
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-open-new-window"]')
  const ready = await withTimeout(
    control.awaitReadyAfter(count),
    WORKBENCH_READY_TIMEOUT_MS,
    'The detached Smart app window did not connect'
  )
  assert.match(ready.windowLabel, /^workspace-/)
  const detached = {
    label: ready.windowLabel,
    command: (...args) => control.commandForWindow(ready.windowLabel, ...args),
  }
  control.activateWindow('main')
  await waitForSelectorGone(control, tab, timeoutMs)
  await detached.command('waitFor', tab, { text: title, timeoutMs })
  return detached
}

async function returnCanvas(control, detached, tab, title, timeoutMs) {
  await detached.command('contextMenu', tab)
  await detached.command('clickWhenEnabled', '[data-testid="workspace-tab-return-to-main"]')
  control.activateWindow('main')
  await control.command('waitFor', tab, { text: title, timeoutMs })
}

async function waitForDetachedWindowClosed(control, timeoutMs) {
  await waitForDshValue(
    async () => JSON.parse(await control.command('getWindowFocusSnapshot', 'body')),
    snapshot => snapshot.workspaceWindows.length === 0,
    timeoutMs,
    'Returning the canvas did not close its detached window'
  )
}

export async function verifyDetachedHarnessTab(control, installation, timeoutMs) {
  const first = await harnessAppTabId(control, installation.id)
  const mainPage = await visibleHarnessPage(control, installation, first, timeoutMs)
  const id = await openAdditionalHarnessTab(control, installation.id, first)
  const tab = `[data-testid="workspace-tab-select-${id}"]`
  await renameCanvas(control, tab, 'Separate canvas')
  const detached = await detachCanvas(control, tab, 'Separate canvas', timeoutMs)
  const page = await visibleHarnessPage(detached, installation, id, timeoutMs)
  assert.notEqual(page.label, mainPage.label, 'The windows shared one browser guest')
  const marker = {
    value: JSON.stringify({ label: page.label, key: '__detachedCanvas', value: id }),
  }
  await detached.command('setEmbeddedBrowserWindowValue', 'body', marker)
  await closeHarnessAppTab(control, first, installation.id, timeoutMs)
  await waitForDshValue(
    async () => JSON.parse(await control.command('getWebLocksSnapshot', 'body')),
    locks =>
      ![...locks.held, ...locks.pending].some(
        lock => lock.name === `wework.smart-app.runtime:${installation.id}`
      ),
    timeoutMs,
    'The main window did not finish releasing its Smart app tab'
  )
  assert.equal(await detached.command('getEmbeddedBrowserWindowValue', 'body', marker), id)
  const capture = await fetchLocalRuntimeJson(
    control,
    new URL('/wework/electron-host/v1/invoke', installation.webUrl),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        capability: 'dshCapture.ownerRect',
        params: { x: 0, y: 0, width: 32, height: 32 },
      }),
      timeoutMs,
    }
  )
  assert.equal(capture.ok, true, 'The detached canvas lost its owner capture')
  assert.match(capture.result.dataUrl, /^data:image\/png;base64,/)
  const catalog = await dshRequest(control, installation.webUrl, 'session/modelCatalog', {})
  assert.ok(
    catalog.groups.some(group => group.id === 'wework-local'),
    'The detached app lost its model'
  )
  await returnCanvas(control, detached, tab, 'Separate canvas', timeoutMs)
  await visibleHarnessPage(control, installation, id, timeoutMs)
  await waitForDetachedWindowClosed(control, timeoutMs)
}

export async function movePinnedCanvas(control, installationId, timeoutMs) {
  const first = await harnessAppTabId(control, installationId)
  const id = await openAdditionalHarnessTab(control, installationId, first)
  const tab = `[data-testid="workspace-tab-select-${id}"]`
  const readPin = async () => {
    const prefs = JSON.parse(await control.command('getAppPreferences', 'body'))
    return prefs.fixedWorkspaceTabs.find(pin => pin.id === id)
  }
  await control.command('contextMenu', tab)
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-pin"]')
  await waitForSelectorGone(control, `[data-testid="workspace-tab-close-${id}"]`, timeoutMs)
  const original = await readPin()
  assert.equal(original?.kind, 'smart_app')
  assert.equal(original.installationId, installationId)
  assert.ok(original.title, 'The new pin must have a saved name')
  await renameCanvas(control, tab, 'Session canvas')
  const detached = await detachCanvas(control, tab, 'Session canvas', timeoutMs)
  assert.deepEqual(await readPin(), { ...original, windowLabel: detached.label })
  await renameCanvas(detached, tab, 'Returned canvas')
  await returnCanvas(control, detached, tab, 'Returned canvas', timeoutMs)
  await waitForDetachedWindowClosed(control, timeoutMs)
  assert.deepEqual(await readPin(), original)
  return { first, id, tab, title: original.title }
}

async function visiblePreview(control, installation, timeoutMs) {
  const panel =
    '[data-testid="smart-app-development-preview"] [data-testid="workspace-browser-panel"]'
  await control.command('waitFor', panel, { visible: true, timeoutMs })
  const label = await control.command('getAttribute', panel, {
    value: 'data-embedded-browser-label',
  })
  assert.ok(label, 'The development preview did not mount its browser')
  const page = await waitForEmbeddedBrowserVisibility(
    control,
    label,
    true,
    timeoutMs,
    'The development preview did not finish loading'
  )
  assert.equal(new URL(page.url).origin, new URL(installation.webUrl).origin)
  return label
}

const active = '[data-workspace-tab-content][aria-hidden="false"]'
const reload = '[data-testid="smart-app-development-preview-reload"]'
const sharedMessage = '其他标签页也在使用此工作台'

async function addPreviewPlugin(control, click, pluginPath) {
  await click('[data-testid="smart-app-development-preview-add-plugins"]')
  await control.command('fill', '[data-testid="smart-app-plugin-spec-input"]', {
    value: pluginPath,
  })
  await click('[data-testid="smart-app-plugin-confirm"]')
}

async function restartPreview(
  control,
  installationId,
  click,
  { timeoutMs, pluginPath, electronUserDataDirectory }
) {
  const gates = runtimeTransportGates(control)
  const where = [{ path: 'params.installationId', equals: installationId }]
  const watch = (id, name) => gates.arm({ id, kind: 'response', name, where, hold: false })
  try {
    await watch('preview-open', 'smartApps.start')
    await click(`[data-testid="smart-app-develop-${installationId}"]`)
    const opened = await gates.wait('preview-open', undefined, 60_000)
    await visiblePreview(control, opened.value.result, timeoutMs)
    // A stopped pin must allow an actual runtime restart, not just a browser refresh.
    await watch('preview-stop', 'smartApps.stop')
    await watch('preview-restart', 'smartApps.start')
    await click(reload)
    const stopped = await gates.wait('preview-stop', undefined, 30_000)
    assert.equal(stopped.value.params.mode, 'restart')
    const restarted = await gates.wait('preview-restart', undefined, 60_000)
    await visiblePreview(control, restarted.value.result, timeoutMs)

    // Verify the running DSH profile picked up the local bundle after the edit.
    await watch('preview-with-plugin', 'smartApps.start')
    await addPreviewPlugin(control, click, pluginPath)
    const updated = await gates.wait('preview-with-plugin', undefined, 60_000)
    await waitForSelectorGone(control, '[data-testid="smart-app-plugin-dialog"]', timeoutMs)
    const running = updated.value.result
    const label = await visiblePreview(control, running, timeoutMs)
    const profile = join(
      electronUserDataDirectory,
      'harness-apps',
      'instances',
      installationId,
      'profiles',
      running.manifest.entry.profile
    )
    const manifest = async dir => JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    const plugin = await manifest(pluginPath)
    assert.ok((await manifest(profile)).dsh.profile.bundles.includes(plugin.name))
    return { running, label }
  } finally {
    await gates.reset()
  }
}

export async function verifyStoppedCanvasPreview(control, installationId, pinned, options) {
  const { timeoutMs, pluginPath } = options
  await waitForSelectorGone(control, `[data-workspace-tab-content="${pinned.first}"]`, timeoutMs)
  await control.command('waitFor', `${pinned.tab}[aria-selected="false"]`, { timeoutMs })
  const resume = `[data-workspace-tab-content="${pinned.id}"] [data-testid="harness-app-resume-${installationId}"]`
  await control.command('waitFor', resume, { timeoutMs })
  const click = selector =>
    control.command('clickWhenEnabled', selector, { visible: true, timeoutMs })
  const actions = `${active} [data-testid="smart-app-actions-${installationId}"]`
  await click(actions)
  const { running, label } = await restartPreview(control, installationId, click, options)
  const marker = { value: JSON.stringify({ label, key: '__sharedPreview', value: pinned.id }) }
  await control.command('setEmbeddedBrowserWindowValue', 'body', marker)
  const owner = await control.command('getAttribute', active, {
    value: 'data-workspace-tab-content',
  })
  assert.ok(owner, 'The preview must belong to an active workspace tab')

  // Selecting the retained tab joins the running preview and protects it again.
  await click(pinned.tab)
  await visibleHarnessPage(control, running, pinned.id, timeoutMs)
  await click(`[data-testid="workspace-tab-strip"] [data-tab-id="${owner}"]`)
  await click(reload)
  await control.command('waitFor', '[data-testid="smart-app-development-preview"] header', {
    text: sharedMessage,
    visible: true,
    timeoutMs,
  })
  await addPreviewPlugin(control, click, pluginPath)
  await control.command('waitFor', '[data-testid="smart-app-plugin-error"]', {
    text: sharedMessage,
    visible: true,
    timeoutMs,
  })
  await click('[data-testid="smart-app-plugin-cancel"]')
  assert.equal(await visiblePreview(control, running, timeoutMs), label)
  assert.equal(await control.command('getEmbeddedBrowserWindowValue', 'body', marker), pinned.id)
  await stopSharedPreview(control, installationId, click, actions, timeoutMs)
  await control.command('waitFor', resume, { timeoutMs })
  await waitForSelectorGone(control, `webview[data-wework-browser-label="${label}"]`, timeoutMs)
}

async function stopSharedPreview(control, installationId, click, actions, timeoutMs) {
  await openWorkbenchMenu(control, timeoutMs)
  await click('[data-testid="workspace-tab-add-smart-app"]')
  await click(`${active} [data-testid="smart-apps-section-owned"]`)
  await control.command('waitFor', `${active} [data-testid="harness-app-open-${installationId}"]`, {
    timeoutMs,
  })
  await click(actions)
  await click(`[data-testid="smart-app-stop-menu-${installationId}"]`)
  await control.command(
    'waitFor',
    `${active} [data-testid="harness-app-start-${installationId}"]`,
    { timeoutMs: 30_000 }
  )
}

export async function verifyRestoredCanvas(control, installationId, pinned, timeoutMs) {
  await control.command('waitFor', pinned.tab, { text: pinned.title, visible: true, timeoutMs })
  await control.command('contextMenu', pinned.tab)
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-unpin"]')
  await control.command('clickWhenEnabled', `[data-testid="workspace-tab-close-${pinned.id}"]`)
  await waitForSelectorGone(control, pinned.tab, timeoutMs)
  await waitForSelectorGone(
    control,
    `[data-testid="app-iframe-harness-${installationId}"]`,
    timeoutMs
  )
}

export async function verifyIndependentHarnessTabs(control, installation, timeoutMs) {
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
