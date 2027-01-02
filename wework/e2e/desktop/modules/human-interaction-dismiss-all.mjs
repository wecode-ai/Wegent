import { withProjectRenderer } from './project-create-test-utils.mjs'
import { openInteractionInbox, reopenClearedInbox } from './pending-interactions-tab.mjs'
import { withSidebarTools } from './sidebar-tools.mjs'
import assert from 'node:assert/strict'
import { selectedToolCall } from './model-tool-calls.mjs'
import {
  assistantMessage,
  createSse,
  responseCompleted,
  responseCreated,
  selectTool,
  toolOutputText,
} from './response-protocol.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { reloadMainWindow } from './workspace-flows.mjs'

const PROMPT = 'HUMAN_INTERACTIONS_DISMISS_ALL'
const QUESTIONS = ['批量忽略：确认发布范围？', '批量忽略：确认通知对象？']
const ACTIVE = '[data-workspace-tab-content][aria-hidden="false"]'
const PAGE = `${ACTIVE} [data-testid="runtime-interactions-page"]`
const ORIGINAL = `${ACTIVE} [data-testid="desktop-workbench-surface"][aria-hidden="false"]`
const COMPOSER = `${ACTIVE} [data-active-workbench-pane="true"] [data-testid="chat-message-input"][contenteditable="true"]`

/** Model-only simulation; both questions use the real runtime and archive storage. */
export function handleDismissAllModel(body, response) {
  if (!JSON.stringify(body.input).includes(PROMPT)) return false
  const events = QUESTIONS.flatMap((question, index) => {
    const id = `${PROMPT}_${index}`
    return toolOutputText(body, id) === null
      ? selectedToolCall(
          id,
          selectTool(body, 'request_user_input_async', {
            questions: [{ title: question }],
          }),
          index
        )
      : []
  })
  response.end(
    createSse([
      responseCreated(PROMPT),
      ...(events.length ? events : [assistantMessage('两条问题等待你的判断。')]),
      responseCompleted(PROMPT),
    ])
  )
  return true
}

/** Reuses the existing CI checkpoint and app session; leaves the inbox on history. */
export async function verifyDismissAll(control, timeoutMs, taskId) {
  await control.command('click', `${PAGE} [data-testid="interaction-open-original"]`)
  // Local dismissal leaves the native question unanswered; collapse its reply card first.
  const collapse = `${ORIGINAL} [data-testid="request-user-input-ignore-button"]`
  await control.command('waitFor', collapse, { visible: true })
  await control.command('click', collapse)
  await control.command('waitFor', COMPOSER, { visible: true })
  await control.command('fill', COMPOSER, { value: PROMPT })
  const send = `${ORIGINAL} [data-testid="send-message-button"]:not(:disabled)`
  await control.command('waitFor', send)
  await control.command('click', send)
  await openInteractionInbox(control, { showPending: true })
  await control.command('waitFor', `${PAGE} [data-testid="interactions-pending-count"]`, {
    text: '2',
    timeoutMs,
  })
  for (const question of QUESTIONS)
    await control.command('waitFor', `${PAGE} [data-testid="interaction-list-item"]`, {
      text: question,
    })
  await verifyPendingRowHover(control)
  const readUserMessages = async () => {
    const transcript = await requestExecutor(
      control,
      'runtime.tasks.transcript',
      {
        taskId,
        includeFullContent: true,
        limit: 100,
      },
      timeoutMs
    )
    return transcript.messages.filter(message => message.role === 'user').map(message => message.id)
  }
  const before = await readUserMessages()
  const dismiss = `${PAGE} [data-testid="pending-dismiss-all"]`
  await control.command('waitFor', dismiss, { visible: true })
  await withSidebarTools(control, async () => {
    await control.command('waitFor', '[data-testid="interactions-dismiss-all"]', { visible: false })
  })
  await control.command('clickWhenEnabled', dismiss, { visible: true })
  await control.command('waitFor', dismiss, { visible: false })
  await reopenClearedInbox(control)
  await control.command('waitFor', `${PAGE} [data-testid="interactions-pending-count"]`, {
    text: '0',
  })
  await reloadMainWindow(control, 'Bulk dismissal must survive a renderer reload')
  await control.command('waitFor', `${PAGE} [data-testid="interactions-pending-count"]`, {
    text: '0',
  })
  assert.deepEqual(
    await readUserMessages(),
    before,
    'Bulk dismissal must not answer either question'
  )
  await control.command('click', `${PAGE} [data-testid="interactions-history"]`)
  for (const question of QUESTIONS)
    await control.command('waitFor', `${PAGE} [data-testid="interaction-list-item"]`, {
      text: question,
    })
}

/** Inspect a second question without switching away from the active reply. */
async function verifyPendingRowHover(control) {
  const row = `${PAGE} [data-testid="interaction-list-row"]:has([aria-pressed="false"])`
  const content = row + ' [data-testid="interaction-list-item"]'
  const dismiss = row + ' [data-testid="interaction-dismiss"]'
  const geometry = async () =>
    JSON.parse(
      await control.command(
        'getElementMetrics',
        row +
          ' [data-testid="interaction-list-title"], ' +
          row +
          ' [data-testid="interaction-list-time"]'
      )
    ).map(({ left, top, width, height }) => [left, top, width, height])
  const background = () =>
    control.command('getComputedStyleValue', row, { value: 'background-color' })
  await withProjectRenderer(async (client, target) => {
    const hover = async selector => {
      const [rect] = JSON.parse(await control.command('getElementMetrics', selector))
      await client({
        action: 'command',
        target,
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseMoved',
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        },
      })
      await control.command('waitFor', selector + ':hover', { timeoutMs: 3000 })
    }
    await hover(content)
    const highlight = await background()
    assert.notEqual(highlight, 'rgba(0, 0, 0, 0)', 'Hover highlights the entire pending item')
    const before = await geometry()
    assert.equal(before.length, 2)
    await hover(dismiss)
    assert.equal(await background(), highlight, 'Moving to dismiss keeps the row highlighted')
    assert.deepEqual(await geometry(), before, 'The question and time must stay still')
    assert.equal(await control.command('getAttribute', content, { value: 'aria-pressed' }), 'false')
  }, 'main')
}
