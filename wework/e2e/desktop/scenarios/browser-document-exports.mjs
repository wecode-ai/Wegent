import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { beginBrowserApproval } from '../modules/browser-full-control.mjs'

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
}
