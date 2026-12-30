import assert from 'node:assert/strict'
import { waitForLocalProjectNavigation } from './collaboration-project-navigation.mjs'
import { getSingleElementMetrics } from './conversation-layout.mjs'
import { waitForElementWidth } from './layout-metrics.mjs'
import { setNativeCatalogOverride } from './model-catalog-recovery.mjs'
import { isDetachedResponsesContext } from './model-tool-output.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import {
  openInteractionInbox,
  reopenClearedInbox,
  verifyPendingInteractionsTab,
} from './pending-interactions-tab.mjs'
import {
  assistantMessage,
  modelMessageText,
  selectedToolCall,
  selectTool,
  toolOutputText,
} from './response-protocol.mjs'
import { waitForLocalStandInTask } from './stand-in-status-flows.mjs'
import { seedStandInRoleFixture } from './stand-in-role-fixture.mjs'
import { ACTIVE_WORKSPACE } from './workbench-navigation.mjs'
import {
  createLocalCollaborationProject,
  configureFirstProjectExecutionEnvironment,
} from './workspace-flows.mjs'

const PROJECT = '助理待办-' + process.pid
const ISSUE = '确认试用版本的发布计划'
const QUESTION = '这个版本先开放给哪组用户？'
const ANSWER = '先开放给内部体验组'
const DISMISS = '需要我整理一份培训材料吗？'
const CLOSE = '试用结束后要向谁发送报告？'
const DRAFT = '先发给试用负责人'
const PAGE = `${ACTIVE_WORKSPACE} [data-testid="runtime-interactions-page"]`
const POPOVER = `${PAGE} [data-testid="interaction-popover"]`
const BOARD = '[data-testid="collaboration-board"]'
const ROW = `${PAGE} [data-testid="interaction-source-group-stand_in"] [data-testid="interaction-list-item"]`
const ACTION = `${PAGE} [data-testid="interaction-action-summary"]`
const PRIVATE_INPUT = `${ACTION} [data-testid="interaction-reply-input"]`
const DISCUSSION = `${PAGE} [data-testid="cloud-task-activity-composer"]`

async function openFromProjectBoard(control, captureScreenshot) {
  await waitForLocalProjectNavigation(control, ACTIVE_WORKSPACE, PROJECT)
  const id = await control.command('getAttribute', ACTIVE_WORKSPACE, {
    value: 'data-workspace-tab-content',
  })
  assert.ok(id, 'The original project must have a workspace tab')
  const original = await getSingleElementMetrics(
    control,
    `${ACTIVE_WORKSPACE} ${BOARD}`,
    'Project board'
  )
  await captureScreenshot(control, 'stand-in-origin.png', 'body')
  await openInteractionInbox(control, { showPending: true })
  const backdrop = `[data-workspace-tab-content=${JSON.stringify(id)}][data-workspace-backdrop="true"][inert]`
  return async () => {
    const board = `${backdrop} ${BOARD}`
    const retained = await waitForElementWidth(
      control,
      board,
      width => Math.abs(width - original.width) <= 1,
      'Retained board'
    )
    assert.ok(
      Math.abs(retained.left - original.left) <= 1 &&
        Math.abs(retained.height - original.height) <= 1,
      'The original board must keep its layout'
    )
    await control.command('waitFor', `${backdrop} [data-testid="cloud-project-header-title"]`, {
      text: PROJECT,
    })
  }
}

async function verifyPopoverAnchor(control, row) {
  const trigger = await getSingleElementMetrics(control, `${ROW}${row}`, 'Selected question')
  const panel = await getSingleElementMetrics(control, POPOVER, 'Question popover')
  assert.ok(
    panel.left >= trigger.right - 1 && panel.left - trigger.right <= 16,
    'The popover belongs beside the selected row'
  )
  assert.ok(
    panel.top < trigger.bottom && panel.bottom > trigger.top,
    'The popover must overlap its trigger vertically'
  )
  assert.ok(
    panel.right <= panel.viewportWidth && panel.bottom <= panel.viewportHeight && panel.top >= 0,
    'The popover must stay on screen'
  )
}

