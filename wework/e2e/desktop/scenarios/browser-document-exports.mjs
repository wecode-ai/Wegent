import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { beginBrowserApproval } from '../modules/browser-full-control.mjs'

const ACTIVE_WORKBENCH = '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const DOWNLOAD_BUTTON = `${ACTIVE_WORKBENCH} [data-testid="workspace-browser-downloads-button"]`
const DOWNLOAD_PANEL = '[data-testid="workspace-browser-downloads-panel"]'

// Reuse the existing background tab and loopback fixture. No backend queries.
export async function verifyBrowserDocumentExports({
  control,
  run,
  target,
  downloadsPath,
  timeoutMs,
}) {
  const invalid = await run('browser_export_document', { ...target, format: 'pdf' }, true)
  assert.equal(invalid.error.code, 'workspace_document_required')
  const request = { ...target, format: 'srt', language: 'en' }
  const decline = '[data-testid="browser-agent-approval-reject-button"]'
  const approve = '[data-testid="browser-agent-approval-approve-button"]'
  const rejection = await beginBrowserApproval(
    control,
    () => run('browser_export_subtitles', request, true),
    decline,
    timeoutMs
  )
  await control.command('click', decline + '[data-approval-id="' + rejection.approvalId + '"]')
  assert.equal((await rejection.result()).error.code, 'approval_rejected')
  const fresh = approve + ':not([data-approval-id="' + rejection.approvalId + '"])'
  const approval = await beginBrowserApproval(
    control,
    () => run('browser_export_subtitles', request),
    fresh,
    timeoutMs
  )
  await control.command('waitFor', '[data-testid="browser-agent-approval-notice"]', {
    text: 'SRT',
    timeoutMs,
  })
  await control.command('click', approve + '[data-approval-id="' + approval.approvalId + '"]')
  const receipt = await approval.result()
  assert.equal(receipt.kind, 'browser.download')
  assert.equal(receipt.cueCount, 1)
  assert.equal(receipt.language, 'en')
  assert.equal(receipt.estimatedEndTimes, false)
  assert.equal(dirname(resolve(receipt.path)), resolve(downloadsPath))
  const content = await readFile(receipt.path, 'utf8')
  assert.equal(content, '1\n00:00:00,125 --> 00:00:01,750\nField notes\n\n')
  assert.equal(receipt.bytes, Buffer.byteLength(content))

  // Remove the exported subtitle record and file so subsequent download policy checks start empty.
  const visible = { visible: true, timeoutMs }
  await control.command('click', DOWNLOAD_BUTTON)
  await control.command(
    'waitFor',
    `${DOWNLOAD_PANEL} [data-testid="workspace-browser-download-item"]`,
    {
      ...visible,
      text: basename(receipt.path),
    }
  )
  await control.command(
    'click',
    `${DOWNLOAD_PANEL} [data-testid="workspace-browser-download-more-button"]`
  )
  await control.command(
    'clickWhenEnabled',
    '[data-testid="workspace-browser-download-remove-record"]',
    visible
  )
  await control.command('waitFor', `${DOWNLOAD_PANEL} [role="status"]`, visible)
  await control.command(
    'click',
    `${DOWNLOAD_PANEL} [data-testid="workspace-browser-downloads-close"]`
  )
  await control.command('waitFor', DOWNLOAD_PANEL, { visible: false, timeoutMs })
  await rm(receipt.path, { force: true })
}
