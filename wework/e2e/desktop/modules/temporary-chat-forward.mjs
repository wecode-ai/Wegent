import assert from 'node:assert/strict'
import { openMessageSequence } from './message-sequence.mjs'

function forwardingControls(control, { surface, side, expandButton, timeoutMs }) {
  const main = `${surface} [data-testid="desktop-workbench-conversation-layout"]`
  const composer = `${main} [data-testid="desktop-floating-composer-card"] [data-testid="chat-message-input"][contenteditable="true"]`
  const forward = '[data-testid="forward-to-main-composer-button"]'
  const row = message => `${side} [data-message-id=${JSON.stringify(message.id)}]`
  const addMessage = async message => {
    await control.command('hover', `${row(message)} [data-testid="message-hover-region"]`)
    await control.command('click', `${row(message)} ${forward}`)
  }
  const expand = async () => {
    await control.command('click', expandButton)
    await control.command(
      'waitFor',
      `${side} [data-testid="restore-conversation-from-expanded-workspace-button"]`,
      {
        visible: true,
        timeoutMs,
      }
    )
    assert.equal(Number(await control.command('getElementCount', composer)), 0)
  }
  return { main, composer, forward, row, addMessage, expand }
}

export async function verifyTemporaryChatForwarding(control, messages, options) {
  const { side, expandButton, timeoutMs } = options
  const { main, composer, forward, row, addMessage, expand } = forwardingControls(control, options)
  const sideComposer = `${side} [data-testid="chat-message-input"]`
  const [question, reply] = messages.slice(-2)
  const mainDraft = 'Please review'
  const sideDraft = 'Still drafting here'
  const expectDraft = async (...parts) => {
    await control.command('waitFor', `${composer}:focus`, { visible: true, timeoutMs })
    assert.equal(await control.command('getValue', composer), parts.join('\n'))
    assert.equal(await control.command('getValue', sideComposer), sideDraft)
  }

  assert.equal(Number(await control.command('getElementCount', `${main} ${forward}`)), 0)
  await control.command('fill', sideComposer, { value: sideDraft })
  await control.command('fill', composer, { value: mainDraft })
  await openMessageSequence(control)
  const returnToDraft = `${main} [data-testid="sequence-return"]`
  await control.command('waitFor', returnToDraft, { visible: true, timeoutMs })
  assert.equal(Number(await control.command('getElementCount', `${side} ${forward}`)), 0)
  await expand()
  assert.equal(Number(await control.command('getElementCount', `${side} ${forward}`)), 0)
  await control.command('click', expandButton)
  await control.command('clickWhenEnabled', returnToDraft, { timeoutMs })
  await control.command('waitFor', composer, { visible: true, timeoutMs })
  await addMessage(reply)
  await expectDraft(mainDraft, reply.content)

  await expand()
  await addMessage(question)
  await expectDraft(mainDraft, reply.content, question.content)
  await expand()
  const selection = 'FOLLOW_UP'
  await control.command('selectText', `${row(reply)} [data-message-selectable-text]`, {
    value: selection,
  })
  await control.command(
    'clickWhenEnabled',
    '[data-testid="add-selection-to-conversation-button"]',
    { timeoutMs }
  )
  await expectDraft(mainDraft, reply.content, question.content, selection)
  await control.command('pasteText', composer, { value: '!' })
  await expectDraft(mainDraft, reply.content, question.content, selection + '!')
  // A Markdown divider needs a blank line before the appended paragraph.
  const sentMessages = `${main} [data-testid="message-user"]`
  const sentBefore = await control.command('getElementCount', sentMessages)
  await control.command('fill', composer, { value: '---' })
  await expand()
  await addMessage(question)
  await expectDraft('---', '', question.content)
  await control.command('pasteText', composer, { value: '!' })
  await expectDraft('---', '', question.content + '!')
  assert.equal(await control.command('getElementCount', sentMessages), sentBefore)
  await control.command('fill', composer, { value: '' })
  await control.command('fill', sideComposer, { value: '' })
}

export const FORWARD_LINKS =
  '[remove](https://example.org/drop) [docs](https://example.org/path)，https://example.org/page'
export const SENT_LINKS =
  '[docs](https://example.org/updated)，[https://example.org/page](https://example.org/page)后续文字'

export async function reopenForwardedLinks(control, messages, options) {
  const { expandButton, timeoutMs } = options
  const { composer, addMessage, expand } = forwardingControls(control, options)
  const reply = messages.findLast(
    row => row.role === 'assistant' && row.content.includes(FORWARD_LINKS)
  )
  assert.ok(reply, 'The side chat did not receive the link fixture')
  const link = path =>
    `${composer} [data-testid="composer-text-link"][aria-label="https://example.org/${path}"]`
  const click = selector => control.command('clickWhenEnabled', selector, { timeoutMs })
  await expand()
  await addMessage(reply)
  await control.command('waitFor', `${composer}:focus`, { visible: true, timeoutMs })
  await control.command('pasteText', composer, { value: '后续文字' })
  await click(link('path'))
  await click('[data-testid="link-edit-edit-url"]')
  const url = '[data-testid="link-edit-url-input"]'
  await control.command('waitFor', url, { visible: true, timeoutMs })
  await control.command('fill', url, { value: 'https://example.org/updated' })
  await click('[data-testid="link-edit-confirm-url"]')
  await control.command('waitFor', link('updated'), { visible: true, timeoutMs })
  await click(link('drop'))
  await click('[data-testid="link-edit-remove"]')
  await control.command('waitFor', link('drop'), { visible: false, timeoutMs })
  await expand()
  await click(expandButton)
  await control.command('waitFor', link('updated'), { visible: true, timeoutMs })
  return composer
}
