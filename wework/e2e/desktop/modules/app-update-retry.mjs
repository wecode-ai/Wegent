import assert from 'node:assert/strict'
import { createDevtoolsClient } from '../../../scripts/ai-verify-devtools.mjs'
import { DEFAULT_STEP_TIMEOUT_MS, resultDir as defaultResultDir } from './shared.mjs'
import { waitForUpdatePreparation } from './update-preparation-progress.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'

async function openSidebarAccountMenu(control) {
  const sidebar = '[data-testid="desktop-sidebar"]'
  await control.command('waitFor', `${sidebar}[aria-hidden]`)
  if ((await control.command('getAttribute', sidebar, { value: 'aria-hidden' })) === 'true') {
    await control.command('clickWhenEnabled', '[data-testid="expand-sidebar-button"]', {
      visible: true,
    })
  }
  await control.command('clickWhenEnabled', '[data-testid="settings-button"]', { visible: true })
}

async function withMainRendererDevtools(directory, timeoutMs, run) {
  let client
  let target
  try {
    client = await createDevtoolsClient(directory, timeoutMs)
    target = (await client({ action: 'targets' })).find(
      entry =>
        entry.type === 'window' &&
        !entry.url.startsWith('devtools:') &&
        !entry.url.includes('startup-splash')
    )?.id
    assert.ok(target, 'The main renderer is unavailable for native mouse verification')
    const command = (method, params) => client({ action: 'command', target, method, params })
    return await run(command)
  } finally {
    if (target) await client({ action: 'detach', target }).catch(() => {})
  }
}

// A deliberately unavailable offer exercises failure recovery without creating
// or modifying a release archive, or producing upgrade-edge evidence for it.
export function unavailableUpdatePolicy(packaged, target, origin) {
  const from = {
    version: packaged.appVersion,
    minSourceVersion: '0.0.0',
    sourceSha: packaged.sourceSha,
    sha256: '1'.repeat(64),
    bytes: 1,
    url: `${origin}/unavailable-release.tar.gz`,
    dataSchema: packaged.dataSchema,
    readableDataSchemas: packaged.readableDataSchemas,
    revoked: false,
  }
  const to = {
    ...from,
    version: `${Number(from.version.split('.')[0]) + 1}.0.0`,
    minSourceVersion: from.version,
    sha256: '2'.repeat(64),
  }
  return {
    schemaVersion: 1,
    channel: 'beta',
    ...target,
    releases: [from, to],
    edges: [
      {
        from: from.version,
        to: to.version,
        fromSha256: from.sha256,
        toSha256: to.sha256,
        fromSourceSha: from.sourceSha,
        toSourceSha: to.sourceSha,
        runId: String(process.env.GITHUB_RUN_ID || 1),
        evidenceSha256: 'a'.repeat(64),
        upgrade: 'passed',
        rollback: 'passed',
        revoked: false,
      },
    ],
  }
}

export function corruptUpdatePolicy(packaged, target, origin, { bytes, sha256 }) {
  const policy = unavailableUpdatePolicy(packaged, target, origin)
  const [from, to] = policy.releases
  return {
    ...policy,
    releases: [
      from,
      {
        ...to,
        bytes,
        sha256,
        url: `${origin}/corrupt-release.tar.gz`,
      },
    ],
    edges: [
      {
        ...policy.edges[0],
        toSha256: sha256,
      },
    ],
  }
}

