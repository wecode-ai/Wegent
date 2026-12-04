import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import {
  requestContainsToolOutput,
  selectedToolCall,
  selectTool,
  toolOutputText,
} from './response-protocol.mjs'
import { shellCommandPollResponse } from './shell-command-response.mjs'

export const approvalCard = '[data-testid="request-user-input-card"]'
export const approvalQuestion = '[data-testid="request-user-input-question-__codex_approval"]'
export const approvalOption = index =>
  `[data-testid="request-user-input-option-__codex_approval-${index}"]`
const approvalOptions = '[data-testid^="request-user-input-option-__codex_approval-"]'

export function approvedCommandEvents(body, callPrefix, respondToResult) {
  let callId = callPrefix
  for (let sequence = 1; requestContainsToolOutput(body, callId); sequence += 1) {
    const output = toolOutputText(body, callId)
    const cellId = output.match(/^Script running with cell ID (\S+)/)?.[1]
    const sessionId = output.match(/^Process running with session ID (\d+)/m)?.[1]
    if (!cellId && !sessionId) return respondToResult(output)
    callId = `${callPrefix}-poll-${sequence}`
    if (!requestContainsToolOutput(body, callId)) {
      if (cellId) {
        return selectedToolCall(
          callId,
          selectTool(body, 'wait', { cell_id: cellId, yield_time_ms: 1000 })
        )
      }
      return shellCommandPollResponse(body, callId, Number(sessionId))
    }
  }
  throw new Error('The approved command has no tool result')
}

export async function verifyStandInCommandApproval(
  control,
  {
    message,
    prompt,
    file,
    cleanupFile,
    uiTimeoutMs,
    verifyPresentation,
    guide,
    beforeDecision,
    decide,
    verifyDecision,
    verifyFiles,
  }
) {
  const content = '[data-testid="user-message-content"]'
  await control.command('waitFor', content, { text: message, timeoutMs: uiTimeoutMs })
  const displayed = await control.command('getText', content)
  assert.ok(!displayed.includes(prompt), 'Internal execution instructions must stay hidden')
  assert.equal(Number(await control.command('getElementCount', approvalOptions)), 2)
  const removal = `${approvalQuestion} strong.text-destructive`
  assert.equal(await control.command('getText', removal), 'rm')
  await verifyPresentation?.(removal)
  await access(cleanupFile)
  await assert.rejects(access(file), { code: 'ENOENT' })
  await guide?.()
  await assert.rejects(access(file), { code: 'ENOENT' })
  await beforeDecision?.()
  await decide()
  await verifyDecision()
  await verifyFiles()
}

export async function verifyApprovedStandInCommandFiles(file, cleanupFile) {
  await access(file)
  await assert.rejects(access(cleanupFile), { code: 'ENOENT' })
}
