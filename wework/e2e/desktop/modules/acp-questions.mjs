import { revealQuestionSummary } from './mcp-elicitation-flow.mjs'
import assert from 'node:assert/strict'
import { testId } from './plugin-regression-fixture.mjs'
import { ACTIVE_WORKBENCH_SELECTOR } from './shared.mjs'

const questions = [
  { question: 'Which change?', options: ['Feature', 'Bug fix'], is_multi_select: false },
  { question: 'Which modules?', options: ['Desktop', 'Web', 'API'], is_multi_select: true },
  { question: 'How should we verify?', options: ['Manual', 'Unit tests'], is_multi_select: false },
]

// Only the model is simulated. The installed agent constructs the form and consumes the response.
export const questionCheck = {
  id: 'call_wework_questions',
  prompt: 'Ask me to choose a change and its modules using the question tool.',
  tool: 'ask_question',
  args: () => ({ questions }),
  verify(result) {
    assert.equal(
      JSON.parse(result).output.trim(),
      'A1: Bug fix\nA2: Desktop, API\nA3: Keyboard navigation'
    )
  },
  completion: 'ACP_QUESTION_ANSWERS_RECEIVED',
}

export async function answerAcpQuestions(control, send, timeoutMs) {
  const card = ACTIVE_WORKBENCH_SELECTOR + ' ' + testId('request-user-input-card')
  await send(questionCheck.prompt)
  await control.command('waitFor', card, { text: questions[1].question, visible: true, timeoutMs })
  assert.equal(Number(await control.command('getElementCount', card)), 1)
  for (const [id, index] of [
    ['q1', 1],
    ['q2', 0],
    ['q2', 2],
  ]) {
    const option = card + ' ' + testId('request-user-input-option-' + id + '-' + index)
    await control.command('clickWhenEnabled', option)
  }
  await control.command('fill', card + ' ' + testId('request-user-input-custom-q3'), {
    value: 'Keyboard navigation',
  })
  await control.command('clickWhenEnabled', card + ' ' + testId('request-user-input-submit-button'))
  await control.command('waitFor', card, { visible: false, timeoutMs })
  await control.command('waitFor', testId('message-assistant'), {
    text: questionCheck.completion,
    timeoutMs,
  })
  await control.command('waitFor', testId('pause-response-button'), { visible: false, timeoutMs })
}

export async function verifyAnsweredAcpQuestions(control, messages, timeoutMs) {
  const anchor = await revealQuestionSummary(
    control,
    questionCheck.completion,
    'acp-question-answer'
  )
  const summary = anchor + ' ' + testId('request-user-input-summary')
  for (const text of ['Bug fix', 'Desktop', 'API', 'Keyboard navigation']) {
    await control.command('waitFor', summary, { text, visible: true, timeoutMs })
  }

  const turn = messages.find(message => message.content === questionCheck.completion)
  assert.ok(turn, 'Reopening the task must restore the answer in the original turn')
  const forms = turn.blocks.filter(block => block.tool_name === 'request_user_input')
  assert.equal(forms.length, 1)
  const payload = forms[0].render_payload
  assert.equal(payload.interactionStatus, 'answered')
  assert.equal(payload.response.interactionScope, turn.turnId)
  assert.deepEqual(payload.response.answers, {
    q1: { answers: ['Bug fix'] },
    q2: { answers: ['Desktop', 'API'] },
    q3: { answers: ['Keyboard navigation'] },
  })
}
