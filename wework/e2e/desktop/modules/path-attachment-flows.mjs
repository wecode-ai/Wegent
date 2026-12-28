import { open } from 'node:fs/promises'
import { waitForElementWidth, waitForSnapshot } from './conversation-layout.mjs'
import { clickWithNativeMouse } from './issue-conversation-drawers.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'
import { waitForTerminalOutput } from './terminal-compatibility-flows.mjs'

import {
  ACTIVE_WORKBENCH_SELECTOR,
  CHECKPOINT_TASK_COMPLETION_TEXT,
  CHECKPOINT_TASK_PROMPT,
  COMPLETION_TEXT,
  COMPOSER_READY_STABILITY_MS,
  DEFAULT_STEP_TIMEOUT_MS,
  DROPPED_PATH_COMPLETION_TEXT,
  DROPPED_PATH_FILE_NAME,
  DROPPED_PATH_FOLDER_NAME,
  IMAGE_ARTIFACT_BASE64,
  MODEL_REQUEST_TIMEOUT_MS,
  PASTED_PATH_COMPLETION_TEXT,
  PASTED_PATH_FILE_NAME,
  PASTED_PATH_FOLDER_NAME,
  PASTED_ZIP_BASE64,
  PASTED_ZIP_COMPLETION_TEXT,
  PASTED_ZIP_FILENAME,
  SIDE_CHAT_COMPLETION_TEXT,
  SIDE_CHAT_FILENAME,
  SIDE_CHAT_GUIDANCE_FOLLOW_UP,
  SIDE_CHAT_GUIDANCE_INITIAL,
  SIDE_CHAT_PROMPT,
  SIDE_CHAT_QUEUE_FOLLOW_UP,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  join,
  mkdir,
  pathToFileURL,
  resultDir,
  selectE2EModel,
  withTimeout,
  writeFile,
} from './shared.mjs'

import { captureVerificationScreenshot, waitForWorkbenchDebugState } from './workspace-flows.mjs'

const TERMINAL_DRAG_TEXT = 'WEWORK_TERMINAL_DRAG_E2E'
const SELECTED_TEXT_FILE_NAME = 'selected-text-drag.ts'
const SELECTED_TEXT_CODE = '    export const selectedTextDrag = true  '
const SELECTED_TEXT_FILE_CONTENT = `${SELECTED_TEXT_CODE}\n`
const MARKUP_INSTRUCTIONS = 'Compare the highlighted regions before editing'
const ORIGINAL_IMAGE_BYTES = Buffer.from(IMAGE_ARTIFACT_BASE64, 'base64')
const PNG_SIGNATURE_HEX = '89504e470d0a1a0a'
const ORIGINAL_IMAGE_SIZE = {
  width: ORIGINAL_IMAGE_BYTES.readUInt32BE(16),
  height: ORIGINAL_IMAGE_BYTES.readUInt32BE(20),
}

function lastUserMessageParts(body) {
  const turn = body.input?.findLast?.(item => item.role === 'user')
  return Array.isArray(turn?.content) ? turn.content : []
}