async function verifyReplyLayout(control, timeoutMs) {
  const column = `${PAGE} .desktop-issue-detail .task-detail-left-inner`
  const viewport = `${PAGE} [data-testid="cloud-todo-detail-scroll"]`
  const question = `${ACTION} [data-testid="interaction-question-heading"]`
  const send = `${ACTION} [data-testid="interaction-reply-send"]`
  await control.command('waitFor', column, { visible: true, timeoutMs })
  const bounds = async selector => {
    const rows = JSON.parse(await control.command('getElementMetrics', selector))
    assert.equal(rows.length, 1, `Expected one element for ${selector}`)
    return rows[0]
  }
  const body = await bounds(column)
  const scroller = await bounds(viewport)
  const panel = await bounds(`${ACTION} > div`)
  const title = await bounds(question)
  const input = await bounds(PRIVATE_INPUT)
  const submit = await bounds(send)
  assert.ok(scroller.bottom <= panel.top + 1, 'The question must sit below the scrollable Issue')
  assert.ok(
    Math.abs(panel.right - body.right) <= 1 && Math.abs(panel.left - body.left) <= 1,
    `Expected the same reading column, Issue [${body.left}, ${body.right}], reply [${panel.left}, ${panel.right}]`
  )
  assert.ok(Math.abs(title.left - input.left) <= 1 && Math.abs(title.right - submit.right) <= 1)
  assert.ok(submit.bottom <= submit.viewportHeight && panel.scrollWidth <= panel.clientWidth + 1)
  assert.equal(Number(await control.command('getElementCount', DISCUSSION)), 0)
}

/** Ask one question at a time, with distinct receipts for both independent follow-ups. */
export function issueQuestionEvents(body) {
  const input = body.input ?? body.messages
  if (!Array.isArray(input)) return
  const latest = input.findLast(item => item.role === 'user' && !isDetachedResponsesContext(item))
  const text = modelMessageText(latest)
  const answered = text.includes(ANSWER)
  if (!answered && !text.includes(ISSUE)) return
  const questions = answered ? [DISMISS, CLOSE] : [QUESTION]
  for (const [index, title] of questions.entries()) {
    const id = 'stand-in-issue-' + (answered ? 'followup' : 'initial') + '-' + index
    const output = toolOutputText(body, id)
    if (output === null) {
      const tool = selectTool(body, 'request_user_input_async', { questions: [{ title }] })
      return selectedToolCall(id, tool)
    }
    assert.deepEqual(JSON.parse(output), { accepted: true })
  }
  return [assistantMessage(answered ? `已记下你的选择，${ANSWER}。` : '已记录待确认的问题。')]
}

export async function prepareStandInIssueProject(control, userId, uiTimeoutMs) {
  const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
  await seedStandInRoleFixture(rpc, userId)
  const { id: projectId } = await createLocalCollaborationProject(
    control,
    ACTIVE_WORKSPACE,
    PROJECT
  )
  await configureFirstProjectExecutionEnvironment(control, ACTIVE_WORKSPACE, uiTimeoutMs)
  return projectId
}

export async function verifyStandInIssueQuestions(control, options) {
  const { userId, projectId, uiTimeoutMs } = options
  const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
  const params = { projectId, userId, projectStore: 'local' }
  const previous = await rpc('runtime.stand_in.get', params)
  const catalog = await rpc('runtime.runner.catalog', {})
  const model = catalog.models.find(row => row.runtime === 'codex' && row.is_default)
  assert.ok(model?.local_model_id, 'The role needs the real executor default Codex model')
  await setNativeCatalogOverride(
    control,
    model.local_model_id,
    {
      experimental_supported_tools: ['request_user_input_async'],
    },
    uiTimeoutMs
  )
  const saved = await rpc('runtime.stand_in.save', {
    ...params,
    settings: { ...previous, enabled: false, model },
  })
  try {
    await verifyOwnerQuestions(control, rpc, options)
  } finally {
    await rpc('runtime.stand_in.save', {
      ...params,
      settings: { ...previous, version: saved.version },
    })
  }
}

