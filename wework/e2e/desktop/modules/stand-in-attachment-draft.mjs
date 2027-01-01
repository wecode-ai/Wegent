import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { storyUntil } from './stand-in-source-story-evidence.mjs'

const FILENAME = 'assistant-unsent-draft.txt'

/** Unsent text and files belong to one assistant until they are sent. Starts on the primary. */
export async function verifyStandInAttachmentDraft(
  control,
  {
    chat,
    message,
    otherAssistant,
    resultDir,
    responseText,
    uiTimeoutMs,
    modelResponseTimeoutMs,
    capture,
  }
) {
  const input = `${chat} [data-testid="chat-message-input"]`
  const composerBadge = `${chat} [data-testid="attachment-badge-list"] [data-testid="attachment-badge"]`
  const source = join(resultDir, FILENAME)
  await writeFile(source, 'Attached before switching assistants.\n', 'utf8')
  const readDraft = async () => ({
    text: (await control.command('getText', input)).trim(),
    files: Number(await control.command('getElementCount', composerBadge)),
  })
  const expectDraft = (expected, reason) =>
    storyUntil(
      readDraft,
      value => value.text === expected.text && value.files === expected.files,
      uiTimeoutMs,
      reason
    )
  const open = async target => {
    await control.command('clickWhenEnabled', target)
    await control.command('waitFor', input, { visible: true })
  }
  const primary = '[data-testid="stand-in-primary-open"]'
  const empty = { text: '', files: 0 }

  await control.command('fill', input, { value: message })
  await control.command('dropPaths', input, {
    value: JSON.stringify([
      { uri: pathToFileURL(source).href, name: FILENAME, mimeType: 'text/plain' },
    ]),
  })
  await control.command('waitFor', composerBadge, { text: FILENAME, visible: true })
  await open(otherAssistant)
  await expectDraft(empty, 'An unsent file must not appear in another assistant')
  await open(primary)
  await expectDraft(
    { text: message, files: 1 },
    'Returning to the assistant must restore its unsent text and file'
  )
  await capture()
  await control.command('clickWhenEnabled', `${chat} [data-testid="send-message-button"]`)
  await control.command(
    'waitFor',
    `${chat} [data-testid="message-user"] :is([data-testid="message-document-attachment"], [data-testid="message-text-attachment"])`
  )
  await expectDraft(empty, 'Sending must clear the restored text and file')
  await control.command('waitFor', `${chat} [data-testid="message-assistant"]`, {
    text: responseText,
    timeoutMs: modelResponseTimeoutMs,
  })
  await open(otherAssistant)
  await open(primary)
  await expectDraft(empty, 'A sent file must not return as a draft')
  assert.equal(
    Number(
      await control.command('getElementCount', `${chat} [data-testid="attachment-error-badge"]`)
    ),
    0
  )
}
