import assert from 'node:assert/strict'
import { ACTIVE_WORKBENCH_SELECTOR, COMPOSER_SELECTOR } from './streaming-text-fixture.mjs'

const GUIDANCE = 'Continue the parent investigation while the child finishes.'

export async function verifySubagentParentGuidance(control) {
  const stopButton = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="pause-response-button"]:enabled`
  const sendButton = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
  await control.command('waitFor', stopButton)
  await control.command('fill', COMPOSER_SELECTOR, { value: GUIDANCE })
  await control.command('waitFor', `${sendButton}:enabled`)
  await control.command(
    'clickWhenEnabled',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-mode-menu-button"]`
  )
  await control.command('clickWhenEnabled', '[data-testid="guide-current-turn-option"]')
  await control.command('waitFor', '[data-testid="user-message-content"]', {
    text: GUIDANCE,
  })
  await control.command('waitFor', stopButton)
  const debug = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const messages = JSON.parse(
    await control.command('getRuntimeConversationMessages', 'body', {
      value: JSON.stringify(debug.workbench.currentRuntimeTask),
    })
  )
  const guidance = messages.findIndex(
    message => message.role === 'user' && message.content.includes(GUIDANCE)
  )
  assert.ok(
    guidance >= 0 && messages[guidance].runtimeGuidance,
    'The message must steer the active native turn'
  )
  assert.ok(
    messages
      .slice(0, guidance)
      .some(message => message.blocks?.some(block => block.type === 'subagent')),
    'The subagent card must precede the guidance boundary'
  )
}
