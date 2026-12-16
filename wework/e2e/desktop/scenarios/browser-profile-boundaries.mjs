import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { waitForValue } from '../modules/wait.mjs'

const ACTIVE_WORKBENCH = '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const ACTIVE_BROWSER_PANEL = `${ACTIVE_WORKBENCH} [data-testid="workspace-browser-panel"]:not(.hidden)`
const BROWSER_INPUT = `${ACTIVE_BROWSER_PANEL} [data-testid="workspace-browser-url-input"]`
const MORE_BUTTON = `${ACTIVE_BROWSER_PANEL} [data-testid="workspace-browser-more-button"]`
const RESUME_BUTTON = `${ACTIVE_BROWSER_PANEL} [data-testid="workspace-browser-agent-resume-button"]`
const BOOKMARK_TITLE = '研发文档 AI Bookmark'
const EXTENSION_NAME = 'E2E Smoke Extension'
const IFRAME_DRAFT_PATH = '/embedded-browser-iframe-draft'
const IFRAME_CHILD_PATH = '/embedded-browser-iframe-child'
const MEDIA_CAPTURE_PATH = '/embedded-browser-media-capture'
const BFCACHE_A_PATH = '/embedded-browser-bfcache-a'
const BFCACHE_B_PATH = '/embedded-browser-bfcache-b'

export function handleBrowserBoundaryHttp(request, response, url) {
  if (request.method !== 'GET') return false
  if (url.pathname === IFRAME_CHILD_PATH) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Iframe Child</title></head>
  <body>
    <label for="iframe-note">Iframe note</label>
    <input id="iframe-note" aria-label="Iframe note" autofocus />
    <script>
      const input = document.getElementById('iframe-note')
      input.addEventListener('input', () => {
        window.parent.document.title = 'Iframe:' + input.value
      })
    </script>
  </body>
</html>`)
    return true
  }
  if (url.pathname === IFRAME_DRAFT_PATH) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Iframe Draft Fixture</title></head>
  <body>
    <h1>Iframe Draft Fixture</h1>
    <button id="focus-iframe" type="button" onclick="document.getElementById('draft-frame').contentDocument.getElementById('iframe-note').focus()">Focus iframe</button>
    <iframe id="draft-frame" src="${IFRAME_CHILD_PATH}" width="320" height="120"></iframe>
    <script>
      window.addEventListener('focus', () => {
        document.getElementById('draft-frame')?.contentDocument?.getElementById('iframe-note')?.focus()
      })
    </script>
  </body>
</html>`)
    return true
  }
  if (url.pathname === MEDIA_CAPTURE_PATH) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Media:idle</title></head>
  <body>
    <h1>Media Capture Fixture</h1>
    <button id="start-camera" type="button">Start camera</button>
    <output id="camera-status">idle</output>
    <script>
      const status = document.getElementById('camera-status')
      const setStatus = next => {
        status.textContent = next
        document.title = 'Media:' + next
      }
      document.getElementById('start-camera').addEventListener('click', async () => {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ video: true })
          const track = stream.getVideoTracks()[0]
          if (!track) {
            setStatus('empty')
            return
          }
          setStatus(track.readyState)
          const timer = setInterval(() => {
            if (track.readyState === 'ended') {
              clearInterval(timer)
              setStatus('ended')
            }
          }, 50)
        } catch (error) {
          setStatus('denied:' + (error && error.name ? error.name : 'error'))
        }
      })
    </script>
  </body>
</html>`)
    return true
  }
  if (url.pathname === BFCACHE_A_PATH) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>BFCache A</title></head>
  <body>
    <h1>BFCache A</h1>
    <label for="bf-note">BFCache note</label>
    <input id="bf-note" aria-label="BFCache note" autofocus />
    <script>
      const input = document.getElementById('bf-note')
      const syncTitle = suffix => {
        document.title = 'BFCache A:' + input.value + (suffix ? ':' + suffix : '')
      }
      window.addEventListener('focus', () => input.focus())
      input.addEventListener('input', () => syncTitle(''))
      window.addEventListener('pageshow', event => {
        if (event.persisted) syncTitle('persisted')
        else if (input.value) syncTitle('restored')
      })
      input.focus()
    </script>
  </body>
</html>`)
    return true
  }
  if (url.pathname === BFCACHE_B_PATH) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>BFCache B</title></head>
  <body><h1>BFCache B</h1></body>
