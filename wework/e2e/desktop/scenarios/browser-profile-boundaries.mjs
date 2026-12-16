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

  // Navigate Back: if Chromium restored the draft from BFCache, dirty-form protection must still hold.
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
  if (typeof restoredField?.value === 'string' && restoredField.value.includes('x')) {
    await run('browser_select_tab', { tabId: foreground.tabId })
    await waitForInputValue(
      control,
      fixtureUrl,
      timeoutMs,
      'Foreground tab did not activate before BFCache draft protection check'
    )
    const bfcacheProtected = await run('browser_finish_tabs', { keep: [] })
    assert.equal(bfcacheProtected.closed.includes(bmTab.tabId), false)
    assert.ok(
      bfcacheProtected.retained?.some(
        entry => entry.tabId === bmTab.tabId && entry.reason === 'unsaved_input'
      ),
      `Expected BFCache-restored draft tab to remain protected: ${JSON.stringify(bfcacheProtected)}`
    )
    await run('browser_navigate', { tabId: bmTab.tabId, url: bookmarkUrlB, timeoutMs: 8_000 })
  } else {
    await run('browser_select_tab', { tabId: foreground.tabId })
    await waitForInputValue(
      control,
      fixtureUrl,
      timeoutMs,
      'Foreground tab did not restore after bookmark shortcut check'
    )
  }
  const finished = await run('browser_finish_tabs', { keep: [] })
  assert.ok(finished.closed.includes(bmTab.tabId))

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
