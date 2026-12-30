import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sendPrompt } from '../modules/conversation-navigation.mjs'
import { createStaleWorkbookFixture } from '../modules/office-preview-fixtures.mjs'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import { createSingleRootLocalProject, selectE2EModel } from '../modules/shared.mjs'

const PROMPT = 'WEWORK_SPREADSHEET_STALE_PREVIEW'
const COMPLETE = 'SPREADSHEET_STALE_PREVIEW_READY'
const NAME = 'stale-totals.xlsx'
const PANE = '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const PREVIEW = '[data-testid="workspace-binary-file-preview"]'
// The wrapped-text layer the viewer lays over its canvas, one element per cell.
const CELLS = `${PREVIEW} .table-host span[style*="pre-wrap"]`
const NOTICE = '[data-testid="workspace-spreadsheet-recalc-notice"]'

export function createDesktopScenario({ workspacePath, uiTimeoutMs, workbenchReadyTimeoutMs }) {
  const workbookPath = join(workspacePath, NAME)
  let active = false

  /** The preview shows the total of the current inputs, says so, and leaves the file alone. */
  async function verifyRecalculated(control, [first, second], original) {
    const total = String(first + second)
    await control.command('waitFor', CELLS, { text: total, timeoutMs: uiTimeoutMs })
    await control.command('waitFor', `${NOTICE} [data-tone="info"]`, { timeoutMs: uiTimeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', `${NOTICE} [data-tone="warning"]`)),
      0,
      'Every formula in this workbook can be verified'
    )
    const notice = await control.command('getText', NOTICE)
    assert.doesNotMatch(notice, /(^|\D)0(\D|$)/, 'The notice must not list empty categories')
    assert.deepEqual(
      (await control.command('getText', CELLS)).split('\n'),
      [String(first), String(second), total],
      'The preview must show the current inputs and their total, not the outdated saved total'
    )
    assert.deepEqual(await readFile(workbookPath), original, 'Previewing must not change the file')
  }

  return {
    async handleHttp(request, response, url) {
      if (
        !active ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(request)
      if (!JSON.stringify(body).includes(PROMPT)) return false
      const id = `spreadsheet-stale-preview-${Date.now()}`
      const text =
        codexRequestKind(body) === 'prewarm'
          ? 'Ready'
          : `${COMPLETE}\n\n[${NAME}](<${encodeURI(workbookPath)}>)`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), assistantMessage(text), responseCompleted(id)]))
      return true
    },

    async verify(control) {
      await createStaleWorkbookFixture(workbookPath, { inputs: [1200, 34], savedTotal: 1000 })
      const opened = await readFile(workbookPath)
      await createSingleRootLocalProject(
        control,
        workspacePath,
        'spreadsheet-preview-e2e',
        uiTimeoutMs
      )
      await selectE2EModel(control)
      active = true
      await sendPrompt(
        control,
        `${PANE} [data-testid="chat-message-input"][contenteditable="true"]`,
        PROMPT
      )
      await control.command('waitFor', `${PANE} [data-testid="message-assistant"]`, {
        text: COMPLETE,
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await control.command('click', `${PANE} [data-testid="assistant-markdown-link"]`)
      await verifyRecalculated(control, [1200, 34], opened)

      // Edited again by a script that does not recalculate, then refreshed in place.
      await createStaleWorkbookFixture(workbookPath, { inputs: [5600, 78], savedTotal: 1234 })
      const refreshed = await readFile(workbookPath)
      await control.command(
        'clickWhenEnabled',
        '[data-testid="workspace-file-refresh-preview-button"]',
        { timeoutMs: uiTimeoutMs }
      )
      await verifyRecalculated(control, [5600, 78], refreshed)
    },
  }
}
