import assert from 'node:assert/strict'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { storyUntil } from './stand-in-source-story-evidence.mjs'

const FILENAME = 'stand-in-utf8-preview.txt'
const FIRST_LINE = '我的助理 UTF-8 纯文本附件预览验证'
const SECOND_LINE = '多字节字符与符号：中文、日本語、✓ — 2026'
const EXPECTED_CONTENT = `${FIRST_LINE}\n${SECOND_LINE}\n`

/** Verify real UTF-8 text attachment preview, download, close, and remove/re-add in My Assistant. */
export async function verifyStandInUtf8AttachmentPreview(
  control,
  { chatSelector, downloadsPath, resultDir, uiTimeoutMs }
) {
  assert.ok(
    downloadsPath,
    'Stand-in attachment preview verification requires a downloads directory'
  )
  const sourcePath = join(resultDir, FILENAME)
  await writeFile(sourcePath, EXPECTED_CONTENT, 'utf8')

  const editor = `${chatSelector} [data-testid="chat-message-input"][contenteditable="true"]`
  const badge = `${chatSelector} [data-testid="attachment-badge"]`
  const uploadingBadge = `${chatSelector} [data-testid="uploading-attachment-badge"]`
  const previewTrigger = `${badge} [data-testid="attachment-document-preview-button"]`
  const removeButton = `${badge} [data-testid="remove-attachment-button"]`
  const attachmentErrorBadge = `${chatSelector} [data-testid="attachment-error-badge"]`
  const dialog = '[data-testid="attachment-preview-dialog"]'
  const downloadButton = '[data-testid="attachment-preview-dialog-download"]'
  const closeButton = '[data-testid="attachment-preview-dialog-close"]'
  const downloadError = '[data-testid="attachment-preview-dialog-download-error"]'
  const previewError = '[data-testid="workspace-file-preview-error"]'

  const attachRealFile = async () => {
    await control.command('waitFor', editor, { visible: true, timeoutMs: uiTimeoutMs })
    await control.command('dropPaths', editor, {
      value: JSON.stringify([
        {
          uri: pathToFileURL(sourcePath).href,
          name: FILENAME,
          mimeType: 'text/plain',
        },
      ]),
    })
    await control.command('waitFor', badge, {
      text: FILENAME,
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', uploadingBadge, {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
    assert.equal(
      Number(await control.command('getElementCount', attachmentErrorBadge)),
      0,
      'Attaching a real UTF-8 text file in My Assistant must not report an attachment error'
    )
  }

  const openAndVerifyPreview = async () => {
    await control.command('clickWhenEnabled', previewTrigger, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', dialog, { visible: true, timeoutMs: uiTimeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', 'body[data-wework-file-preview-open]')),
      1,
      'Opening the My Assistant attachment preview dialog must set the body preview flag'
    )
    assert.equal(
      Number(await control.command('getElementCount', attachmentErrorBadge)),
      0,
      'Opening a UTF-8 text attachment in My Assistant must not display a preview error badge'
    )
    await control.command('waitFor', '[data-code]', {
      target: dialog,
      text: FIRST_LINE,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', '[data-code]', {
      target: dialog,
      text: SECOND_LINE,
      timeoutMs: uiTimeoutMs,
    })
    assert.equal(
      Number(await control.command('getElementCount', previewError)),
      0,
      'The My Assistant UTF-8 text attachment preview must not render a preview error'
    )
  }

  const closePreview = async () => {
    await control.command('clickWhenEnabled', closeButton, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', dialog, { visible: false, timeoutMs: uiTimeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', 'body[data-wework-file-preview-open]')),
      0,
      'Closing the My Assistant attachment preview dialog must clear the body preview flag'
    )
  }

  const removeAttachment = async () => {
    await control.command('hover', badge)
    await control.command('clickWhenEnabled', removeButton, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', badge, { visible: false, timeoutMs: uiTimeoutMs })
  }

  await attachRealFile()
  await openAndVerifyPreview()

  const beforeDownloads = new Set(await readdir(downloadsPath))
  await control.command('clickWhenEnabled', downloadButton, {
    visible: true,
    timeoutMs: uiTimeoutMs,
  })
  const downloaded = await storyUntil(
    async () => {
      const entries = await readdir(downloadsPath)
      const added = entries.find(
        entry =>
          !beforeDownloads.has(entry) &&
          entry === FILENAME &&
          !entry.endsWith('.crdownload') &&
          !entry.endsWith('.tmp')
      )
      if (!added) return null
      const fullPath = join(downloadsPath, added)
      try {
        const content = await readFile(fullPath, 'utf8')
        return content === EXPECTED_CONTENT ? { path: fullPath, content } : null
      } catch {
        return null
      }
    },
    Boolean,
    uiTimeoutMs,
    'Downloading the previewed UTF-8 attachment must save exact UTF-8 bytes to Downloads'
  )
  assert.equal(downloaded.content, EXPECTED_CONTENT)
  assert.equal(
    Number(await control.command('getElementCount', downloadError)),
    0,
    'Downloading the previewed UTF-8 attachment must not display a download error'
  )

  await closePreview()
  await removeAttachment()

  // Re-adding the same file must preview cleanly again after removal.
  await attachRealFile()
  await openAndVerifyPreview()
  await closePreview()
  await removeAttachment()
}