function readModelImages(body, label) {
  const images = lastUserMessageParts(body).filter(part => part.type === 'input_image')
  assert.ok(images.length > 0, `${label}: the model request did not contain an image`)
  const prefix = 'data:image/png;base64,'
  return images.map(image => {
    const dataUrl = image.image_url ?? ''
    assert.ok(dataUrl.startsWith(prefix), `${label}: the image was not forwarded as PNG data`)
    const bytes = Buffer.from(dataUrl.slice(prefix.length), 'base64')
    assert.equal(
      bytes.subarray(0, 8).toString('hex'),
      PNG_SIGNATURE_HEX,
      `${label}: the forwarded image is not a PNG`
    )
    return { bytes, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  })
}

function readSingleModelImage(body, label) {
  const images = readModelImages(body, label)
  assert.equal(images.length, 1, `${label}: the model request must contain exactly one image`)
  return images[0]
}

async function waitForSystemDragPanelVisibility(control, expected, message) {
  const expectedValue = String(expected)
  const startedAt = Date.now()
  let lastValue = ''
  while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
    lastValue = await control.command('getSystemDragPanelVisibility', 'body')
    if (lastValue === expectedValue) return
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error(`${message}: observed=${lastValue}`)
}

async function verifyComposerEditorScroll({ composerSelector, control }) {
  const scrollSelector =
    '[data-testid="project-chat-composer-content"] [data-composer-scroll-container]'
  const cardSelector = '[data-testid="attachment-badge"]'
  const table = '| test-a | test-b |\n| --- | --- |\n| one | two |'
  const draft =
    table + '\n' + Array.from({ length: 60 }, (_, index) => 'test line ' + index).join('\n')
  await control.command('fill', composerSelector, { value: draft })
  await control.command('scrollToRatioAsUser', scrollSelector, { value: '0' })
  const metrics = async selector =>
    JSON.parse(await control.command('getElementMetrics', selector))[0]
  const top = await metrics(scrollSelector)
  const cardAtTop = await metrics(cardSelector)
  const tableAtTop = await metrics(composerSelector + ' table')
  const toolbarAtTop = await metrics('[data-testid="send-message-button"]')
  assert.ok(top.scrollHeight > top.clientHeight, 'The editor viewport must scroll for long drafts')
  assert.ok(cardAtTop.bottom <= top.top, 'The attachment must remain above the editor viewport')
  assert.ok(
    tableAtTop.top >= cardAtTop.bottom,
    'The attachment must not overlap the first table row'
  )
  assert.ok(tableAtTop.top >= top.top, 'Scrolling to the top must reveal the table header')
  await control.command('scrollToRatioAsUser', scrollSelector, { value: '1' })
  const bottom = await metrics(scrollSelector)
  const cardAtBottom = await metrics(cardSelector)
  const editor = await metrics(composerSelector)
  const toolbarAtBottom = await metrics('[data-testid="send-message-button"]')
  assert.ok(bottom.scrollTop > 0, 'The editor viewport did not scroll')
  assert.ok(
    Math.abs(cardAtTop.top - cardAtBottom.top) < 1,
    'Editor scrolling must not move attachments'
  )
  assert.equal(editor.scrollTop, 0, 'The editor must not have a separate vertical scroll position')
  assert.ok(
    editor.scrollHeight <= editor.clientHeight + 1,
    'The editor must grow with its full document'
  )
  assert.ok(
    Math.abs(toolbarAtBottom.top - toolbarAtTop.top) < 1,
    'Scrolling content moved the send toolbar'
  )
  await control.command('scrollToRatioAsUser', scrollSelector, { value: '0' })
  await control.command('fill', composerSelector, { value: '@' })
  await control.command('press', composerSelector, { key: 'ArrowDown' })
  await control.command('waitFor', '[data-testid="local-skill-autocomplete"]')
  const viewport = await metrics(scrollSelector)
  const popupSelector = '[data-testid="composer-autocomplete-popup"]'
  await waitForElementWidth(
    control,
    popupSelector,
    width => Math.abs(width - viewport.width) <= 1,
    `The autocomplete popup matching the editor width (${viewport.width}px)`
  )
  assert.equal(
    await control.command('getComputedStyleValue', popupSelector, { value: 'overflow-y' }),
    'auto',
    'The autocomplete popup must remain scrollable'
  )
  assert.equal(
    await control.command('getComputedStyleValue', '[data-testid="local-skill-autocomplete"]', {
      value: 'overflow-y',
    }),
    'visible',
    'The mention list must not provide a second scrollbar'
  )
  const popup = await metrics(popupSelector)
  assert.ok(
    popup.bottom <= viewport.top,
    `The autocomplete menu must open outside the clipped content: ${popup.bottom} vs ${viewport.top}`
  )
  await control.command('press', composerSelector, { key: 'Escape' })
  await control.command('waitFor', popupSelector, {
    visible: false,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(await control.command('getValue', composerSelector), '@')
  await control.command('pasteText', composerSelector, { value: ' draft' })
  assert.equal(await control.command('getValue', composerSelector), '@ draft')
  await control.command('fill', composerSelector, { value: '' })
}

async function verifyPastedZipAttachment({ composerSelector, control, prepareConversation }) {
  control.setScenario('pasted_zip_attachment')
  await control.command('snapshot', 'body')
  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, { timeoutMs: WORKBENCH_READY_TIMEOUT_MS })
  await prepareConversation?.()
  const shortPaste = 'test\n'.repeat(999)
  await control.command('pasteText', composerSelector, { value: shortPaste })
  assert.equal(await control.command('getValue', composerSelector), shortPaste)
  assert.equal(
    JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR)).testIds.includes(
      'attachment-badge'
    ),
    false
  )
  await control.command('fill', composerSelector, { value: '' })
  const oversizedPaste = 'test '.repeat(5001)
  await control.command('pasteText', composerSelector, { value: oversizedPaste })
  const textPreviewTrigger = '[data-testid="attachment-text-open-button"]'
  await control.command('waitFor', textPreviewTrigger, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await control.command('getComputedStyleValue', textPreviewTrigger, {
      value: 'background-color',
    }),
    'rgba(0, 0, 0, 0)',
    'The preview button must leave the pasted text visible'
  )
  assert.equal(
    JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR)).testIds.includes(
      'show-text-attachment-button'
    ),
    false,
    'Pastes over 25000 characters must remain attachments'
  )
  await control.command('click', '[data-testid="remove-attachment-button"]')
  const longPaste = 'test\n'.repeat(1000)
  await control.command('pasteText', composerSelector, { value: longPaste })
  await control.command('waitFor', '[data-testid="attachment-text-preview"]', {
    text: 'test',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(await control.command('getValue', composerSelector), '')
  await control.command('pasteFile', composerSelector, {
    filename: PASTED_ZIP_FILENAME,
    mimeType: 'application/zip',
    value: PASTED_ZIP_BASE64,
  })
  await control.command('waitFor', '[data-testid="attachment-badge"]', {
    text: PASTED_ZIP_FILENAME,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const [fileTile, pastedTextCard] = JSON.parse(
    await control.command('getElementMetrics', '[data-testid="attachment-badge"]')
  )
  const [preview] = JSON.parse(
    await control.command('getElementMetrics', '[data-testid="attachment-document-icon"]')
  )
  assert.deepEqual(
    { width: fileTile.width, height: fileTile.height, previewHeight: preview.height },
    { width: 160, height: 122, previewHeight: 90 },
    'The composer file tile must keep its preview and filename footer dimensions'
  )
  assert.equal(
    await control.command(
      'getText',
      `[data-testid="attachment-badge-list"] > [data-testid="attachment-badge"]:first-child [data-tooltip-label=${JSON.stringify(PASTED_ZIP_FILENAME)}]`
    ),
    PASTED_ZIP_FILENAME,
    'A file added after pasted text must appear before the pasted-text card'
  )
  assert.ok(pastedTextCard, 'The pasted-text card disappeared when adding a file')
  assert.ok(
    Math.abs(fileTile.bottom - pastedTextCard.bottom) < 1,
    'Mixed attachment cards must align at the bottom'
  )
  await control.command('click', '[data-testid="show-text-attachment-button"]')
  assert.equal(await control.command('getValue', composerSelector), longPaste)
  assert.equal(
    JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR)).testIds.includes(
      'attachment-text-preview'
    ),
    false
  )
  await control.command('pasteFile', composerSelector, {
    filename: 'test-image.png',
    mimeType: 'image/png',
    value: IMAGE_ARTIFACT_BASE64,
  })
  await control.command('waitFor', '[data-testid="attachment-image-preview-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const imageTileSelector =
    '[data-testid="attachment-badge"]:has([data-testid="attachment-image-preview-button"])'
  const [imageTile] = JSON.parse(await control.command('getElementMetrics', imageTileSelector))
  assert.deepEqual(
    { width: imageTile.width, height: imageTile.height },
    { width: fileTile.width, height: fileTile.height },
    'Image and document composer tiles must use the same dimensions'
  )
  await control.command('click', '[data-testid="attachment-image-preview-button"]')
  await control.command('waitFor', '[data-testid="attachment-image-lightbox"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  for (const tool of ['markup', 'comment', 'background', 'erase', 'resize']) {
    await control.command('waitFor', `[data-testid="attachment-image-tool-${tool}"]`, {
      visible: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }
  await control.command('click', '[data-testid="attachment-image-tool-markup"]')
  await control.command('waitFor', '[data-testid="attachment-image-markup-shapes"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('select', '[data-testid="attachment-image-markup-shapes"]', {
    value: 'rectangle',
  })
  await control.command('waitFor', '[data-testid="attachment-image-edit-surface"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="attachment-image-edit-cancel"]')
  await control.command('click', '[data-testid="attachment-image-tool-erase"]')
  await control.command('waitFor', '[data-testid="attachment-image-edit-surface"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="attachment-image-edit-cancel"]')
  await control.command('click', '[data-testid="attachment-image-lightbox-close"]')
  await verifyComposerEditorScroll({ composerSelector, control })
  await control.command('hover', imageTileSelector)
  await control.command('click', `${imageTileSelector} [data-testid="remove-attachment-button"]`)
  await control.command('fill', composerSelector, { value: '' })
  await control.command('clickWhenEnabled', '[data-testid="send-message-button"]', {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.awaitScenarioRequestCount('pasted_zip_attachment', 1)
  await control.command('waitFor', '[data-testid="message-document-attachment"]', {
    text: PASTED_ZIP_FILENAME,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: PASTED_ZIP_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'pasted-zip-attachment.png')
  await verifyImageEditSubmissions(control, composerSelector)
  await verifyDrawingAttachmentEdits(control, composerSelector)
}

async function verifyDrawingAttachmentEdits(control, composerSelector) {
  const dialog = '[data-testid="drawing-attachment-dialog"]'
  const canvas = '[data-testid="drawing-canvas"] canvas.interactive'
  const confirm = '[data-testid="drawing-confirm-button"]'
  const readyToSave = `${confirm}:enabled`
  const thumbnail = '[data-testid="attachment-image-preview-button"]'
  const draw = () => clickWithNativeMouse(control, canvas, DEFAULT_STEP_TIMEOUT_MS)

  const reopenDrawing = async selector => {
    await control.command('clickWhenEnabled', selector)
    await control.command('clickWhenEnabled', '[data-testid="attachment-image-edit-drawing"]')
    await control.command('waitFor', readyToSave, { visible: true })
  }

  await control.command('pasteFile', composerSelector, {
    filename: 'plain-image.excalidraw.png',
    mimeType: 'image/png',
    value: IMAGE_ARTIFACT_BASE64,
  })
  await control.command('clickWhenEnabled', thumbnail)
  await control.command('waitFor', '[data-testid="attachment-image-lightbox-image"]', {
    visible: true,
  })
  await control.command('click', '[data-testid="attachment-image-lightbox-close"]')
  await control.command('click', '[data-testid="remove-attachment-button"]')
  await control.command('waitFor', thumbnail, { visible: false })

  await control.command('click', '[data-testid="add-context-button"]')
  assert.match(
    await control.command('getText', '[data-testid="draw-attachment-button"]'),
    /绘制草图|Sketch an idea/
  )
  await control.command('click', '[data-testid="draw-attachment-button"]')
  await control.command('waitFor', canvas, { visible: true })
  await draw()
  await control.command('clickWhenEnabled', confirm)
  await control.command('waitFor', dialog, { visible: false })
  await control.command('waitFor', thumbnail, { visible: true })
  await reopenDrawing(thumbnail)

  // The restored stroke must be selectable as a drawing element.
  await control.command('press', canvas, {
    key: process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
  })
  await control.command('press', canvas, { key: 'Backspace' })
  await control.command('waitFor', `${confirm}:disabled`, { visible: true })
  await control.command('press', canvas, { key: 'p' })
  await draw()
  await control.command('clickWhenEnabled', confirm)
  await control.command('waitFor', dialog, { visible: false })
  await control.command('waitFor', thumbnail, { visible: true })
  assert.equal(await control.command('getElementCount', thumbnail), '1')

  await reopenDrawing(thumbnail)
  await control.command('click', '[data-testid="drawing-cancel-button"]')
  await control.command('waitFor', dialog, { visible: false })
  control.setScenario('checkpoint_task')
  await control.command('fill', composerSelector, { value: CHECKPOINT_TASK_PROMPT })
  const modelRequest = control.awaitNextScenarioRequest('checkpoint_task', MODEL_REQUEST_TIMEOUT_MS)
  await control.command('clickWhenEnabled', '[data-testid="send-message-button"]')
  readSingleModelImage((await modelRequest).body, 'Sent drawing')
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: CHECKPOINT_TASK_COMPLETION_TEXT,
  })
  await control.command('waitFor', thumbnail, { visible: false })

  const sentDrawing =
    '[data-testid="message-image-preview-button"]:has(img[alt$=".excalidraw.png"])'
  const { pane } = JSON.parse(
    await control.command('getWorkbenchDebugSnapshot', 'body', { value: 'state-only' })
  )
  const { deviceId, taskId } = pane.currentRuntimeTask
  const readUserMessages = async () => {
    const messages = JSON.parse(
      await control.command('getRuntimeConversationMessages', 'body', {
        value: JSON.stringify({ deviceId, taskId }),
      })
    )
    return messages.filter(message => message.role === 'user')
  }
  const beforeInsertion = await readUserMessages()
  assert.ok(
    beforeInsertion.some(message => message.content.includes(CHECKPOINT_TASK_PROMPT)),
    'The sent drawing must already be in the conversation'
  )
  await control.command('fill', composerSelector, { value: 'Keep this unsent text' })
  await reopenDrawing(sentDrawing)
  await control.command('press', canvas, { key: 'p' })
  await draw()
  await control.command('clickWhenEnabled', confirm)
  await control.command('waitFor', dialog, { visible: false })
  await control.command('waitFor', thumbnail, { visible: true })
  assert.equal(await control.command('getElementCount', sentDrawing), '1')
  assert.deepEqual(
    (await readUserMessages()).map(message => message.id),
    beforeInsertion.map(message => message.id),
    'Adding a drawing copy to the draft must not add or remove user messages'
  )
  assert.equal(await control.command('getValue', composerSelector), 'Keep this unsent text')
  await reopenDrawing(thumbnail)
  await control.command('click', '[data-testid="drawing-cancel-button"]')
  await control.command('waitFor', dialog, { visible: false })
  await control.command('click', '[data-testid="remove-attachment-button"]')
  await control.command('waitFor', thumbnail, { visible: false })
  await control.command('fill', composerSelector, { value: '' })
}

async function verifyImageEditSubmissions(control, composerSelector) {
  const draft = 'Preserve this unsent image-edit draft'
  control.setScenario('image_preview_resize')
  await control.command('fill', composerSelector, { value: draft })
  await control.command('pasteFile', composerSelector, {
    filename: 'test-image.png',
    mimeType: 'image/png',
    value: IMAGE_ARTIFACT_BASE64,
  })
  const thumbnail = '[data-testid="attachment-image-preview-button"]'
  await control.command('waitFor', thumbnail, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await control.command('click', thumbnail)
  await control.command('click', '[data-testid="attachment-image-tool-resize"]')
  await control.command('click', '[data-testid="attachment-image-resize-16:9"]')
  const resizeRequest = await control.awaitScenarioRequestCount('image_preview_resize', 1)
  assert.equal(
    readSingleModelImage(resizeRequest.body, 'Image resize control').bytes.equals(
      ORIGINAL_IMAGE_BYTES
    ),
    true,
    'The image model request must forward the original attachment bytes unchanged'
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: 'Image resize received',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(await control.command('getValue', composerSelector), draft)
  await control.command('waitFor', thumbnail, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  control.setScenario('image_erase')
  const eraseRequest = control.awaitNextScenarioRequest('image_erase', MODEL_REQUEST_TIMEOUT_MS)
  await control.command('click', thumbnail)
  await control.command('click', '[data-testid="attachment-image-tool-erase"]')
  await control.command('waitFor', '[data-testid="attachment-image-edit-surface"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('dragBy', '[data-testid="attachment-image-edit-surface"]', {
    value: JSON.stringify({ x: 24, y: 12 }),
  })
  await control.command('waitFor', '[data-testid="attachment-image-edit-undo"]', {
    enabled: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', '[data-testid="attachment-image-edit-send"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const eraseImages = readModelImages((await eraseRequest).body, 'Image erase')
  assert.equal(eraseImages.length, 2, 'Image erase must forward the original and selection mask')
  assert.equal(
    eraseImages[0].bytes.equals(ORIGINAL_IMAGE_BYTES),
    true,
    'Image erase must forward the original image unchanged'
  )
  assert.equal(
    eraseImages[1].bytes.equals(ORIGINAL_IMAGE_BYTES),
    false,
    'Image erase must forward a generated selection mask'
  )
  assert.deepEqual(
    eraseImages.map(image => ({ width: image.width, height: image.height })),
    [ORIGINAL_IMAGE_SIZE, ORIGINAL_IMAGE_SIZE],
    'Image erase must preserve both source dimensions'
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: 'Image erase received',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(await control.command('getValue', composerSelector), draft)
  await control.command('waitFor', thumbnail, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await control.command('click', thumbnail)
  await control.command('click', '[data-testid="attachment-image-open-in-panel"]')
  await control.command('waitFor', '[data-testid="composer-attachment-preview-panel"]', {
    text: 'test-image.png',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  control.setScenario('image_preview_comment')
  const panel = '[data-testid="attachment-image-side-viewer"]'
  const commentTool = `${panel} [data-testid="attachment-image-tool-comment"]`
  await control.command('waitFor', commentTool, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', commentTool)
  await control.command('waitFor', `${panel} button[data-testid="attachment-image-edit-surface"]`, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', `${panel} button[data-testid="attachment-image-edit-surface"]`)
  await control.command('waitFor', `${panel} [data-testid="attachment-image-comment-draft-pin"]`, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('fill', `${panel} [data-testid="attachment-image-comment-input"]`, {
    value: 'Inspect this area',
  })
  await control.command('click', `${panel} [data-testid="attachment-image-comment-save"]`)
  await control.command('waitFor', `${panel} [data-testid="attachment-image-comment-pin"]`, {
    text: '1',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await control.command('getValue', composerSelector),
    draft,
    'Saving an image comment must leave the conversation draft untouched'
  )
  const commentRequest = control.awaitNextScenarioRequest(
    'image_preview_comment',
    MODEL_REQUEST_TIMEOUT_MS
  )
  await control.command('click', `${panel} [data-testid="attachment-image-edit-send"]`)
  await commentRequest
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: 'Image comment received',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const transcriptText = await control.command('waitFor', '[data-testid="user-message-content"]', {
    text: 'Inspect this area',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.match(
    transcriptText,
    /[(（]x[:：]\s*50%[,，]\s*y[:：]\s*50%[)）]\s*Inspect this area/,
    'The user message did not display the saved image comment with its coordinates'
  )
  assert.equal(await control.command('getValue', composerSelector), draft)
  await control.command('waitFor', panel, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', commentTool, {
    visible: false,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="right-workspace-file-tab-close-button"]')
  await control.command('waitFor', thumbnail, {
    visible: false,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('pasteFile', composerSelector, {
    filename: 'test-image.png',
    mimeType: 'image/png',
    value: IMAGE_ARTIFACT_BASE64,
  })
  await control.command('waitFor', thumbnail, { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await verifyComposerMarkupSave(control, composerSelector, draft)
}

async function verifyComposerMarkupSave(control, composerSelector, draft) {
  const thumbnail = '[data-testid="attachment-image-preview-button"]'
  const viewer = '[data-testid="attachment-image-lightbox"]'
  const markupSave = '[data-testid="attachment-image-edit-save"]'
  const userMessages = '[data-testid="user-message-content"]'
  const beforeSave = await control.command('getElementCount', userMessages)
  control.setScenario('image_preview_markup_save')
  await control.command('click', thumbnail)
  await control.command('click', '[data-testid="attachment-image-tool-markup"]')
  await control.command('click', '[data-testid="attachment-image-markup-pen"]')
  await control.command('dragBy', '[data-testid="attachment-image-edit-surface"]', {
    value: JSON.stringify({ x: 32, y: 18 }),
  })
  await control.command('waitFor', '[data-testid="attachment-image-edit-undo"]', {
    enabled: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="attachment-image-markup-text"]')
  await control.command('dragBy', '[data-testid="attachment-image-edit-surface"]', {
    value: JSON.stringify({ x: 0, y: 0 }),
  })
  await control.command('fill', '[data-testid="attachment-image-markup-text-input"]', {
    value: 'Focus here',
  })
  await control.command('click', '[data-testid="attachment-image-markup-save-text"]')
  await control.command('waitFor', '[data-testid="attachment-image-edit-surface"]', {
    text: 'Focus here',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await control.command(
      'getElementCount',
      '[data-testid="attachment-image-markup-instructions"]'
    ),
    '0'
  )
  await control.command('click', '[data-testid="attachment-image-markup-comment"]')
  await control.command('waitFor', 'button[data-testid="attachment-image-edit-surface"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', 'button[data-testid="attachment-image-edit-surface"]')
  await control.command('fill', '[data-testid="attachment-image-comment-input"]', {
    value: 'Review the saved mark',
  })
  await control.command('click', '[data-testid="attachment-image-comment-save"]')
  await control.command('waitFor', '[data-testid="attachment-image-comment-pin"]', {
    text: '1',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(await control.command('getValue', composerSelector), draft)
  assert.equal(await control.command('getElementCount', userMessages), beforeSave)
  await control.command('click', markupSave)
  await control.command('waitFor', viewer, { visible: false, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await control.command('waitFor', thumbnail, { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await control.command('click', thumbnail)
  await control.command('click', '[data-testid="attachment-image-open-in-panel"]')
  const panel = '[data-testid="attachment-image-side-viewer"]'
  const panelMarkupTool = `${panel} [data-testid="attachment-image-tool-markup"]`
  await control.command('waitFor', panelMarkupTool, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', panelMarkupTool)
  await control.command('click', `${panel} [data-testid="attachment-image-markup-comment"]`)
  await control.command('waitFor', `${panel} button[data-testid="attachment-image-edit-surface"]`, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', `${panel} button[data-testid="attachment-image-edit-surface"]`)
  await control.command('fill', `${panel} [data-testid="attachment-image-comment-input"]`, {
    value: 'Review the mark saved in Files',
  })
  await control.command('click', `${panel} ${markupSave}`)
  await control.command('waitFor', panelMarkupTool, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="right-workspace-file-tab-close-button"]')
  assert.equal(await control.command('getElementCount', thumbnail), '1')
  assert.equal(await control.command('getElementCount', userMessages), beforeSave)
  assert.equal(await control.command('getValue', composerSelector), draft)
  await control.command('clickWhenEnabled', '[data-testid="send-message-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const savedMarkupRequest = await control.awaitScenarioRequestCount('image_preview_markup_save', 1)
  const savedMarkupImage = readSingleModelImage(savedMarkupRequest.body, 'Saved markup')
  assert.equal(
    savedMarkupImage.bytes.equals(ORIGINAL_IMAGE_BYTES),
    false,
    'Saving markup must replace the draft attachment with edited image bytes'
  )
  assert.deepEqual(
    { width: savedMarkupImage.width, height: savedMarkupImage.height },
    ORIGINAL_IMAGE_SIZE,
    'Saving markup must preserve the draft attachment dimensions'
  )
  await control.command('waitFor', userMessages, {
    text: 'Review the saved mark',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: 'Saved markup received',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

async function verifyMarkupInstructionsSubmission(control, sideChatSelector) {
  const messageImage = `${sideChatSelector} [data-testid="message-image-preview-button"]`
  const chatScroll = `${sideChatSelector} [data-testid="right-workspace-chat-scroll-area"]`
  control.setScenario('image_preview_markup_instructions')
  await control.command('scrollToRatioAsUser', chatScroll, { value: '0' })
  await control.command('waitFor', messageImage, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', messageImage)
  await control.command('click', '[data-testid="attachment-image-tool-markup"]')
  await control.command('waitFor', '[data-testid="attachment-image-markup-instructions"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('fill', '[data-testid="attachment-image-markup-instructions"]', {
    value: MARKUP_INSTRUCTIONS,
  })
  const request = control.awaitNextScenarioRequest(
    'image_preview_markup_instructions',
    MODEL_REQUEST_TIMEOUT_MS
  )
  await control.command('clickWhenEnabled', '[data-testid="attachment-image-edit-send"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const instructionsRequest = await request
  await control.command('waitFor', `${sideChatSelector} [data-testid="message-assistant"]`, {
    text: 'Markup instructions received',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const modelText = lastUserMessageParts(instructionsRequest.body)
    .filter(part => part.type === 'input_text')
    .map(part => part.text)
    .join('\n')
  assert.ok(
    modelText.split('## My request for Codex:').at(-1)?.trim().startsWith(MARKUP_INSTRUCTIONS),
    'The instructions-only markup did not forward its instructions'
  )
  const sentImage = readSingleModelImage(instructionsRequest.body, 'Instructions-only markup')
  assert.deepEqual(
    { width: sentImage.width, height: sentImage.height },
    ORIGINAL_IMAGE_SIZE,
    'Instructions-only markup must forward the original image dimensions'
  )
}

async function verifySystemDragPanelLayout(control) {
  // On macOS the inactive panel needs an active owner to return focus after the popout closes.
  if (process.platform === 'darwin') await control.command('focusMainWindow', 'body')
  const panelWindow = 'system-drag-panel'
  const readyCount = control.readyCount
  await control.command('showSystemDragPanel', 'body')
  if (!control.controlClientsByWindow.has(panelWindow)) {
    const ready = await control.awaitReadyAfter(readyCount, DEFAULT_STEP_TIMEOUT_MS)
    assert.equal(ready.windowLabel, panelWindow)
  }
  const panel = { command: (...args) => control.commandForWindow(panelWindow, ...args) }
  await panel.command('waitFor', '[data-testid="system-drag-panel"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    visible: true,
  })
  const [metrics] = JSON.parse(
    await panel.command('getElementMetrics', '[data-testid="system-drag-panel"]')
  )
  assert.deepEqual(
    { height: metrics.height, width: metrics.width },
    { height: 60, width: 440 },
    'The system drag panel did not use the compact desktop dimensions'
  )
  const snapshot = JSON.parse(await panel.command('snapshot', '[data-testid="system-drag-panel"]'))
  assert.match(
    snapshot.text,
    /Create new chat|创建新对话/,
    'The system drag panel did not expose the new-chat destination'
  )
  assert.match(
    snapshot.text,
    /Temporary stash|临时暂存/,
    'The system drag panel did not expose the stash destination'
  )
  assert.ok(
    snapshot.testIds.includes('system-drag-close-button'),
    'The system drag panel did not expose a manual close button'
  )
  await captureVerificationScreenshot(
    panel,
    'system-drag-panel.png',
    '[data-testid="system-drag-panel"]'
  )
  await waitForSystemDragPanelVisibility(
    control,
    true,
    'The native system drag panel did not become visible for manual-close verification'
  )
  await panel.command('click', '[data-testid="system-drag-close-button"]', { visible: true })
  await waitForSystemDragPanelVisibility(
    control,
    false,
    'Clicking the system drag close button did not hide the native panel window'
  )
  await control.command('showSystemDragPanel', 'body')
  await waitForSystemDragPanelVisibility(
    control,
    true,
    'The native system drag panel did not reopen for Escape verification'
  )
  await panel.command('press', '[data-testid="system-drag-close-button"]', { key: 'Escape' })
  await waitForSystemDragPanelVisibility(
    control,
    false,
    'Pressing Escape did not hide the native system drag panel window'
  )
  await control.command('navigate', 'body', { value: '/' })
  await control.command('waitFor', '[data-testid="new-chat-button"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const popoutReadyCount = control.readyCount
  const draft = 'System drag Popout Window verification'
  const focusSnapshot = JSON.parse(
    await control.command('completeSystemDragDrop', 'body', {
      value: JSON.stringify({
        action: 'new-chat',
        text: draft,
        paths: [],
      }),
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
  )
  try {
    assert.equal(
      control.activeControlClientId,
      control.controlClientsByWindow.get('main'),
      'Registering the system-drag Popout Window changed the default control target'
    )
    assert.equal(
      focusSnapshot.mainFocused,
      false,
      'Completing a system drag incorrectly focused the main window'
    )
    assert.equal(
      focusSnapshot.popoutExists && focusSnapshot.popoutVisible,
      true,
      'Completing a system drag did not reveal the Popout Window'
    )
    if (!control.controlClientsByWindow.has('popout-window')) {
      const ready = await control.awaitReadyAfter(popoutReadyCount, WORKBENCH_READY_TIMEOUT_MS)
      assert.equal(ready.windowLabel, 'popout-window')
    }
    await control.commandForWindow(
      'popout-window',
      'waitFor',
      '[data-testid="chat-message-input"]',
      {
        visible: true,
        text: draft,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )
    if (process.platform === 'darwin') {
      const dataUrl = await control.command('capturePopoutWindow', 'body', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      const prefix = 'data:image/png;base64,'
      assert.ok(dataUrl.startsWith(prefix), 'System drag did not reveal a capturable Popout Window')
      const png = Buffer.from(dataUrl.slice(prefix.length), 'base64')
      assert.ok(png.length > 10_000, 'System drag revealed an empty Popout Window')
      await writeFile(join(resultDir, 'system-drag-popout-window.png'), png)
    }
  } finally {
    await control.command('dismissPopoutWindow', 'body')
  }
}

async function verifySentWorkspacePaths(control, folderName, fileName) {
  const token = folderName.replace(/[^a-zA-Z0-9_-]/g, '-')
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="sent-folder-token-${token}"]`,
    {
      text: folderName,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-text-attachment"]`,
    {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  const snapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.equal(
    snapshot.testIds.includes(`sent-file-token-${fileName.replace(/[^a-zA-Z0-9_-]/g, '-')}`),
    false,
    'An added file was serialized as an inline file mention'
  )
}

async function verifyPersistedWorkspacePaths(control, folderName, fileName, completionText) {
  await verifySentWorkspacePaths(control, folderName, fileName)
  const readyCount = control.readyCount
  await control.command('reloadMainWindow', 'body')
  await withTimeout(
    control.awaitReadyAfter(readyCount),
    WORKBENCH_READY_TIMEOUT_MS,
    'The path reference reload did not reconnect to the desktop controller'
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: completionText,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await verifySentWorkspacePaths(control, folderName, fileName)
}

function assertSourceAttachmentPath(control, scenario, sourcePath) {
  const requests = control.scenarioRequests.get(scenario) ?? []
  assert.equal(requests.length, 1, 'The source attachment did not send exactly one model request')
  const requestText = JSON.stringify(requests[0].body).replaceAll('\\\\', '/')
  assert.ok(
    requestText.includes(sourcePath.replaceAll('\\', '/')),
    'The local attachment was copied instead of referencing its source path'
  )
}

async function verifyPastedWorkspacePaths({ composerSelector, control, workspacePath }) {
  control.setScenario('pasted_workspace_paths')
  const folderPath = join(workspacePath, PASTED_PATH_FOLDER_NAME)
  const filePath = join(workspacePath, PASTED_PATH_FILE_NAME)
  await mkdir(folderPath, { recursive: true })
  await writeFile(join(folderPath, 'nested.txt'), 'nested path context\n')
  const largeFile = await open(filePath, 'w')
  try {
    await largeFile.write('# Pasted path context\n')
    await largeFile.truncate(100 * 1024 * 1024 + 1)
  } finally {
    await largeFile.close()
  }

  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, { timeoutMs: WORKBENCH_READY_TIMEOUT_MS })
  await control.command('pasteFile', composerSelector, {
    filename: 'test-preview.csv',
    mimeType: 'text/csv',
    value: Buffer.from('test,value\none,two\n').toString('base64'),
  })
  const documentPreviewTrigger = '[data-testid="attachment-document-preview-button"]'
  await control.command('waitFor', documentPreviewTrigger, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await control.command('getComputedStyleValue', documentPreviewTrigger, {
      value: 'background-color',
    }),
    'rgba(0, 0, 0, 0)',
    'The preview button must leave the pasted document icon and filename visible'
  )
  await control.command('fill', composerSelector, { value: 'test retained attachment draft' })
  await control.command('pasteFile', composerSelector, {
    filename: 'test-empty-file.txt',
    mimeType: 'text/plain',
    value: '',
  })
  await control.command('waitFor', '[data-testid="attachment-error-badge"]', {
    text: 'test-empty-file.txt',
  })
  await control.command('click', '[data-testid="dismiss-attachment-error-button"]')
  assert.equal(
    Number(await control.command('getElementCount', '[data-testid="attachment-error-badge"]')),
    0,
    'Dismissing a failed attachment retained its error'
  )
  assert.equal(
    await control.command('getValue', composerSelector),
    'test retained attachment draft'
  )
  assert.equal(
    Number(await control.command('getElementCount', '[data-testid="attachment-badge"]')),
    1,
    'Dismissing a failed attachment removed the valid attachment'
  )
  await control.command('fill', composerSelector, { value: '' })
  await control.command('click', documentPreviewTrigger)
  await control.command('waitFor', '[data-testid="composer-attachment-preview-panel"]', {
    text: 'test-preview.csv',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="workspace-binary-file-preview"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="right-workspace-file-tab-close-button"]')
  assert.equal(await control.command('getValue', composerSelector), '')
  await control.command('hover', '[data-testid="attachment-badge"]')
  await control.command('click', '[data-testid="remove-attachment-button"]')
  const transportGates = runtimeTransportGates(control)
  const finishGateId = 'attachment-finish-response-drop'
  await transportGates.arm({
    id: finishGateId,
    kind: 'response',
    name: 'attachment.finish',
    drop: true,
  })
  try {
    await control.command('pasteFile', composerSelector, {
      filename: 'test-large-generated.bin',
      mimeType: 'application/octet-stream',
      fileSize: 100 * 1024 * 1024 + 1,
      value: 'YQ==',
    })
    await waitForSnapshot(
      control,
      snapshot =>
        snapshot.text.includes('test-large-generated.bin') &&
        snapshot.testIds.includes('attachment-badge') &&
        !snapshot.testIds.includes('uploading-attachment-badge') &&
        !snapshot.testIds.includes('attachment-error-badge'),
      'A generated local attachment above 100 MiB did not recover after its finish response was dropped',
      // The host negotiates 2 MiB chunks, so this file stages in 51
      // renderer-to-host round trips. Four parallel checkpoints can starve the
      // renderer; the measured worst case is ~26s, so keep a wide margin.
      120_000,
      ACTIVE_WORKBENCH_SELECTOR
    )
    const droppedFinish = await transportGates.wait(finishGateId)
    assert.equal(droppedFinish.dropped, true, 'The real attachment finish response was not dropped')
    assert.equal(
      droppedFinish.deliveries,
      0,
      'The dropped attachment finish response was delivered'
    )
    assert.match(
      droppedFinish.value.result,
      /test-large-generated\.bin$/,
      'The dropped response did not contain the completed host attachment path'
    )
    await transportGates.save(resultDir, 'attachment-finish-response-recovery.json', [finishGateId])
  } finally {
    await transportGates.reset()
  }
  await control.command('hover', '[data-testid="attachment-badge"]')
  await control.command('click', '[data-testid="remove-attachment-button"]')
  await control.command('pastePaths', composerSelector, {
    // Transferring a real file above the cloud limit reads it through bounded host chunks.
    timeoutMs: 60_000,
    value: JSON.stringify([
      {
        uri: pathToFileURL(folderPath).href,
        name: PASTED_PATH_FOLDER_NAME,
        isDirectory: true,
      },
      {
        uri: pathToFileURL(filePath).href,
        name: PASTED_PATH_FILE_NAME,
        mimeType: 'text/markdown',
      },
    ]),
  })
  await control.command(
    'waitFor',
    `[data-testid="composer-path-chip-${PASTED_PATH_FOLDER_NAME}"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('waitFor', '[data-testid="attachment-badge"]', {
    text: PASTED_PATH_FILE_NAME,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const snapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.equal(
    snapshot.testIds.includes('attachment-error-badge'),
    false,
    'A large native file was rejected by the cloud upload size limit'
  )
  assert.equal(
    snapshot.testIds.includes('composer-path-chip-pasted-context-md'),
    false,
    'A pasted file was incorrectly inserted into the message text'
  )
  await captureVerificationScreenshot(control, 'pasted-workspace-paths.png')
  await control.command('clickWhenEnabled', '[data-testid="send-message-button"]', {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  // Runtime preparation and model dispatch use the shared model-request deadline.
  await control.awaitScenarioRequestCount('pasted_workspace_paths', 1, MODEL_REQUEST_TIMEOUT_MS)
  assertSourceAttachmentPath(control, 'pasted_workspace_paths', filePath)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: PASTED_PATH_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await verifyPersistedWorkspacePaths(
    control,
    PASTED_PATH_FOLDER_NAME,
    PASTED_PATH_FILE_NAME,
    PASTED_PATH_COMPLETION_TEXT
  )
}

export async function verifyWorkspaceFileDrag(control, composerSelector, filename) {
  await control.command('waitFor', `[data-item-path="${filename}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('dragDataTransferStart', `[data-item-path="${filename}"]`)
  await waitForSystemDragPanelVisibility(
    control,
    true,
    'Dragging a right-sidebar workspace file did not show the system drag panel'
  )
  await control.command('dragDataTransferEnd', `[data-item-path="${filename}"]`, {
    target: composerSelector,
  })
  await waitForSystemDragPanelVisibility(
    control,
    false,
    'The system drag panel did not close after the workspace-file drag ended'
  )
  await control.command(
    'waitFor',
    `[data-testid="composer-path-chip-${filename.replace(/[^a-zA-Z0-9_-]/g, '-')}"]`,
    {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  const sidebarDragSnapshot = JSON.parse(
    await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR)
  )
  assert.equal(
    sidebarDragSnapshot.testIds.includes('attachment-badge'),
    false,
    'Dragging a right-sidebar workspace file copied it into attachment uploads'
  )
}

async function verifyDroppedWorkspacePaths({ composerSelector, control }) {
  const taskPrompt = 'WEWORK_DESKTOP_E2E_WORKSPACE_SELECTION_STREAMING'
  control.setScenario('workspace_selection_streaming')
  await control.command('markElementWithText', '[data-testid^="project-row-"]', {
    text: 'workspace',
    value: 'dropped-paths-project',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const projectSelector = '[data-e2e-anchor-id="dropped-paths-project"]'
  await control.command('hover', projectSelector, { visible: true })
  await control.command(
    'click',
    `${projectSelector} [data-testid="project-new-conversation-button"]`
  )
  await control.command('waitFor', '[data-testid="project-work-button"]', {
    text: 'workspace',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', composerSelector, { timeoutMs: WORKBENCH_READY_TIMEOUT_MS })
  await selectE2EModel(control)
  await control.command('fill', composerSelector, {
    value: taskPrompt,
  })
  await control.command('clickWhenEnabled', '[data-testid="send-message-button"]', {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.awaitScenarioRequestCount('workspace_selection_streaming', 1)
  const taskSnapshot = await waitForWorkbenchDebugState(
    control,
    snapshot =>
      snapshot.workbench?.activeTask?.title === taskPrompt &&
      snapshot.workbench?.currentRuntimeTask?.taskId === snapshot.workbench?.activeTask?.taskId &&
      Boolean(snapshot.workbench?.currentRuntimeTask?.workspacePath),
    'The workspace selection task did not expose its workspace path'
  )
  const workspacePath = taskSnapshot.workbench.currentRuntimeTask.workspacePath
  const folderPath = join(workspacePath, DROPPED_PATH_FOLDER_NAME)
  const filePath = join(workspacePath, DROPPED_PATH_FILE_NAME)
  await mkdir(folderPath, { recursive: true })
  await writeFile(join(folderPath, 'nested.txt'), 'nested dropped path context\n')
  await writeFile(filePath, '# Dropped path context\n')
  await writeFile(join(workspacePath, SELECTED_TEXT_FILE_NAME), SELECTED_TEXT_FILE_CONTENT)

  await control.command('click', '[data-testid="toggle-right-workspace-panel-button"]')
  await control.command('click', '[data-testid="right-workspace-file-option"]')
  await control.command('waitFor', '[data-testid="workspace-file-path"]', {
    text: workspacePath.replaceAll('\\', '/'),
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await verifyWorkspaceFileDrag(control, composerSelector, DROPPED_PATH_FILE_NAME)
  await captureVerificationScreenshot(control, 'right-sidebar-workspace-file-drag.png')
  await control.command('fill', composerSelector, { value: '' })

  await control.command('click', `[data-item-path="${SELECTED_TEXT_FILE_NAME}"]`)
  await control.command('waitFor', '[data-testid="workspace-file-editor-content"]', {
    text: SELECTED_TEXT_FILE_CONTENT.trim(),
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('press', '[data-testid="workspace-file-editor-content"]', {
    key: process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
  })
  await control.command('waitFor', '[data-testid="workspace-selection-actions"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'workspace-editor-selection-actions.png')
  assert.equal(
    await control.command('getSystemDragPanelVisibility', 'body'),
    'false',
    'Selecting Pierre workspace text incorrectly opened the system drag panel'
  )
  await control.command('click', '[data-testid="add-workspace-selection-to-conversation-button"]')
  assert.equal(
    await control.command('getValue', composerSelector),
    SELECTED_TEXT_CODE,
    'Adding the entire file must preserve code spacing and omit only the final line break'
  )
  await control.command('fill', composerSelector, { value: '' })
  await control.command('press', '[data-testid="workspace-file-editor-content"]', {
    key: process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
  })
  await control.command('dragDataTransferStart', '[data-testid="workspace-file-editor-content"]')
  await waitForSystemDragPanelVisibility(
    control,
    true,
    'Dragging Pierre workspace text did not show the system drag panel'
  )
  await control.command('dragDataTransferEnd', 'body', { target: composerSelector })
  await waitForSystemDragPanelVisibility(
    control,
    false,
    'The system drag panel did not close after the selected-text drag ended'
  )
  assert.equal(
    await control.command('getValue', composerSelector),
    SELECTED_TEXT_FILE_CONTENT,
    'Dragging selected workspace editor text did not insert it into the composer'
  )
  assert.equal(
    await control.command('getValue', '[data-testid="workspace-file-editor-content"]'),
    SELECTED_TEXT_FILE_CONTENT.trim(),
    'Dragging selected workspace editor text removed it from the source editor'
  )
  await captureVerificationScreenshot(control, 'workspace-editor-selection-drag.png')
  await control.command('fill', composerSelector, { value: '' })

  await control.command('click', '[data-testid="toggle-bottom-workspace-panel-button"]')
  await control.command('waitFor', '.xterm-accessibility-tree [role="listitem"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('terminalInput', '[data-testid="embedded-local-terminal"]', {
    value: `echo ${TERMINAL_DRAG_TEXT}\r`,
  })
  await waitForTerminalOutput(
    () => control.command('getTerminalText', '[data-testid="embedded-local-terminal"]'),
    TERMINAL_DRAG_TEXT,
    'The local shell did not print the terminal selection fixture'
  )
  await control.command('waitFor', '.xterm-accessibility-tree [role="listitem"]', {
    text: TERMINAL_DRAG_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const selectedTerminalText = await control.command(
    'selectTerminalText',
    '.xterm-accessibility-tree [role="listitem"]',
    { value: TERMINAL_DRAG_TEXT }
  )
  assert.equal(
    selectedTerminalText,
    TERMINAL_DRAG_TEXT,
    'The terminal did not expose the expected selectable output'
  )
  await control.command('waitFor', '[data-testid="workspace-selection-actions"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'terminal-selection-actions.png')
  assert.equal(
    await control.command('getSystemDragPanelVisibility', 'body'),
    'false',
    'Selecting terminal text incorrectly opened the system drag panel'
  )
  await control.command('click', '[data-testid="add-workspace-selection-to-conversation-button"]')
  assert.match(
    await control.command('getValue', composerSelector),
    new RegExp(TERMINAL_DRAG_TEXT),
    'The terminal selection action did not insert text into the composer'
  )
  await control.command('fill', composerSelector, { value: '' })
  await control.command('selectTerminalText', '.xterm-accessibility-tree [role="listitem"]', {
    value: TERMINAL_DRAG_TEXT,
  })
  await control.command('waitFor', '[data-testid="xterm-selection-drag-region"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('dragDataTransferStart', '[data-testid="xterm-selection-drag-region"]')
  await waitForSystemDragPanelVisibility(
    control,
    true,
    'Dragging terminal text did not show the system drag panel'
  )
  await control.command('dragDataTransferEnd', 'body', { target: composerSelector })
  await waitForSystemDragPanelVisibility(
    control,
    false,
    'The system drag panel did not close after the terminal selection drag ended'
  )
  assert.match(
    await control.command('getValue', composerSelector),
    new RegExp(TERMINAL_DRAG_TEXT),
    'Dragging selected terminal text did not insert the expected output into the composer'
  )
  await captureVerificationScreenshot(control, 'terminal-selection-drag.png')
  await control.command('fill', composerSelector, { value: '' })
  await control.command('click', '[data-testid="toggle-bottom-workspace-panel-button"]')
  await control.command('click', '[data-testid="toggle-right-workspace-panel-button"]')

  control.setScenario('dropped_workspace_paths')
  await control.command('dropPaths', composerSelector, {
    value: JSON.stringify([
      {
        uri: pathToFileURL(folderPath).href,
        name: DROPPED_PATH_FOLDER_NAME,
        isDirectory: true,
      },
      {
        uri: pathToFileURL(filePath).href,
        name: DROPPED_PATH_FILE_NAME,
        mimeType: 'text/markdown',
      },
    ]),
  })
  await control.command(
    'waitFor',
    `[data-testid="composer-path-chip-${DROPPED_PATH_FOLDER_NAME}"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('waitFor', '[data-testid="attachment-badge"]', {
    text: DROPPED_PATH_FILE_NAME,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const snapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.equal(
    snapshot.testIds.includes('composer-path-chip-dropped-context-md'),
    false,
    'A dropped file was incorrectly inserted into the message text'
  )
  await captureVerificationScreenshot(control, 'dropped-workspace-paths.png')
  await control.command('clickWhenEnabled', '[data-testid="send-message-button"]', {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.awaitScenarioRequestCount('dropped_workspace_paths', 1)
  assertSourceAttachmentPath(control, 'dropped_workspace_paths', filePath)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: DROPPED_PATH_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await verifyPersistedWorkspacePaths(
    control,
    DROPPED_PATH_FOLDER_NAME,
    DROPPED_PATH_FILE_NAME,
    DROPPED_PATH_COMPLETION_TEXT
  )
}

export async function verifySideChatImageSubmission({
  control,
  verifyImageOnly = false,
  expectedCompletionText = COMPLETION_TEXT,
  taskRowTestId,
}) {
  const sideChatSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-chat-panel"]`
  const rightPanelShellSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-shell"]`
  const mainComposerSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-floating-composer-card"]`
  const sideComposerSelector = `${sideChatSelector} [data-testid="chat-message-input"]`
  const sideSendButtonSelector = `${sideChatSelector} [data-testid="send-message-button"]`

  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-empty-composer-frame"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('click', `[data-testid="${taskRowTestId}"]`)
  await waitForSnapshot(
    control,
    snapshot => snapshot.text.includes(expectedCompletionText),
    'The source conversation did not restore before opening the side chat',
    DEFAULT_STEP_TIMEOUT_MS,
    ACTIVE_WORKBENCH_SELECTOR
  )
  const visibleEntryPoint = async () => {
    const [newTabCount, chatOptionCount] = await Promise.all([
      control
        .command('getElementCount', '[data-testid="right-workspace-new-tab-button"]', {
          visible: true,
        })
        .then(Number),
      control
        .command('getElementCount', '[data-testid="right-workspace-chat-option"]', {
          visible: true,
        })
        .then(Number),
    ])
    if (newTabCount > 0) return 'new-tab'
    if (chatOptionCount > 0) return 'launcher'
    return null
  }
  let entryPoint = await visibleEntryPoint()
  if (!entryPoint) {
    await control.command('click', '[data-testid="toggle-right-workspace-panel-button"]')
    entryPoint = await withTimeout(
      (async () => {
        let visible = null
        while (!visible) {
          await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
          visible = await visibleEntryPoint()
        }
        return visible
      })(),
      DEFAULT_STEP_TIMEOUT_MS,
      'The right workspace panel did not expose a visible temporary-chat entry point'
    )
  }
  const usesNewTabMenu = entryPoint === 'new-tab'
  const chatOptionSelector = usesNewTabMenu
    ? '[data-testid="right-workspace-new-tab-menu"] [data-testid="right-workspace-chat-option"]'
    : '[data-testid="right-workspace-chat-option"]'
  if (usesNewTabMenu) {
    await control.command('clickWhenEnabled', '[data-testid="right-workspace-new-tab-button"]', {
      stableMs: 300,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('waitFor', '[data-testid="right-workspace-new-tab-menu"]', {
      visible: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }
  await control.command('waitFor', chatOptionSelector, {
    stableMs: 300,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const [launcherMetrics] = JSON.parse(
    await control.command('getElementMetrics', rightPanelShellSelector)
  )
  await control.command('click', chatOptionSelector)
  await control.command('waitFor', sideComposerSelector, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })

  await waitForElementWidth(
    control,
    rightPanelShellSelector,
    width => Math.abs(width - launcherMetrics.width) <= 1,
    'The side chat retaining the launcher panel width'
  )
  await captureVerificationScreenshot(control, '01-side-chat-panel-width.png')
  const [chatMetrics] = JSON.parse(
    await control.command('getElementMetrics', rightPanelShellSelector)
  )
  assert.ok(
    Math.abs(chatMetrics.width - launcherMetrics.width) <= 1,
    'Opening a side chat changed the launcher panel width'
  )

  if (verifyImageOnly) {
    control.setScenario('side_chat_image_only')
    for (const turn of [1, 2]) {
      const filename = `side-image-${turn}.png`
      await control.command('dropFile', sideComposerSelector, {
        filename,
        mimeType: 'image/png',
        value: IMAGE_ARTIFACT_BASE64,
      })
      assert.equal(await control.command('getValue', sideComposerSelector), '')
      const [request] = await Promise.all([
        control.awaitNextScenarioRequest('side_chat_image_only', MODEL_REQUEST_TIMEOUT_MS),
        control.command('clickWhenEnabled', sideSendButtonSelector, {
          visible: true,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        }),
      ])
      assert.ok(
        lastUserMessageParts(request.body).some(part => part.text?.includes(filename)),
        `The latest side-chat turn did not contain ${filename}`
      )
      assert.deepEqual(readSingleModelImage(request.body, filename).bytes, ORIGINAL_IMAGE_BYTES)
      await control.command('waitFor', `${sideChatSelector} [data-testid="message-assistant"]`, {
        text: `Side image received ${turn}`,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      assert.equal(control.scenarioRequests.get('side_chat_image_only').length, turn)
    }
  }

  control.setScenario('side_chat_attachment')
  await control.command('dropFile', sideComposerSelector, {
    filename: SIDE_CHAT_FILENAME,
    mimeType: 'image/png',
    value: IMAGE_ARTIFACT_BASE64,
  })
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('attachment-badge') &&
      !snapshot.testIds.includes('uploading-attachment-badge'),
    'The side-chat attachment did not finish uploading',
    DEFAULT_STEP_TIMEOUT_MS,
    sideChatSelector
  )
  const mainBeforeSend = JSON.parse(await control.command('snapshot', mainComposerSelector))
  assert.equal(
    mainBeforeSend.testIds.includes('attachment-badge'),
    false,
    'Uploading in the side chat leaked an attachment into the main composer'
  )
  await captureVerificationScreenshot(control, '02-side-chat-attachment-isolated.png')

  assert.equal(await control.command('getValue', sideComposerSelector), '')
  await control.command('waitFor', `${sideSendButtonSelector}:enabled`, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('fill', sideComposerSelector, { value: SIDE_CHAT_PROMPT })
  assert.equal(
    await control.command('getValue', sideComposerSelector),
    SIDE_CHAT_PROMPT,
    'The side-chat prompt did not reach the isolated composer'
  )
  await control.command('clickWhenEnabled', sideSendButtonSelector, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.awaitScenarioRequestCount('side_chat_attachment', 1)
  await control.command('waitFor', `${sideChatSelector} [data-testid="message-assistant"]`, {
    text: SIDE_CHAT_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', `${sideChatSelector} [data-testid="message-image-preview"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const sideAfterSend = JSON.parse(await control.command('snapshot', sideChatSelector))
  assert.equal(
    sideAfterSend.testIds.includes('attachment-badge'),
    false,
    'The sent side-chat attachment was not cleared from its composer'
  )
  const mainAfterSend = JSON.parse(await control.command('snapshot', mainComposerSelector))
  assert.equal(
    mainAfterSend.testIds.includes('attachment-badge'),
    false,
    'Sending the side chat leaked an attachment into the main composer'
  )
  await captureVerificationScreenshot(control, '03-side-chat-sent-main-clean.png')

  const requests = control.scenarioRequests.get('side_chat_attachment') ?? []
  assert.equal(requests.length, 1, 'The side chat did not send exactly one model request')
  const requestText = JSON.stringify(requests[0].body)
  assert.ok(requestText.includes(SIDE_CHAT_PROMPT), 'The side-chat prompt was not forwarded')
  assert.ok(requestText.includes(SIDE_CHAT_FILENAME), 'The side-chat attachment was not forwarded')
  return { sideChatSelector, sideComposerSelector, sideSendButtonSelector }
}

async function verifySideChatAttachmentIsolation(options) {
  const { control } = options
  const { sideChatSelector, sideComposerSelector, sideSendButtonSelector } =
    await verifySideChatImageSubmission({ ...options, verifyImageOnly: true })
  control.setScenario('side_chat_guidance')
  await control.command('fill', sideComposerSelector, { value: SIDE_CHAT_GUIDANCE_INITIAL })
  await control.command('clickWhenEnabled', sideSendButtonSelector, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.awaitScenarioRequestCount('side_chat_guidance', 1)
  await control.command('fill', sideComposerSelector, { value: SIDE_CHAT_QUEUE_FOLLOW_UP })
  await control.command('clickWhenEnabled', sideSendButtonSelector, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', `${sideChatSelector} [data-testid="conversation-queue-panel"]`, {
    text: SIDE_CHAT_QUEUE_FOLLOW_UP,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const queuedSideChat = JSON.parse(await control.command('snapshot', sideChatSelector))
  assert.equal(
    queuedSideChat.testIds.includes('chat-input-error'),
    false,
    'The side chat exposed a runtime busy error instead of queueing the follow-up'
  )
  await captureVerificationScreenshot(control, '04-side-chat-follow-up-queued.png')
  await control.command('fill', sideComposerSelector, { value: SIDE_CHAT_QUEUE_FOLLOW_UP })
  await control.command('setSelectionOffset', sideComposerSelector, { value: '0' })
  assert.equal(
    Number(await control.command('getSelectionOffset', sideComposerSelector)),
    0,
    'The same-value queued draft must start with its caret at the beginning'
  )
  await control.command('click', `${sideChatSelector} [data-testid^="queue-more-button-"]`)
  await control.command('click', '[data-testid^="queue-edit-button-"]')
  await control.command('waitFor', sideComposerSelector, {
    text: SIDE_CHAT_QUEUE_FOLLOW_UP,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('conversation-queue-panel'),
    'Editing a side-chat reply did not remove its pending queue entry',
    DEFAULT_STEP_TIMEOUT_MS,
    sideChatSelector
  )
  await control.command('nativePress', sideComposerSelector, { key: 'Shift+Enter' })
  assert.equal(
    await control.command('getValue', sideComposerSelector),
    `${SIDE_CHAT_QUEUE_FOLLOW_UP}\n`,
    'Explicitly restoring the same queued draft must put the next line break after its text'
  )
  await control.command('fill', sideComposerSelector, { value: SIDE_CHAT_QUEUE_FOLLOW_UP })
  await control.command('clickWhenEnabled', sideSendButtonSelector, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', `${sideChatSelector} [data-testid="conversation-queue-panel"]`, {
    text: SIDE_CHAT_QUEUE_FOLLOW_UP,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', `${sideChatSelector} [data-testid^="queue-cancel-button-"]`)
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('conversation-queue-panel'),
    'The side-chat queued follow-up could not be cancelled',
    DEFAULT_STEP_TIMEOUT_MS,
    sideChatSelector
  )

  control.releaseSideChatGuidanceToolExecution()
  await withTimeout(
    control.awaitScenarioRequestCount('side_chat_guidance', 2),
    DEFAULT_STEP_TIMEOUT_MS,
    'The side-chat turn did not report its tool output before guidance'
  )
  await withTimeout(
    (async () => {
      while (control.sideChatGuidanceStage !== 'awaiting_guidance') {
        await new Promise(resolvePromise => setTimeout(resolvePromise, 25))
      }
    })(),
    DEFAULT_STEP_TIMEOUT_MS,
    'The side-chat turn did not remain open after reporting its tool output'
  )

  await control.command('fill', sideComposerSelector, { value: SIDE_CHAT_GUIDANCE_FOLLOW_UP })
  await control.command('click', `${sideChatSelector} [data-testid="send-mode-menu-button"]`)
  await control.command('click', '[data-testid="guide-current-turn-option"]')
  await control.awaitScenarioRequestCount('side_chat_guidance', 3, MODEL_REQUEST_TIMEOUT_MS)
  assert.equal(
    await control.command('getValue', sideComposerSelector),
    '',
    'Applying side-chat guidance did not clear the side composer'
  )
  await captureVerificationScreenshot(control, '05-side-chat-follow-up-guiding.png')
  for (const prompt of [
    SIDE_CHAT_QUEUE_FOLLOW_UP,
    `${SIDE_CHAT_QUEUE_FOLLOW_UP}_2`,
    `${SIDE_CHAT_QUEUE_FOLLOW_UP}_3`,
  ]) {
    await control.command('fill', sideComposerSelector, { value: prompt })
    await control.command('clickWhenEnabled', sideSendButtonSelector, {
      visible: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command(
      'waitFor',
      `${sideChatSelector} [data-testid="conversation-queue-panel"]`,
      {
        text: prompt,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )
  }
  control.releaseSideChatGuidanceResponse()
  await control.awaitScenarioRequestCount('side_chat_guidance', 6, MODEL_REQUEST_TIMEOUT_MS)
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('conversation-queue-panel'),
    'The side-chat queue did not automatically drain after the active turn',
    DEFAULT_STEP_TIMEOUT_MS,
    sideChatSelector
  )

  await control.command('click', '[data-testid="toggle-right-workspace-panel-expanded-button"]')
  await control.command(
    'waitFor',
    `${sideChatSelector} [data-testid="restore-conversation-from-expanded-workspace-button"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('finishAnimations', 'body')
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="project-chat-composer"]`
      )
    ),
    1,
    'Expanded temporary chat rendered more than its own composer'
  )
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-floating-composer-card"]`
      )
    ),
    0,
    'The main task composer remained visible behind the expanded temporary chat'
  )
  await captureVerificationScreenshot(control, '06-side-chat-expanded-single-composer.png')

  await control.command(
    'click',
    `${sideChatSelector} [data-testid="restore-conversation-from-expanded-workspace-button"]`
  )
  await control.command('waitFor', '[data-testid="right-workspace-resize-handle"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('finishAnimations', 'body')
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="project-chat-composer"]`
      )
    ),
    2,
    'Restoring the split view did not restore the two independent composers'
  )
  await captureVerificationScreenshot(control, '07-side-chat-restored-two-composers.png')
  await verifyMarkupInstructionsSubmission(control, sideChatSelector)
  await control.command(
    'scrollToRatioAsUser',
    `${sideChatSelector} [data-testid="right-workspace-chat-scroll-area"]`,
    { value: '0' }
  )
  const sideChatImage = `${sideChatSelector} [data-testid="message-image-preview-button"]`
  await control.command('waitFor', sideChatImage, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', sideChatImage)
  await control.command('click', '[data-testid="attachment-image-tool-resize"]')
  control.setScenario('side_chat_image_preview_resize')
  await Promise.all([
    control.awaitNextScenarioRequest('side_chat_image_preview_resize', MODEL_REQUEST_TIMEOUT_MS),
    control.command('click', '[data-testid="attachment-image-resize-16:9"]'),
  ])
  await control.command('waitFor', `${sideChatSelector} [data-testid="message-assistant"]`, {
    text: 'Image resize received',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('pasteFile', sideComposerSelector, {
    filename: 'comment-only.png',
    mimeType: 'image/png',
    value: IMAGE_ARTIFACT_BASE64,
  })
  const draftImage = `${sideChatSelector} [data-testid="attachment-image-preview-button"]`
  await control.command('waitFor', draftImage, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', draftImage)
  await control.command('click', '[data-testid="attachment-image-open-in-panel"]')
  await control.command(
    'waitFor',
    '[data-testid="attachment-image-side-viewer"] [data-testid="attachment-image-tool-comment"]',
    { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('click', '[data-testid="right-workspace-file-tab-close-button"]')
  await control.command('waitFor', draftImage, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const sideDraft = 'Keep this unsent side-chat draft'
  await control.command('fill', sideComposerSelector, { value: sideDraft })
  assert.equal(
    await control.command('getValue', sideComposerSelector),
    sideDraft,
    'The side-chat draft was not in place before sending the image comment'
  )
  await control.command('click', draftImage)
  await control.command('click', '[data-testid="attachment-image-tool-comment"]')
  await control.command('waitFor', 'button[data-testid="attachment-image-edit-surface"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', 'button[data-testid="attachment-image-edit-surface"]')
  await control.command('fill', '[data-testid="attachment-image-comment-input"]', {
    value: 'Inspect this area',
  })
  await control.command('click', '[data-testid="attachment-image-comment-save"]')
  await control.command('waitFor', '[data-testid="attachment-image-comment-pin"]', {
    text: '1',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  control.setScenario('image_preview_comment')
  const commentRequest = control.awaitNextScenarioRequest(
    'image_preview_comment',
    MODEL_REQUEST_TIMEOUT_MS
  )
  await control.command('click', '[data-testid="attachment-image-edit-send"]')
  await commentRequest
  await control.command('waitFor', `${sideChatSelector} [data-testid="message-assistant"]`, {
    text: 'Image comment received',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await control.command('getValue', sideComposerSelector),
    sideDraft,
    'Sending an image comment must leave the unsent side-chat draft unchanged'
  )
  await control.command('click', '[data-testid="toggle-right-workspace-panel-button"]')
}

export {
  verifyPastedZipAttachment,
  verifySystemDragPanelLayout,
  verifyPastedWorkspacePaths,
  verifyDroppedWorkspacePaths,
  verifySideChatAttachmentIsolation,
}
