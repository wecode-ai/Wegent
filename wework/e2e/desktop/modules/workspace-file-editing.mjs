import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'

import { waitForValue } from './wait.mjs'

const EDITOR = '[data-testid="workspace-file-editor-content"]'
const FILE_TAB =
  '[data-workspace-tab-content][aria-hidden="false"] [data-testid^="right-workspace-file-tab"][role="tab"]'
const SAVE_ERROR = '[data-testid="workspace-file-save-error"]'
const RELOAD = '[data-testid="workspace-file-conflict-reload-button"]'
const OVERWRITE = '[data-testid="workspace-file-conflict-overwrite-button"]'
const CONFIRMATION = '[data-testid="confirmation-request-dialog"]'

async function leaveFileTab(control, timeoutMs) {
  await control.command('clickWhenEnabled', '[data-testid="right-workspace-new-tab-button"]', {
    timeoutMs,
  })
  await control.command('clickWhenEnabled', '[data-testid="right-workspace-browser-option"]', {
    timeoutMs,
  })
  await control.command('waitFor', EDITOR, { visible: false, timeoutMs })
}

async function returnToFileTab(control, expectedText, timeoutMs) {
  await control.command('clickWhenEnabled', FILE_TAB, { timeoutMs })
  await control.command('waitFor', EDITOR, { text: expectedText, visible: true, timeoutMs })
}

async function answerConfirmation(control, action, answer, timeoutMs) {
  await control.command('clickWhenEnabled', action, { timeoutMs })
  await control.command('waitFor', CONFIRMATION, { visible: true, timeoutMs })
  await control.command('clickWhenEnabled', `[data-testid="confirmation-request-${answer}"]`, {
    timeoutMs,
  })
  await control.command('waitFor', CONFIRMATION, { visible: false, timeoutMs })
}

/** Edits the text file that is open in the right panel, through closing and save conflicts. */
export async function verifyWorkspaceFileEditing(control, filePath, timeoutMs) {
  const waitForDisk = (expected, message) =>
    waitForValue(
      () => readFile(filePath, 'utf8'),
      content => content === expected,
      message,
      timeoutMs
    )
  const assertDisk = async (expected, message) =>
    assert.equal(await readFile(filePath, 'utf8'), expected, message)
  // The editor holds the previous revision, so its next save must report a conflict.
  const createConflict = async (theirs, mine) => {
    await writeFile(filePath, theirs)
    await control.command('fill', EDITOR, { value: mine })
    await control.command('waitFor', OVERWRITE, { visible: true, timeoutMs })
    await assertDisk(theirs, 'A conflicting save replaced the other change')
  }

  const closed = 'closed before autosave\n'
  await control.command('fill', EDITOR, { value: closed })
  await leaveFileTab(control, timeoutMs)
  await waitForDisk(closed, 'Closing the editor did not save its exact text')
  await returnToFileTab(control, closed.trim(), timeoutMs)

  await createConflict('changed elsewhere', 'my conflicting text')
  for (const action of [RELOAD, OVERWRITE]) {
    await answerConfirmation(control, action, 'cancel', timeoutMs)
    await control.command('waitFor', EDITOR, { text: 'my conflicting text', timeoutMs })
    await control.command('waitFor', SAVE_ERROR, { visible: true, timeoutMs })
    await assertDisk('changed elsewhere', 'Cancelling a conflict choice changed the file')
  }

  await leaveFileTab(control, timeoutMs)
  await returnToFileTab(control, 'my conflicting text', timeoutMs)
  await control.command('waitFor', OVERWRITE, { visible: true, timeoutMs })
  await assertDisk('changed elsewhere', 'Reopening conflicting edits changed the file')

  await answerConfirmation(control, OVERWRITE, 'confirm', timeoutMs)
  await waitForDisk('my conflicting text', 'Overwriting did not save the edits')
  await control.command('waitFor', SAVE_ERROR, { visible: false, timeoutMs })

  await createConflict('changed elsewhere again', 'my discarded text')
  await answerConfirmation(control, RELOAD, 'confirm', timeoutMs)
  await control.command('waitFor', EDITOR, { text: 'changed elsewhere again', timeoutMs })
  await control.command('waitFor', SAVE_ERROR, { visible: false, timeoutMs })
  await assertDisk('changed elsewhere again', 'Reloading changed the file')
}