export async function verifyAppUpdateRetry(
  control,
  { policy, requests, advertise, resultDir = defaultResultDir }
) {
  await control.command('navigate', 'body', { value: '/settings/about' })
  const autoUpdate = '[data-testid="about-auto-update-switch"]'
  await control.command('waitFor', autoUpdate)
  if ((await control.command('getAttribute', autoUpdate, { value: 'aria-checked' })) === 'true')
    await control.command('click', autoUpdate)
  await control.command('waitFor', `${autoUpdate}[aria-checked="false"]`)
  const beta = '[data-testid="about-beta-update-switch"]'
  assert.equal(await control.command('getAttribute', beta, { value: 'aria-checked' }), 'false')
  advertise(true)
  await control.command('click', beta)
  await control.command('waitFor', `${beta}[aria-checked="true"]`)
  const button = '[data-testid="about-check-update-button"]'
  await control.command('waitFor', '[data-testid="about-update-status"]', {
    text: policy.releases[1].version,
  })
  await control.command('clickWhenEnabled', button)
  await assert.rejects(
    waitForUpdatePreparation(async () =>
      JSON.parse(await control.command('getAppUpdateProgress', 'body'))
    ),
    /Release download failed: HTTP 503/
  )
  await control.command('navigate', 'body', { value: '/' })
  await openSidebarAccountMenu(control)
  await control.command('clickWhenEnabled', '[data-testid="app-update-error-details-button"]')
  const dialog = '[data-testid="app-update-error-dialog"]'
  const copyButton = '[data-testid="app-update-error-copy"]'
  await control.command('waitFor', dialog, { text: 'APP_UPDATE_DOWNLOAD_FAILED' })
  await control.command('pointerDown', copyButton)
  await control.command('waitFor', dialog)
  await control.command('clickWhenEnabled', copyButton)
  await control.command('waitFor', copyButton, { text: '已复制' })
  const diagnostics = await control.command('getClipboardText', 'body')
  assert.match(diagnostics, /APP_UPDATE_DOWNLOAD_FAILED/)
  assert.match(diagnostics, /HTTP 503/)
  await control.command('waitFor', dialog)
  const manifestPath = `/components-beta-${policy.platform}-${policy.arch}.json`
  const retryButton = '[data-testid="app-update-error-retry"]'
  const dialogRetryStart = requests.length
  await control.command('pointerDown', retryButton)
  await control.command('waitFor', dialog)
  await control.command('clickWhenEnabled', retryButton)
  await control.command('waitFor', dialog, { visible: false })
  // Observe this retry's transfer before reading progress, which previously held a failure.
  await waitForValue(
    async () => requests.slice(dialogRetryStart),
    current => current.includes('/unavailable-release.tar.gz'),
    'The error dialog retry did not start another release download',
    DEFAULT_STEP_TIMEOUT_MS
  )
  await assert.rejects(
    waitForUpdatePreparation(async () =>
      JSON.parse(await control.command('getAppUpdateProgress', 'body'))
    ),
    /Release download failed: HTTP 503/
  )
  const dialogRetryRequests = requests.slice(dialogRetryStart)
  assert.deepEqual(
    dialogRetryRequests,
    [manifestPath, '/unavailable-release.tar.gz'],
    'The error dialog retry must refresh the catalog and perform the advertised download'
  )
  const headerDrag = '[data-testid="workbench-main-header"] .electron-titlebar-drag-region'
  const titlebarDrag = '[data-testid="chrome-titlebar"] [data-testid="macos-titlebar-drag-region"]'
  await control.command('waitFor', headerDrag)
  assert.equal(
    await control.command('getComputedStyleValue', headerDrag, {
      value: '-webkit-app-region',
    }),
    'drag',
    'Workbench header drag region must start draggable on the home view'
  )
  advertise('corrupt')
  const previousSize = await control.command('setMainWindowSize', 'body', {
    value: JSON.stringify({ width: 1024, height: 560 }),
  })
  const closeButton = '[data-testid="app-update-error-dialog-close"]'
  const detailsList = `${dialog} dl`
  const corruptRequestStart = requests.length
  let detailsScrolledTop = 0
  try {
    await control.command('clickWhenEnabled', '[data-testid="sidebar-app-update-button"]', {
      visible: true,
    })
    await control.command('waitFor', dialog, { text: 'APP_UPDATE_EXTRACT_FAILED' })
    await waitForValue(
      async () => requests.slice(corruptRequestStart),
      current => current.includes('/corrupt-release.tar.gz'),
      'Home-view upgrade did not request the advertised release archive',
      DEFAULT_STEP_TIMEOUT_MS
    )
    const [dialogBounds] = JSON.parse(await control.command('getElementMetrics', dialog))
    const [detailsBounds] = JSON.parse(await control.command('getElementMetrics', detailsList))
    const [dragBounds] = JSON.parse(await control.command('getElementMetrics', headerDrag))
    assert.ok(dialogBounds, 'The update error dialog must be measurable')
    assert.ok(detailsBounds, 'The update error details list must be measurable')
    assert.ok(dragBounds, 'The workbench header drag region must be measurable')
    assert.ok(
      dialogBounds.top >= 0 && dialogBounds.bottom <= dialogBounds.viewportHeight,
      `Long update error dialog must remain within the viewport: ${JSON.stringify(dialogBounds)}`
    )
    assert.ok(
      detailsBounds.scrollHeight > detailsBounds.clientHeight,
      `Long update error details must scroll inside the dialog: ${JSON.stringify(detailsBounds)}`
    )
    assert.equal(
      await control.command('getComputedStyleValue', headerDrag, {
        value: '-webkit-app-region',
      }),
      'no-drag',
      'Workbench header drag region must be disabled while the error dialog is open'
    )
    assert.equal(
      await control.command('getComputedStyleValue', titlebarDrag, {
        value: '-webkit-app-region',
      }),
      'no-drag',
      'Chrome titlebar drag region must be disabled while the error dialog is open'
    )
    await withMainRendererDevtools(resultDir, DEFAULT_STEP_TIMEOUT_MS, async command => {
      await command('Page.bringToFront')
      const activeDragRegions = await command('Runtime.evaluate', {
        expression: `Array.from(document.querySelectorAll('.electron-titlebar-drag-region'))
          .filter(element => element.checkVisibility())
          .map(element => ({
            appRegion: getComputedStyle(element).getPropertyValue('-webkit-app-region').trim(),
            rect: element.getBoundingClientRect().toJSON(),
          }))
          .filter(region => region.appRegion === 'drag')`,
        returnByValue: true,
      })
      assert.deepEqual(
        activeDragRegions.result.value,
        [],
        `No visible titlebar drag region may stay draggable while the error dialog is open: ${JSON.stringify(activeDragRegions.result.value)}`
      )
      const detailsX = Math.round(detailsBounds.left + detailsBounds.width / 2)
      const detailsY = Math.round(detailsBounds.top + detailsBounds.height / 2)
      await command('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: detailsX,
        y: detailsY,
      })
      await command('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: detailsX,
        y: detailsY,
        deltaX: 0,
        deltaY: 200,
      })
      detailsScrolledTop = await waitForValue(
        async () => {
          const [scrolled] = JSON.parse(await control.command('getElementMetrics', detailsList))
          return scrolled?.scrollTop ?? 0
        },
        scrollTop => scrollTop > detailsBounds.scrollTop,
        `Native mouseWheel over ${detailsList} did not advance scrollTop`,
        DEFAULT_STEP_TIMEOUT_MS
      )
      assert.ok(
        detailsScrolledTop > 0,
        `Expected scrolled details scrollTop > 0, got ${detailsScrolledTop}`
      )
      const [closeBounds] = JSON.parse(await control.command('getElementMetrics', closeButton))
      assert.ok(closeBounds, 'The update error close button must be measurable after scrolling')
      const centerX = Math.round(closeBounds.left + closeBounds.width / 2)
      const centerY = Math.round(closeBounds.top + closeBounds.height / 2)
      assert.ok(
        centerX >= 0 &&
          centerX < closeBounds.viewportWidth &&
          centerY >= 0 &&
          centerY < closeBounds.viewportHeight,
        `Close button center (${centerX}, ${centerY}) must stay inside the viewport`
      )
      // The single-row titlebar can end above the button center. Exercise the
      // part of the button where window dragging would intercept a native click.
      const left = Math.max(closeBounds.left, dragBounds.left, 0)
      const right = Math.min(closeBounds.right, dragBounds.right, closeBounds.viewportWidth)
      const top = Math.max(closeBounds.top, dragBounds.top, 0)
      const bottom = Math.min(closeBounds.bottom, dragBounds.bottom, closeBounds.viewportHeight)
      const x = Math.round((left + right) / 2)
      const y = Math.round((top + bottom) / 2)
      assert.ok(
        x > left && x < right && y > top && y < bottom,
        `Close button must expose a native click point inside the header drag region: ${JSON.stringify({ closeBounds, dragBounds })}`
      )
      await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      const hitTarget = await command('Runtime.evaluate', {
        expression: `(() => {
          const button = document.querySelector(${JSON.stringify(closeButton)})
          const hit = document.elementFromPoint(${x}, ${y})
          return {
            hit: Boolean(button && hit && (hit === button || button.contains(hit))),
            tag: hit?.tagName ?? null,
            testId: hit?.closest?.('[data-testid]')?.getAttribute('data-testid') ?? null,
          }
        })()`,
        returnByValue: true,
      })
      assert.ok(
        hitTarget.result.value.hit,
        `Close button at (${x}, ${y}) must receive the native pointer: ${JSON.stringify(hitTarget.result.value)}`
      )
      await command('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
        pointerType: 'mouse',
      })
      await command('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
        pointerType: 'mouse',
      })
    })
    await control.command('waitFor', dialog, { visible: false })
    assert.equal(
      await control.command('getComputedStyleValue', headerDrag, {
        value: '-webkit-app-region',
      }),
      'drag',
      'Closing the update error dialog must restore workbench header dragging'
    )
    assert.equal(
      await control.command('getComputedStyleValue', titlebarDrag, {
        value: '-webkit-app-region',
      }),
      'drag',
      'Closing the update error dialog must restore chrome titlebar dragging'
    )
  } finally {
    await control.command('setMainWindowSize', 'body', { value: previousSize })
  }
  // Restoring a narrow window can auto-collapse the sidebar again.
  await openSidebarAccountMenu(control)
  await control.command('clickWhenEnabled', '[data-testid="about-menu-button"]', { visible: true })
  await control.command('waitFor', button, { visible: true, enabled: true })
  const requestCount = requests.length
  advertise(false)
  await control.command('clickWhenEnabled', button)
  await control.command('waitFor', '[data-testid="about-update-status"]', { text: '已是最新版本' })
  assert.deepEqual(
    requests.slice(requestCount),
    [manifestPath],
    'Retry must refresh the catalog without requesting the withdrawn archive'
  )
  const progress = JSON.parse(await control.command('getAppUpdateProgress', 'body'))
  assert.equal(progress.phase, 'upToDate')
  assert.equal(progress.update, null)
  assert.equal(requests.filter(path => path === '/unavailable-release.tar.gz').length, 2)
  assert.equal(requests.filter(path => path === '/corrupt-release.tar.gz').length, 1)
  return {
    platform: process.platform,
    nativeClipboardVerified: true,
    nativeCloseClickVerified: true,
    longErrorDialogClosed: true,
    detailsScrolled: true,
    detailsScrolledTop,
    dragRegionRestored: true,
    dialogRetryRequests,
    phase: progress.phase,
    requests: requests.slice(requestCount),
  }
}