/** A project owner can reply, dismiss one reminder, and later recover an unsent draft. */
async function verifyOwnerQuestions(
  control,
  rpc,
  { projectId, userId, uiTimeoutMs, modelResponseTimeoutMs, captureScreenshot }
) {
  const click = selector =>
    control.command('clickWhenEnabled', selector, { visible: true, timeoutMs: uiTimeoutMs })
  const select = async text => {
    await control.command('waitFor', `${ROW} [data-testid="interaction-list-title"]`, {
      text,
      timeoutMs: modelResponseTimeoutMs,
    })
    await control.command('clickElementWithText', ROW, {
      text,
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', `${ACTION} [data-testid="interaction-question-heading"]`, {
      text,
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', `${PRIVATE_INPUT}:enabled`, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    const id = await control.command('getAttribute', `${ROW}[aria-pressed="true"]`, {
      value: 'data-interaction-id',
    })
    assert.ok(id, 'The selected reminder must be identifiable even after advancing to the next one')
    return `[data-interaction-id=${JSON.stringify(id)}]`
  }
  const waitForRemoval = row =>
    control.command('waitFor', `${PAGE}:not(:has(${row}))`, { timeoutMs: uiTimeoutMs })
  const issue = await rpc('todos.create', {
    project_id: projectId,
    todo: { title: ISSUE, assignee_user_id: userId },
  })
  const ref = { project_id: projectId, task_id: issue.id }
  const { taskId } = await rpc('runtime.stand_in.run', {
    projectId,
    issueId: issue.id,
    userId,
    projectStore: 'local',
  })
  const userMessages = async () => {
    const { messages } = await rpc('runtime.tasks.transcript', {
      taskId,
      includeFullContent: true,
      refresh: true,
      limit: 100,
    })
    return messages.filter(message => message.role === 'user').map(message => message.id)
  }
  await waitForLocalStandInTask(rpc, issue, modelResponseTimeoutMs)
  const verifyBackdrop = await openFromProjectBoard(control, captureScreenshot)
  const first = await select(QUESTION)
  await control.command('waitFor', ACTION, {
    text: '不会自动同步到事项讨论',
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', `${ACTION} [data-testid="interaction-open-original"]`, {
    text: '查看原会话',
  })
  const context = PAGE + ' [data-testid="interaction-entity-container"]'
  assert.equal(Number(await control.command('getElementCount', context)), 0)
  await verifyBackdrop()
  await verifyPopoverAnchor(control, first)
  await captureScreenshot(control, 'stand-in-issue-focus.png', 'body')
  const initial = await userMessages()
  await control.command('fill', PRIVATE_INPUT, { value: ANSWER })
  await control.command('press', PRIVATE_INPUT, { key: 'Escape' })
  await control.command('waitFor', `${PAGE}:not(:has([data-testid="interaction-popover"]))`)
  // Chromium drops :focus when the OS deactivates the window, but retains activeElement.
  await control.command('waitFor', `${ROW}${first}[aria-expanded="false"]`, {
    visible: true,
    timeoutMs: uiTimeoutMs,
  })
  assert.equal(
    Number(
      await control.command('getElementCount', PAGE + ' [data-testid="interaction-list-item"]')
    ),
    1
  )
  assert.equal(await control.command('getActiveElementTestId', 'body'), 'interaction-list-item')
  await verifyBackdrop()
  await captureScreenshot(control, 'stand-in-dismissed.png', 'body')
  await click(`${ROW}${first}`)
  assert.equal(await control.command('getValueWhenReady', PRIVATE_INPUT, { visible: true }), ANSWER)
  assert.deepEqual(await userMessages(), initial, 'Esc must not submit a reply')

  // Returning from the board must reopen the question, even when the inbox tab was retained.
  await click(PAGE + ' [data-testid="interaction-return-to-workspace"]')
  await control.command('waitFor', ACTIVE_WORKSPACE + ' ' + BOARD, {
    visible: true,
    timeoutMs: uiTimeoutMs,
  })
  await openInteractionInbox(control)
  await control.command('waitFor', POPOVER, { visible: true, timeoutMs: uiTimeoutMs })
  assert.equal(await control.command('getValueWhenReady', PRIVATE_INPUT, { visible: true }), ANSWER)
  await verifyBackdrop()
  await click(ACTION + ' [data-testid="interaction-show-context"]')
  await control.command('waitFor', context, { visible: true, text: ISSUE, timeoutMs: uiTimeoutMs })
  await verifyReplyLayout(control, uiTimeoutMs)
  await control.command('fill', PRIVATE_INPUT, { value: ANSWER })
  await captureScreenshot(control, 'stand-in-issue-question.png', PAGE)
  const previousSize = await control.command('setMainWindowSize', 'body', {
    value: JSON.stringify({ width: 480, height: 760 }),
  })
  try {
    await control.command('waitFor', `${PAGE} [data-testid="interactions-back-to-list"]`, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await verifyReplyLayout(control, uiTimeoutMs)
    await captureScreenshot(control, 'stand-in-issue-narrow.png', PAGE)
  } finally {
    await control.command('setMainWindowSize', 'body', { value: previousSize })
  }
  await click(`${PAGE} [data-testid="interaction-show-discussion"]`)
  const ready = { visible: true, timeoutMs: uiTimeoutMs }
  await control.command('waitFor', DISCUSSION, ready)
  assert.equal(Number(await control.command('getElementCount', PRIVATE_INPUT)), 0)
  assert.equal(
    await control.command('getValue', DISCUSSION),
    '',
    'A private draft must stay private'
  )
  await captureScreenshot(control, 'stand-in-issue-discussion.png', PAGE)
  const publicDraft = '这是公开讨论草稿'
  await control.command('fill', DISCUSSION, { value: publicDraft })
  await click(`${PAGE} [data-testid="interaction-show-pending"]`)
  assert.equal(await control.command('getValueWhenReady', PRIVATE_INPUT, ready), ANSWER)
  await click(PAGE + ' [data-testid="interaction-show-discussion"]')
  assert.equal(await control.command('getValueWhenReady', DISCUSSION, ready), publicDraft)
  await control.command('fill', DISCUSSION, { value: '' })
  await click(PAGE + ' [data-testid="interaction-show-pending"]')
  await click(ACTION + ' [data-testid="interaction-show-context"]')
  assert.equal(Number(await control.command('getElementCount', context)), 0)
  assert.equal(await control.command('getValueWhenReady', PRIVATE_INPUT, ready), ANSWER)
  await click(ACTION + ' [data-testid="interaction-reply-send"]')
  // The first answer can empty Pending before the resumed turn asks its next questions.
  await verifyPendingInteractionsTab(control, 2, {
    openFromMenu: true,
    timeoutMs: modelResponseTimeoutMs,
  })
  await waitForRemoval(first)
  const manual = await select(DISMISS)
  await waitForLocalStandInTask(rpc, issue, modelResponseTimeoutMs)
  await control.command('waitFor', ROW, { text: CLOSE, timeoutMs: uiTimeoutMs })
  const answered = await userMessages()
  assert.equal(answered.length, initial.length + 1, 'The answer must resume its original task once')
  await click(`${ACTION} [data-testid="interaction-move-to-handled"]`)
  await waitForRemoval(manual)
  const automatic = await select(CLOSE)
  await control.command('fill', PRIVATE_INPUT, { value: DRAFT })

  // Another participant can finish the Issue while the owner is drafting a reply.
  const current = await rpc('todos.get', ref)
  assert.notEqual(current.status, 'completed')
  await rpc('todos.update', { ...ref, todo: { version: current.version, status: 'completed' } })
  await click(`${PAGE} [data-testid="interactions-refresh"]`)
  await control.command('waitFor', ACTIVE_WORKSPACE + ' ' + BOARD, ready)
  await reopenClearedInbox(control)
  await waitForRemoval(automatic)
  const draft = `${PAGE} [data-testid="interaction-unsent-text"]`
  assert.equal(Number(await control.command('getElementCount', draft)), 0)
  await click(`${PAGE} [data-testid="interactions-history"]`)
  await control.command('waitFor', `${ROW}${manual}:has([data-status="dismissed"])`, {
    text: DISMISS,
  })
  await control.command('clickElementWithText', `${ROW}${automatic}`, {
    text: CLOSE,
    visible: true,
  })
  const history = `${PAGE} [data-testid="interaction-history-summary"]`
  await control.command('waitFor', history, { text: CLOSE })
  await control.command('waitFor', `${history} [data-testid="interaction-history-status"]`, {
    text: '事项已完成',
  })
  await control.command(
    'waitFor',
    `${ROW}${automatic} [data-testid="interaction-draft-label"]`,
    ready
  )
  await control.command('waitFor', `${history} [data-testid="interaction-unsent-text"]`, ready)
  assert.equal(Number(await control.command('getElementCount', draft)), 1)
  assert.equal(
    await control.command('getValueWhenReady', draft, { visible: true, timeoutMs: uiTimeoutMs }),
    DRAFT
  )
  assert.deepEqual(await userMessages(), answered, 'Moving reminders must not send answers')
  const comments = await rpc('todos.comment.list', { ...ref, after_sequence: 0 })
  assert.ok(
    !comments.some(comment => comment.content.includes(ANSWER) || comment.content.includes(DRAFT)),
    'Neither a private reply nor an unsent draft may become an Issue comment'
  )
  assert.equal(Number(await control.command('getElementCount', context)), 0)
  await verifyBackdrop()
  await verifyPopoverAnchor(control, automatic)
  await captureScreenshot(control, 'stand-in-issue-handled.png', 'body')
  await click(`${history} [data-testid="interaction-copy-unsent"]`)
  await control.command('waitFor', `${history} [data-testid="interaction-copy-unsent"]`, {
    ...ready,
    text: '已复制',
  })
  assert.equal(await control.command('getClipboardText', ''), DRAFT)
  await click(`${ROW}${manual}`)
  await control.command('waitFor', history, { ...ready, text: DISMISS })
  assert.equal(Number(await control.command('getElementCount', draft)), 0)
  await click(`${ROW}${automatic}`)
  assert.equal(await control.command('getValueWhenReady', draft, ready), DRAFT)
  await click(`${history} [data-testid="interaction-discard-unsent"]`)
  await control.command(
    'waitFor',
    `${ROW}${automatic}:not(:has([data-testid="interaction-draft-label"]))`,
    ready
  )
  assert.equal(Number(await control.command('getElementCount', draft)), 0)
  assert.deepEqual(await userMessages(), answered, 'Recovering a draft must not send it')
  await click(POPOVER + ' [data-testid="interaction-popover-close"]')
  await control.command('waitFor', PAGE + ':not(:has([data-testid="interaction-popover"]))', {
    timeoutMs: uiTimeoutMs,
  })
  await click(PAGE + ' [data-testid="interaction-return-to-workspace"]')
  await control.command(
    'waitFor',
    ACTIVE_WORKSPACE + ' [data-testid="cloud-project-header-title"]',
    { text: PROJECT, timeoutMs: uiTimeoutMs }
  )
  await control.command('waitFor', ACTIVE_WORKSPACE + ' ' + BOARD, ready)
  await click('[data-testid="workspace-tab-select-fixed-board"]')
}
