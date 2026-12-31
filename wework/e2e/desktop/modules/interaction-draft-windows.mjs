import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_STEP_TIMEOUT_MS, WORKBENCH_READY_TIMEOUT_MS } from './shared.mjs'
import { pendingFixture } from './native-reply-recovery.mjs'
import { verifyNativeWindowReveal } from './native-window-reveal.mjs'
import { verifySeparateWindowClose } from './separate-window-close.mjs'
import { detachTopTab, openPendingTopTab } from './sidebar-page-tabs.mjs'
import { pinTab } from './workspace-tab-return.mjs'

const PENDING_ENTRY =
  '[data-workspace-tab-content][aria-hidden="false"] [data-testid="workspace-tab-select-pending-interactions"]'
const PENDING_PAGE = '[data-testid="runtime-interactions-page"]'
const NOTICE = '[data-testid="runtime-interaction-notice"]'
const NOTICE_REPLY = '[data-testid="interaction-notice-reply"]'
const NOTICE_INPUT = `${NOTICE} [data-testid="interaction-reply-input"]`
const SECONDARY_DRAFT_ID = 'e2e:interaction-draft-window:secondary'
const MAIN_DRAFT_TEXT = 'MAIN_WINDOW_DRAFT'
const SECONDARY_DRAFT_TEXT = 'SECOND_WINDOW_DRAFT'

function draftText(value) {
  return typeof value === 'string' ? value : value?.text
}

/** Poll a synchronous file snapshot until it proves the expected persisted state. */
async function waitFor(read, ready, message) {
  const deadline = Date.now() + DEFAULT_STEP_TIMEOUT_MS
  let last
  while (Date.now() < deadline) {
    last = await read()
    if (ready(last)) return last
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail(`${message}: ${JSON.stringify(last)}`)
}

/** Open a second real renderer before the main-window draft is written. */
export async function openInteractionDraftWindow({ control, electronUserDataDirectory, question }) {
  const storagePath = join(electronUserDataDirectory, 'renderer-local-storage.json')
  await control.command('flushRendererStorage', 'body')
  const fixture = await pendingFixture(storagePath, question)
  await control.command('waitFor', PENDING_ENTRY, { timeoutMs: WORKBENCH_READY_TIMEOUT_MS })
  const activeTab = await control.command(
    'getAttribute',
    '[data-testid^="workspace-tab-select-"][aria-selected="true"]',
    { value: 'data-testid', visible: true }
  )
  const tabId = await openPendingTopTab(control)
  const tab = `[data-testid="workspace-tab-select-${tabId}"]`
  // A pinned tab must return to the main window even on a native close.
  await pinTab(control, tabId)
  const detached = await detachTopTab(control, tabId)
  const main = { command: (...args) => control.commandForWindow('main', ...args) }
  await detached.command('waitFor', PENDING_PAGE, { timeoutMs: WORKBENCH_READY_TIMEOUT_MS })
  // Initialize this window's production store while its draft snapshot is still empty.
  await detached.command('interactionDraftSnapshot', 'body', {
    value: JSON.stringify({ accountKey: fixture.accountKey }),
  })
  // Keep a main-window store alive so the later secondary write proves cross-window synchronization.
  await main.command('interactionDraftSnapshot', 'body', {
    value: JSON.stringify({ accountKey: fixture.accountKey }),
  })
  const restoreMainTab = async () => {
    const selector = `[data-testid=${JSON.stringify(activeTab)}]`
    const options = { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
    await main.command('clickWhenEnabled', selector, options)
    await main.command('waitFor', selector + '[aria-selected="true"]', options)
    await main.command('focusMainWindow', 'body')
  }
  await restoreMainTab()

  const readDrafts = async () => {
    const { entries } = JSON.parse(await readFile(storagePath, 'utf8'))
    const raw = entries[`wework.interactions:${fixture.accountKey}:drafts`]
    return raw ? JSON.parse(raw) : {}
  }

  return {
    fixture,
    // The main draft is typed through the real notification reply UI. The second window writes a
    // distinct synthetic draft because this fixture exposes only one single-question request.
    async verifyMerge() {
      await main.command('waitFor', NOTICE, { timeoutMs: WORKBENCH_READY_TIMEOUT_MS })
      if (Number(await main.command('getElementCount', NOTICE_REPLY))) {
        await main.command('click', NOTICE_REPLY)
      }
      await main.command('waitFor', NOTICE_INPUT, { visible: true })
      await main.command('fill', NOTICE_INPUT, { value: MAIN_DRAFT_TEXT })
      await main.command('flushRendererStorage', 'body')
      await waitFor(
        async () => draftText((await readDrafts())[fixture.interactionId]),
        text => text === MAIN_DRAFT_TEXT,
        'The main window draft was not persisted before the second-window write'
      )

      await detached.command('interactionDraftSet', 'body', {
        value: JSON.stringify({
          accountKey: fixture.accountKey,
          id: SECONDARY_DRAFT_ID,
          text: SECONDARY_DRAFT_TEXT,
        }),
      })

      const merged = await readDrafts()
      assert.equal(
        draftText(merged[fixture.interactionId]),
        MAIN_DRAFT_TEXT,
        'A stale second window overwrote the main-window draft'
      )
      assert.equal(draftText(merged[SECONDARY_DRAFT_ID]), SECONDARY_DRAFT_TEXT)
      await waitFor(
        async () =>
          JSON.parse(
            await main.command('interactionDraftSnapshot', 'body', {
              value: JSON.stringify({ accountKey: fixture.accountKey }),
            })
          ),
        snapshot =>
          draftText(snapshot[fixture.interactionId]) === MAIN_DRAFT_TEXT &&
          draftText(snapshot[SECONDARY_DRAFT_ID]) === SECONDARY_DRAFT_TEXT,
        'The main window did not observe the merged draft state'
      )

      await detached.command('interactionDraftSet', 'body', {
        value: JSON.stringify({
          accountKey: fixture.accountKey,
          id: SECONDARY_DRAFT_ID,
          text: '',
        }),
      })
      assert.equal(
        draftText((await readDrafts())[SECONDARY_DRAFT_ID]),
        undefined,
        'The temporary second-window draft was not cleared'
      )
      await main.command('fill', NOTICE_INPUT, { value: '' })
    },
    async close() {
      try {
        try {
          await verifyNativeWindowReveal({ main, observer: detached })
        } finally {
          if (process.platform === 'darwin') {
            // macOS uses native traffic lights, which the renderer cannot press.
            await detached.command('contextMenu', tab)
            await detached.command(
              'clickWhenEnabled',
              '[data-testid="workspace-tab-return-to-main"]'
            )
          } else {
            await main.command('waitFor', PENDING_ENTRY, {
              visible: true,
              timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
            })
            await verifySeparateWindowClose({ main, detached, tab })
          }
        }
      } finally {
        control.activateWindow('main')
        await control.command('waitFor', tab, { timeoutMs: WORKBENCH_READY_TIMEOUT_MS })
        await control.command('contextMenu', tab)
        await control.command('clickWhenEnabled', '[data-testid="workspace-tab-unpin"]')
        await control.command('clickWhenEnabled', `[data-testid="workspace-tab-close-${tabId}"]`)
        await control.command('waitFor', tab, { visible: false })
        await restoreMainTab()
      }
    },
  }
}