</html>`)
    return true
  }
  return false
}

async function waitForInputValue(control, expected, timeoutMs, message) {
  return waitForValue(
    () => control.command('getValue', BROWSER_INPUT),
    value => value === expected,
    message,
    timeoutMs
  )
}

async function seedPersistedExtension(electronUserDataDirectory) {
  const key = randomUUID()
  const extDir = join(electronUserDataDirectory, 'browser-extensions', key)
  await mkdir(extDir, { recursive: true })
  const manifestJson = JSON.stringify({
    manifest_version: 3,
    name: EXTENSION_NAME,
    version: '1.0.0',
    action: { default_popup: 'popup.html' },
  })
  const manifestHash = createHash('sha256').update(manifestJson).digest('hex')
  await writeFile(join(extDir, 'manifest.json'), manifestJson, 'utf8')
  await writeFile(
    join(extDir, 'popup.html'),
    '<!doctype html><html><body><p>Smoke extension</p></body></html>',
    'utf8'
  )
  const db = new DatabaseSync(join(electronUserDataDirectory, 'browser-profile.sqlite'), {
    timeout: 5000,
  })
  try {
    db.prepare('INSERT OR REPLACE INTO extensions(key,metadata) VALUES(?,?)').run(
      key,
      JSON.stringify({
        key,
        name: EXTENSION_NAME,
        version: '1.0.0',
        permissions: [],
        enabled: true,
        pinned: false,
        hasPopup: true,
        manifestHash,
      })
    )
  } finally {
    db.close()
  }
  return key
}

export async function verifyBrowserBoundariesAndBookmarks({
  control,
  run,
  foreground,
  fixtureUrl,
  electronUserDataDirectory,
  timeoutMs,
}) {
  const visible = { visible: true, timeoutMs }
  const bookmarkShortcut = process.platform === 'darwin' ? 'Meta+d' : 'Control+d'

  // 1. Site access boundary: blocking browse must also block view-source: for the same origin.
  await control.command('click', MORE_BUTTON)
  await control.command('clickWhenEnabled', '[data-testid="workspace-browser-site-item"]', visible)
  await control.command('waitFor', '[data-testid="browser-permissions-dialog"]', visible)
  await control.command('clickWhenEnabled', '[data-testid="browser-rule-browse"]', visible)
  await control.command('clickWhenEnabled', '[data-testid="browser-rule-browse-block"]', visible)

  await waitForValue(
    async () => {
      try {
        return await run(
          'browser_navigate',
          { url: `view-source:${fixtureUrl}`, timeoutMs: 5_000 },
          true
        )
      } catch {
        return null
      }
    },
    denied => denied?.error?.code === 'site_denied',
    'view-source navigation did not inherit site browse block',
    timeoutMs
  )
  const deniedInspect = await run('browser_inspect', { tabId: foreground.tabId }, true)
  assert.equal(deniedInspect.error?.code, 'site_denied')

  await control.command('clickWhenEnabled', '[data-testid="browser-rule-browse"]', visible)
  await control.command('clickWhenEnabled', '[data-testid="browser-rule-browse-inherit"]', visible)
  await control.command('waitFor', '[data-testid="browser-rule-browse"]:not(:disabled)', visible)
  await control.command('click', '[data-testid="browser-permissions-dialog-close"]')
  await control.command('waitFor', '[data-testid="browser-permissions-dialog"]', {
    visible: false,
    timeoutMs,
  })
  await waitForValue(
    async () => {
      try {
        return await run('browser_inspect', { tabId: foreground.tabId })
      } catch {
        return null
      }
    },
    restored => Boolean(restored?.inspectId),
    'Site access did not recover after restoring browse rule to inherit',
    timeoutMs
  )

  // 2. Handoff & takeover recovery: handoff pauses AI reads until the user resumes control.
  const handedOff = await run('browser_handoff', { tabId: foreground.tabId })
  assert.equal(handedOff.paused, true)
  assert.equal(handedOff.handoff, 'waiting')
  const pausedInspect = await run('browser_inspect', { tabId: foreground.tabId }, true)
  assert.equal(pausedInspect.ok, false)
  await control.command('clickWhenEnabled', RESUME_BUTTON, visible)
  await control.command('waitFor', RESUME_BUTTON, { visible: false, timeoutMs })
  const resumedInspect = await run('browser_inspect', { tabId: foreground.tabId })
  assert.ok(resumedInspect.inspectId)

  // 3. Bookmark save + first Cmd/Ctrl+D shortcut after same-tab navigation (on a temporary tab).
  const bookmarkUrlA = `${fixtureUrl}?bookmark-a`
  const bookmarkUrlB = `${fixtureUrl}?bookmark-b`
  const bmTab = await run('browser_new_tab', {
    url: bookmarkUrlA,
    temporary: true,
    timeoutMs: 8_000,
  })
  await run('browser_select_tab', { tabId: bmTab.tabId })
  await waitForInputValue(
    control,
    bookmarkUrlA,
    timeoutMs,
    'Temporary bookmark tab did not become active'
  )
  await control.command('press', BROWSER_INPUT, { key: bookmarkShortcut })
  await control.command('waitFor', '[data-testid="browser-bookmark-dialog"]', visible)
  await control.command('fill', '[data-testid="browser-bookmark-title"]', { value: BOOKMARK_TITLE })
  await control.command('fill', '[data-testid="browser-bookmark-folder"]', { value: 'Docs' })
  await control.command('clickWhenEnabled', '[data-testid="browser-bookmark-save"]', visible)
  await control.command('waitFor', '[data-testid="browser-bookmark-dialog"]', {
    visible: false,
    timeoutMs,
  })

  // 3b. Unsaved form draft protection (and BFCache back-navigation retention when Chromium caches the page).
  const bmInspect = await run('browser_inspect', { tabId: bmTab.tabId, interactiveOnly: true })
  const nameField = bmInspect.nodes.find(
    node => node.role === 'textbox' && node.name === 'Agent name' && node.ref
  )
  assert.ok(nameField, 'Expected Agent name input field on temporary bookmark tab')
  // Focus the input via browser_fill, then send a real native keystroke so Chromium emits an isTrusted input event.
  await run('browser_fill', {
    tabId: bmTab.tabId,
    documentId: bmInspect.documentId,
    ref: nameField.ref,
    text: 'draft-',
  })
  const bmLogicalLabel = await control.command('getAttribute', ACTIVE_BROWSER_PANEL, {
    value: 'data-embedded-browser-label',
  })
  assert.ok(bmLogicalLabel, 'Expected active temporary browser panel to expose its logical label')
  await control.command('pressWindowKey', 'body', { key: 'x', value: bmLogicalLabel })
  await waitForValue(
    async () => {
      const state = await run('browser_inspect', { tabId: bmTab.tabId, interactiveOnly: true })
      return state.nodes.find(node => node.role === 'textbox' && node.name === 'Agent name')?.value
    },
    value => typeof value === 'string' && value.includes('x'),
    'Native keystroke did not update Agent name input on temporary bookmark tab',
    timeoutMs
  )
  await run('browser_select_tab', { tabId: foreground.tabId })
  await waitForInputValue(
    control,
    fixtureUrl,
    timeoutMs,
    'Foreground tab did not activate before dirty-form cleanup check'
  )
  const dirtyProtected = await run('browser_finish_tabs', { keep: [] })
  assert.equal(dirtyProtected.closed.includes(bmTab.tabId), false)
  assert.ok(
    dirtyProtected.retained?.some(
      entry => entry.tabId === bmTab.tabId && entry.reason === 'unsaved_input'
    ),
    `Expected temporary tab with form draft to be retained as unsaved_input: ${JSON.stringify(dirtyProtected)}`
  )

  await run('browser_select_tab', { tabId: bmTab.tabId })
  await waitForInputValue(
    control,
    bookmarkUrlA,
    timeoutMs,
    'Temporary bookmark tab did not reactivate before navigating to second page'
  )
  await control.command('submit', BROWSER_INPUT, { value: bookmarkUrlB })
  await waitForValue(
    () => run('browser_tab', { tabId: bmTab.tabId }),
    tab => Boolean(tab?.documentId) && tab.documentId !== bmTab.documentId && !tab.loading,
    'Temporary bookmark tab did not commit navigation to second page',
    timeoutMs
  )
  await waitForInputValue(
    control,
    bookmarkUrlB,
    timeoutMs,
    'Temporary bookmark tab did not navigate to second page'
  )
  // First press after same-tab navigation must open the bookmark dialog immediately.
  await control.command('press', BROWSER_INPUT, { key: bookmarkShortcut })
  await control.command('waitFor', '[data-testid="browser-bookmark-dialog"]', visible)
  await control.command('click', '[data-testid="browser-bookmark-cancel"]')
  await control.command('waitFor', '[data-testid="browser-bookmark-dialog"]', {
    visible: false,
    timeoutMs,
  })

  // Navigate Back: Blink FormController / BFCache restores the draft and dirty-form protection must hold.
  // Verify via browser_tab rather than BROWSER_INPUT because closing the bookmark dialog returns focus to the address bar.
  const secondTabState = await run('browser_tab', { tabId: bmTab.tabId })
  await run('browser_back', {
    tabId: bmTab.tabId,
    documentId: secondTabState.documentId,
    timeoutMs: 8_000,
  })
  await waitForValue(
    () => run('browser_tab', { tabId: bmTab.tabId }),
    tab =>
      Boolean(tab?.documentId) &&
      tab.documentId !== secondTabState.documentId &&
      tab.canGoForward === true &&
      !tab.loading,
    'Temporary bookmark tab did not navigate back to first page',
    timeoutMs
  )
  const backInspect = await run('browser_inspect', { tabId: bmTab.tabId, interactiveOnly: true })
  const restoredField = backInspect.nodes.find(
    node => node.role === 'textbox' && node.name === 'Agent name'
  )
  assert.ok(
    typeof restoredField?.value === 'string' && restoredField.value.includes('x'),
    `Expected back navigation to restore Agent name draft: ${JSON.stringify(restoredField)}`
  )
  await run('browser_select_tab', { tabId: foreground.tabId })
  await waitForInputValue(
    control,
    fixtureUrl,
    timeoutMs,
    'Foreground tab did not activate before back-navigation draft protection check'
  )
  const backProtected = await run('browser_finish_tabs', { keep: [] })
  assert.equal(backProtected.closed.includes(bmTab.tabId), false)
  assert.ok(
    backProtected.retained?.some(
      entry => entry.tabId === bmTab.tabId && entry.reason === 'unsaved_input'
    ),
    `Expected back-restored draft tab to remain protected: ${JSON.stringify(backProtected)}`
  )

  // 3c. Reopening the exact same URL as a fresh navigation must NOT inherit a previous visit's dirty state.
  await run('browser_select_tab', { tabId: bmTab.tabId })
  await run('browser_navigate', { tabId: bmTab.tabId, url: bookmarkUrlB, timeoutMs: 8_000 })
  const secondEditInspect = await run('browser_inspect', {
    tabId: bmTab.tabId,
    interactiveOnly: true,
  })
  const secondNameField = secondEditInspect.nodes.find(
    node => node.role === 'textbox' && node.name === 'Agent name' && node.ref
  )
  assert.ok(secondNameField, 'Expected Agent name input on second page before fresh-reopen check')
  await run('browser_fill', {
    tabId: bmTab.tabId,
    documentId: secondEditInspect.documentId,
    ref: secondNameField.ref,
    text: 'old-',
  })
  await control.command('pressWindowKey', 'body', { key: 'z', value: bmLogicalLabel })
  await waitForValue(
    async () => {
      const state = await run('browser_inspect', { tabId: bmTab.tabId, interactiveOnly: true })
      return state.nodes.find(node => node.role === 'textbox' && node.name === 'Agent name')?.value
    },
    value => typeof value === 'string' && value.includes('z'),
    'Native keystroke did not update Agent name input on second page',
    timeoutMs
  )
  const beforeBackForReopen = await run('browser_tab', { tabId: bmTab.tabId })
  await run('browser_back', {
    tabId: bmTab.tabId,
    documentId: beforeBackForReopen.documentId,
    timeoutMs: 8_000,
  })
  await waitForValue(
    () => run('browser_tab', { tabId: bmTab.tabId }),
    tab =>
      Boolean(tab?.documentId) &&
      tab.documentId !== beforeBackForReopen.documentId &&
      tab.canGoForward === true &&
      !tab.loading,
    'Temporary bookmark tab did not navigate back before fresh same-URL reopen',
    timeoutMs
  )
  // Fresh navigation (NOT Forward) to the exact same URL must start clean and be closable.
  await run('browser_navigate', { tabId: bmTab.tabId, url: bookmarkUrlB, timeoutMs: 8_000 })
  await run('browser_select_tab', { tabId: foreground.tabId })
  await waitForInputValue(
    control,
    fixtureUrl,
    timeoutMs,
    'Foreground tab did not activate before fresh same-URL reopen cleanup check'
  )
  const finished = await run('browser_finish_tabs', { keep: [] })
  assert.ok(
    finished.closed.includes(bmTab.tabId),
    `Expected freshly reopened same-URL tab to be clean and closed: ${JSON.stringify(finished)}`
  )

  // 3d. BFCache (no CDP debugger attached before leaving) preserves draft protection on Back.
  const originUrl = new URL(fixtureUrl).origin
  const bfcacheUrlA = `${originUrl}${BFCACHE_A_PATH}`
  const bfcacheUrlB = `${originUrl}${BFCACHE_B_PATH}`
  const bfTab = await run('browser_new_tab', {
    url: bfcacheUrlA,
    temporary: true,
    timeoutMs: 8_000,
  })
  await run('browser_select_tab', { tabId: bfTab.tabId })
  await waitForInputValue(
    control,
    bfcacheUrlA,
    timeoutMs,
    'Temporary BFCache tab did not become active'
  )
  await waitForValue(
    () => run('browser_tab', { tabId: bfTab.tabId }),
    tab => !tab?.loading && tab?.title === 'BFCache A',
    'BFCache fixture A did not finish loading',
    timeoutMs
  )
  const bfLogicalLabel = await control.command('getAttribute', ACTIVE_BROWSER_PANEL, {
    value: 'data-embedded-browser-label',
  })
  assert.ok(bfLogicalLabel, 'Expected BFCache temporary panel to expose its logical label')
  await control.command('focus', `webview[data-wework-browser-label="${bfLogicalLabel}"]`)
  await control.command('pressWindowKey', 'body', { key: '1', value: bfLogicalLabel })
  await waitForValue(
    () => run('browser_tab', { tabId: bfTab.tabId }),
    tab => tab?.title === 'BFCache A:1',
    'Trusted keystroke did not update BFCache fixture A input',
    timeoutMs
  )
  await control.command('submit', BROWSER_INPUT, { value: bfcacheUrlB })
  await waitForValue(
    () => run('browser_tab', { tabId: bfTab.tabId }),
    tab => !tab?.loading && tab?.title === 'BFCache B',
    'BFCache temporary tab did not navigate to fixture B',
    timeoutMs
  )
  const bfAtB = await run('browser_tab', { tabId: bfTab.tabId })
  await run('browser_back', {
    tabId: bfTab.tabId,
    documentId: bfAtB.documentId,
    timeoutMs: 8_000,
  })
  await waitForValue(
    () => run('browser_tab', { tabId: bfTab.tabId }),
    tab => !tab?.loading && tab?.canGoForward === true && tab?.title?.startsWith('BFCache A:1'),
    'BFCache temporary tab did not restore draft on Back navigation',
    timeoutMs
  )
  await run('browser_select_tab', { tabId: foreground.tabId })
  await waitForInputValue(
    control,
    fixtureUrl,
    timeoutMs,
    'Foreground tab did not activate before BFCache draft protection check'
  )
  const bfProtected = await run('browser_finish_tabs', { keep: [] })
  assert.ok(
    bfProtected.retained?.some(
      entry => entry.tabId === bfTab.tabId && entry.reason === 'unsaved_input'
    ),
    `Expected BFCache-restored tab to be retained as unsaved_input: ${JSON.stringify(bfProtected)}`
  )
  await run('browser_navigate', { tabId: bfTab.tabId, url: bfcacheUrlB, timeoutMs: 8_000 })
  const bfFinished = await run('browser_finish_tabs', { keep: [] })
  assert.ok(bfFinished.closed.includes(bfTab.tabId))

  // 3e. Subframe (same-origin iframe) form draft must also protect temporary tabs from AI cleanup.
  const iframeDraftUrl = `${originUrl}${IFRAME_DRAFT_PATH}`
  const iframeTab = await run('browser_new_tab', {
    url: iframeDraftUrl,
    temporary: true,
    timeoutMs: 8_000,
  })
  await run('browser_select_tab', { tabId: iframeTab.tabId })
  await waitForInputValue(
    control,
    iframeDraftUrl,
    timeoutMs,
    'Temporary iframe draft tab did not become active'
  )
  const iframeInspect = await run('browser_inspect', {
    tabId: iframeTab.tabId,
    interactiveOnly: true,
  })
  const focusIframeButton = iframeInspect.nodes.find(
    node => node.role === 'button' && node.name === 'Focus iframe' && node.ref
  )
  assert.ok(focusIframeButton, 'Expected Focus iframe button on iframe draft fixture')
  await run('browser_click', {
    tabId: iframeTab.tabId,
    documentId: iframeInspect.documentId,
    ref: focusIframeButton.ref,
  })
  const iframeLogicalLabel = await control.command('getAttribute', ACTIVE_BROWSER_PANEL, {
    value: 'data-embedded-browser-label',
  })
  assert.ok(iframeLogicalLabel, 'Expected iframe draft panel to expose its logical label')
  await control.command('pressWindowKey', 'body', { key: '9', value: iframeLogicalLabel })
  await waitForValue(
    () => run('browser_tab', { tabId: iframeTab.tabId }),
    tab => tab?.title === 'Iframe:9',
    'Trusted keystroke did not reach same-origin iframe input',
    timeoutMs
  )
  await run('browser_select_tab', { tabId: foreground.tabId })
  await waitForInputValue(
    control,
    fixtureUrl,
    timeoutMs,
    'Foreground tab did not activate before iframe draft protection check'
  )
  const iframeProtected = await run('browser_finish_tabs', { keep: [] })
  assert.ok(
    iframeProtected.retained?.some(
      entry => entry.tabId === iframeTab.tabId && entry.reason === 'unsaved_input'
    ),
    `Expected temporary tab with iframe draft to be retained as unsaved_input: ${JSON.stringify(iframeProtected)}`
  )
  await run('browser_navigate', { tabId: iframeTab.tabId, url: bookmarkUrlB, timeoutMs: 8_000 })
  const iframeFinished = await run('browser_finish_tabs', { keep: [] })
  assert.ok(iframeFinished.closed.includes(iframeTab.tabId))

  // 3f. Live media revocation: granting camera allows capture (protecting the tab as 'media'),
  // and revoking camera via Permissions UI immediately stops the active track and clears protection.
  const mediaCaptureUrl = `${originUrl}${MEDIA_CAPTURE_PATH}`
  await control.command('click', MORE_BUTTON)
  await control.command('clickWhenEnabled', '[data-testid="workspace-browser-site-item"]', visible)
  await control.command('waitFor', '[data-testid="browser-permissions-dialog"]', visible)
  await control.command('clickWhenEnabled', '[data-testid="browser-rule-camera"]', visible)
  await control.command('clickWhenEnabled', '[data-testid="browser-rule-camera-allow"]', visible)
  await control.command('waitFor', '[data-testid="browser-rule-camera"]:not(:disabled)', visible)
  await control.command('click', '[data-testid="browser-permissions-dialog-close"]')
  await control.command('waitFor', '[data-testid="browser-permissions-dialog"]', {
    visible: false,
    timeoutMs,
  })

  const mediaTab = await run('browser_new_tab', {
    url: mediaCaptureUrl,
    temporary: true,
    timeoutMs: 8_000,
  })
  await run('browser_select_tab', { tabId: mediaTab.tabId })
  await waitForInputValue(
    control,
    mediaCaptureUrl,
    timeoutMs,
    'Temporary media capture tab did not become active'
  )
  const mediaInspect = await run('browser_inspect', {
    tabId: mediaTab.tabId,
    interactiveOnly: true,
  })
  const startCameraButton = mediaInspect.nodes.find(
    node => node.role === 'button' && node.name === 'Start camera' && node.ref
  )
  assert.ok(startCameraButton, 'Expected Start camera button on media capture fixture')
  await run('browser_click', {
    tabId: mediaTab.tabId,
    documentId: mediaInspect.documentId,
    ref: startCameraButton.ref,
  })
  await waitForValue(
    () => run('browser_tab', { tabId: mediaTab.tabId }),
    tab => tab?.title === 'Media:live',
    'Camera getUserMedia track did not enter live state after allow rule',
    timeoutMs
  )
  await run('browser_select_tab', { tabId: foreground.tabId })
  await waitForInputValue(
    control,
    fixtureUrl,
    timeoutMs,
    'Foreground tab did not activate before active-media protection check'
  )
  const mediaProtected = await run('browser_finish_tabs', { keep: [] })
  assert.ok(
    mediaProtected.retained?.some(
      entry => entry.tabId === mediaTab.tabId && entry.reason === 'media'
    ),
    `Expected temporary tab with active camera stream to be retained as media: ${JSON.stringify(mediaProtected)}`
  )

  // Revoke camera permission from the Permissions UI on the foreground tab (same origin).
  await control.command('click', MORE_BUTTON)
  await control.command('clickWhenEnabled', '[data-testid="workspace-browser-site-item"]', visible)
  await control.command('waitFor', '[data-testid="browser-permissions-dialog"]', visible)
  await control.command('clickWhenEnabled', '[data-testid="browser-rule-camera"]', visible)
  await control.command('clickWhenEnabled', '[data-testid="browser-rule-camera-block"]', visible)
  await control.command('waitFor', '[data-testid="browser-rule-camera"]:not(:disabled)', visible)
  await control.command('click', '[data-testid="browser-permissions-dialog-close"]')
  await control.command('waitFor', '[data-testid="browser-permissions-dialog"]', {
    visible: false,
    timeoutMs,
  })

  await waitForValue(
    () => run('browser_tab', { tabId: mediaTab.tabId }),
    tab => tab?.title === 'Media:ended',
    'Active camera track did not stop after revoking camera permission',
    timeoutMs
  )
  const mediaFinished = await run('browser_finish_tabs', { keep: [] })
  assert.ok(
    mediaFinished.closed.includes(mediaTab.tabId),
    `Expected revoked media tab to lose media protection and close: ${JSON.stringify(mediaFinished)}`
  )

  // Confirm subsequent camera acquisition is denied while blocked, then restore camera rule to inherit.
  const blockedMediaTab = await run('browser_new_tab', {
    url: mediaCaptureUrl,
    temporary: true,
    background: true,
    timeoutMs: 8_000,
  })
  const blockedMediaInspect = await run('browser_inspect', {
    tabId: blockedMediaTab.tabId,
    interactiveOnly: true,
  })
  const blockedCameraButton = blockedMediaInspect.nodes.find(
    node => node.role === 'button' && node.name === 'Start camera' && node.ref
  )
  assert.ok(blockedCameraButton, 'Expected Start camera button on blocked media tab')
  await run('browser_click', {
    tabId: blockedMediaTab.tabId,
    documentId: blockedMediaInspect.documentId,
    ref: blockedCameraButton.ref,
  })
  await waitForValue(
    () => run('browser_tab', { tabId: blockedMediaTab.tabId }),
    tab => typeof tab?.title === 'string' && tab.title.startsWith('Media:denied:'),
    'Blocked camera rule did not reject subsequent getUserMedia call',
    timeoutMs
  )
  await run('browser_select_tab', { tabId: foreground.tabId })
  await waitForInputValue(
    control,
    fixtureUrl,
    timeoutMs,
    'Foreground tab did not stay active before blocked-media tab cleanup'
  )
  const blockedMediaFinished = await run('browser_finish_tabs', { keep: [] })
  assert.ok(blockedMediaFinished.closed.includes(blockedMediaTab.tabId))

  await control.command('click', MORE_BUTTON)
  await control.command('clickWhenEnabled', '[data-testid="workspace-browser-site-item"]', visible)
  await control.command('waitFor', '[data-testid="browser-permissions-dialog"]', visible)
  await control.command('clickWhenEnabled', '[data-testid="browser-rule-camera"]', visible)
  await control.command('clickWhenEnabled', '[data-testid="browser-rule-camera-inherit"]', visible)
  await control.command('waitFor', '[data-testid="browser-rule-camera"]:not(:disabled)', visible)
  await control.command('click', '[data-testid="browser-permissions-dialog-close"]')
  await control.command('waitFor', '[data-testid="browser-permissions-dialog"]', {
    visible: false,
    timeoutMs,
  })

  // 4. Seed a real MV3 extension so restartBrowser() verifies load + toggle + remove.
  const extensionKey = await seedPersistedExtension(electronUserDataDirectory)
  return { extensionKey }
}

export async function verifyPersistedBookmarksAndExtensions({ control, extensionKey, timeoutMs }) {
  const visible = { visible: true, timeoutMs }

  // Bookmark persistence across app restart + 2-char short-keyword indexed search.
  await control.command('scrollIntoView', '[data-testid="browser-manage-bookmark_title"]')
  await control.command('click', '[data-testid="browser-manage-bookmark_title"]')
  await control.command('waitFor', '[data-testid="browser-collection-query"]', { timeoutMs })
  await control.command('scrollIntoView', '[data-testid="browser-collection-query"]')
  await control.command('fill', '[data-testid="browser-collection-query"]', { value: '文档' })
  await control.command('click', '[data-testid="browser-collection-search"]')
  await control.command('waitFor', '[data-testid^="browser-bookmark-open-"]', {
    timeoutMs,
    text: BOOKMARK_TITLE,
  })
  await control.command('scrollIntoView', '[data-testid^="browser-bookmark-remove-"]')
  await control.command('click', '[data-testid^="browser-bookmark-remove-"]')
  await control.command('waitFor', '[data-testid^="browser-bookmark-open-"]', {
    visible: false,
    timeoutMs,
  })
  await control.command('click', '[data-testid="browser-manage-bookmark_title"]')

  // Real MV3 extension loaded across restart, pinned/unpinned, and toggled off/on cleanly.
  if (extensionKey) {
    const toggle = `[data-testid="browser-ext-enable-${extensionKey}"]`
    const pin = `[data-testid="browser-ext-pin-${extensionKey}"]`
    await control.command('scrollIntoView', '[data-testid="browser-manage-profile_extensions"]')
    await control.command('click', '[data-testid="browser-manage-profile_extensions"]')
    await control.command('waitFor', `${toggle}[aria-checked="true"]`, { timeoutMs })
    await control.command('scrollIntoView', pin)
    await control.command('click', pin)
    await control.command('waitFor', `${pin}[aria-pressed="true"]`, visible)
    await control.command('click', pin)
    await control.command('waitFor', `${pin}[aria-pressed="false"]`, visible)
    await control.command('scrollIntoView', toggle)
    await control.command('click', toggle)
    await control.command('waitFor', `${toggle}[aria-checked="false"]`, visible)
    await control.command('click', toggle)
    await control.command('waitFor', `${toggle}[aria-checked="true"]`, visible)
    await control.command('click', toggle)
    await control.command('waitFor', `${toggle}[aria-checked="false"]`, visible)
    await control.command('click', '[data-testid="browser-manage-profile_extensions"]')
  }
}
