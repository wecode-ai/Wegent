import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  DEFAULT_STEP_TIMEOUT_MS,
  DEFAULT_MODEL_ID,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import {
  assistantMessage,
  createSse,
  selectedToolCall,
  handleEmptyReplyPrediction,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectProgrammaticExec,
  selectTool,
  toolOutputText,
} from '../modules/response-protocol.mjs'
import { nativeQuestionName, wireDeclarations } from '../modules/model-wire-contract.mjs'
import { modelRequestTexts } from '../modules/model-tool-output.mjs'
import { lastUserMessageBody } from '../modules/runtime-input-answer-model.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import {
  ANSWER_EDITOR_PROMPT,
  createQuestionAnswerEditorRegression,
} from '../modules/question-answer-editor.mjs'
import { waitForElementWidth } from '../modules/layout-metrics.mjs'
import { openInteractionInbox } from '../modules/pending-interactions-tab.mjs'
import { ACTIVE_WORKSPACE as ACTIVE, selectDesktopView } from '../modules/workbench-navigation.mjs'
import { waitForValue, withTimeout } from '../modules/wait.mjs'
import {
  OTHER_TASK_PROMPT,
  OTHER_TASK_REPLY,
  verifyQuestionDiscussionTabs,
} from '../modules/question-discussion-tabs.mjs'
import {
  SOURCE_LOOKUP_PROMPT,
  SOURCE_LOOKUP_REPLY,
  SOURCE_LOOKUP_SEED_PROMPT,
  verifyQuestionDiscussionSourceLookup,
} from '../modules/question-discussion-source-lookup.mjs'

const PROMPT = '请帮我整理本周项目进展，先确定周报的接收范围。'
const AWAY_PROMPT = '本周完成了 2 项功能和 3 项修复，先汇总交付数量。'
const AWAY_SUMMARY = '本周共交付 5 项，周报草稿已整理。'
const AWAY_TOGGLE = '[data-testid="workbench-status-bar"] [data-testid="workbench-away-mode"]'
const MULTI_PROMPT = `${PROMPT} 还要确定发送时间。`
const LONG_QUESTION =
  '当项目周报包含尚未公开的产品计划、跨团队协作进展和需要负责人确认的风险事项时，应该在什么时间向不同接收范围发送以及如何确认发送前已经完成敏感信息检查？'
const QUESTION = '项目周报应该发给谁？'
const FOLLOW_UP = '如果有敏感事项呢？请给出可以回填的结论。'
const ADVICE =
  '建议先发给项目成员。这样能覆盖协作需要，也能减少不必要的信息扩散。你更关心协作效率，还是敏感信息的保护？'
const CONCLUSION = '周报仅发送给项目成员，敏感事项只保留给项目负责人。'
const COMPLETE = '已确认接收范围，将按这个结论继续整理周报。'
const SELECTED = '周报仅发送给项目成员'
const FILL_SELECTION = '[data-testid="fill-selection-to-answer-button"]'
const ORDINARY_MESSAGE = '先只整理，不发送周报。'
const DIALOG = '[aria-hidden="false"] > [data-testid="question-discussion-dialog"]'
const SIDE = `${DIALOG} [data-testid="question-discussion-conversation"]`
const PAGE = `${ACTIVE} [data-testid="runtime-interactions-page"]`
const CARD = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="request-user-input-card"]`
const callId = 'question-discussion-audience'

async function waitForIdleSleepPolicy(control, blocked) {
  await waitForValue(
    async () =>
      JSON.parse(await control.command('getDesktopRuntimeDiagnostics', 'body')).systemSleepBlocked,
    active => active === blocked,
    blocked
      ? 'Away mode must prevent idle sleep after the task finishes'
      : 'The idle workbench must release its sleep blocker',
    DEFAULT_STEP_TIMEOUT_MS
  )
}

function assertModelAwayMode(body, away) {
  const questions = wireDeclarations(body, 'responses').map(nativeQuestionName).filter(Boolean)
  if (away) {
    assert.match(body.instructions, /Wework away mode/)
    assert.deepEqual(questions, [], 'The next model request must omit both question tools')
    assert.doesNotMatch(modelRequestTexts(body, 'user'), /^Question answers:/m)
  } else {
    assert.doesNotMatch(body.instructions ?? '', /Wework away mode/)
    assert.ok(
      questions.includes('request_user_input_async'),
      'The native question tool must be available'
    )
  }
}

function createAwayModeStory() {
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  return {
    async respond(body) {
      const output = toolOutputText(body, 'weekly-total')
      if (output === null) {
        assertModelAwayMode(body, false)
        started.resolve()
        await resume.promise
        return selectedToolCall('weekly-total', {
          codeMode: selectProgrammaticExec(body, 'text(2 + 3)'),
        })
      }
      assert.equal(output.trim(), '5', 'The original task must keep running its tools')
      assertModelAwayMode(body, true)
      return [assistantMessage(AWAY_SUMMARY)]
    },
    async verify(control, captureScreenshot) {
      async function setAwayOptions(preventSleep, pauseQuestions, screenshot) {
        await control.command('clickWhenEnabled', AWAY_TOGGLE)
        try {
          for (const [option, checked] of Object.entries({ preventSleep, pauseQuestions })) {
            const selector = '[data-testid="workbench-away-mode-' + option + '"]'
            await control.command('waitFor', selector, { visible: true })
            const current = await control.command('getAttribute', selector, {
              value: 'aria-checked',
            })
            if (current !== String(checked)) {
              await control.command('clickWhenEnabled', selector)
            }
            await control.command('waitFor', selector + '[aria-checked="' + checked + '"]', {
              visible: true,
            })
          }
          if (screenshot) {
            await waitForIdleSleepPolicy(control, preventSleep)
            await captureScreenshot(control, screenshot, 'body')
          }
        } finally {
          const expanded = await control.command('getAttribute', AWAY_TOGGLE, {
            value: 'aria-expanded',
          })
          if (expanded === 'true') await control.command('clickWhenEnabled', AWAY_TOGGLE)
        }
      }
      await waitForIdleSleepPolicy(control, false)
      await setAwayOptions(true, false, 'away-01-sleep.png')
      try {
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: AWAY_PROMPT })
        await control.command(
          'clickWhenEnabled',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
        )
        await withTimeout(started.promise, DEFAULT_STEP_TIMEOUT_MS, 'Weekly summary did not start')
        await setAwayOptions(false, true)
      } finally {
        resume.resolve()
      }
      let taskId
      try {
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
          {
            text: AWAY_SUMMARY,
            visible: true,
          }
        )
        const settled = await waitForWorkbenchDebugState(
          control,
          snapshot => snapshot.pane?.currentRuntimeTask?.taskId && !snapshot.pane.status.isBusy,
          'The summary must finish without waiting for user input'
        )
        await control.command('waitFor', CARD, { visible: false })
        await setAwayOptions(false, true, 'away-02-questions.png')
        await setAwayOptions(true, true, 'question-discussion-06a-away-mode.png')
        taskId = settled.pane.currentRuntimeTask.taskId
      } finally {
        await setAwayOptions(false, false, 'away-04-off.png')
      }
      await waitForIdleSleepPolicy(control, false)
      return taskId
    },
  }
}

async function verifyPendingQuestionLayout(control) {
  await control.command('waitFor', `${PAGE} [data-testid="interaction-answer-1"]`, {
    visible: true,
  })
  const elements = JSON.parse(
    await control.command(
      'getElementMetrics',
      `${PAGE} :is([data-testid="interaction-question-heading"], [data-testid="interaction-question"], [data-testid^="interaction-answer-"])`
    )
  )
  assert.equal(elements.length, 4, 'Expected the task title, question and two reply options')
  const [heading, question, first, second] = elements
  for (const element of elements) {
    assert.ok(
      element.width > 0 &&
        element.left >= 0 &&
        element.right <= element.viewportWidth + 1 &&
        element.scrollWidth <= element.clientWidth + 1,
      `${element.testId} must fit the detail pane without clipping`
    )
  }
  assert.ok(
    heading.bottom <= question.top &&
      question.bottom <= first.top &&
      Math.abs(question.left - first.left) <= 1,
    'The question and replies must share a reading column below the source'
  )
  assert.ok(
    first.right <= second.left && Math.abs(first.top - second.top) <= 1,
    'The two short reply options must fit side by side on desktop'
  )
}

export function createDesktopScenario({
  codexSqliteHome,
  executorHome,
  workspacePath,
  resultDir,
  captureScreenshot,
  workbenchReadyTimeoutMs,
  modelResponseTimeoutMs,
}) {
  let active = false
  let discussionCalls = 0
  let finalAnswers = 0
  let ordinaryAnswers = 0
  let firstToolName
  let nativeSourceOptions
  const awayMode = createAwayModeStory()
  const answerEditor = createQuestionAnswerEditorRegression({ workspacePath })
  return {
    async prepareApp({ appEnvironment, codexHome }) {
      nativeSourceOptions = { appEnvironment, codexHome, codexSqliteHome }
    },
    async handleHttp(request, response, url) {
      if (
        !active ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const text = JSON.stringify(body.input ?? body.messages ?? [])
      if (
        !text.includes(AWAY_PROMPT) &&
        !text.includes(PROMPT) &&
        !text.includes(QUESTION) &&
        !text.includes(OTHER_TASK_PROMPT) &&
        !text.includes(SOURCE_LOOKUP_PROMPT) &&
        !text.includes(ANSWER_EDITOR_PROMPT) &&
        !text.includes(SOURCE_LOOKUP_SEED_PROMPT)
      )
        return false
      const id = `discussion-${Date.now()}`
      let events
      if (lastUserMessageBody(body).includes(AWAY_PROMPT)) {
        events = await awayMode.respond(body)
      } else if (text.includes(ANSWER_EDITOR_PROMPT)) {
        events = answerEditor.respond(body)
      } else if (text.includes(SOURCE_LOOKUP_PROMPT)) {
        events = [assistantMessage(SOURCE_LOOKUP_REPLY)]
      } else if (text.includes(SOURCE_LOOKUP_SEED_PROMPT)) {
        events = [assistantMessage('已准备跨 provider 的原始会话。')]
      } else if (text.includes(OTHER_TASK_PROMPT)) {
        events = [assistantMessage(OTHER_TASK_REPLY)]
      } else if (
        text.includes('Side conversation boundary.') ||
        text.includes('我对下面的问题还拿不准')
      ) {
        discussionCalls += 1
        events = [assistantMessage(text.includes(FOLLOW_UP) ? CONCLUSION : ADVICE)]
      } else if (text.includes(ORDINARY_MESSAGE)) {
        ordinaryAnswers += 1
        events = [assistantMessage(COMPLETE)]
      } else if (!requestContainsToolOutput(body, callId)) {
        if (text.includes(MULTI_PROMPT)) assertModelAwayMode(body, false)
        const tool = selectTool(body, 'request_user_input_async', {
          questions: [
            { title: QUESTION, options: ['项目成员', '全公司'] },
            ...(text.includes(MULTI_PROMPT)
              ? [{ title: LONG_QUESTION, options: ['确认后发送', '定时发送'] }]
              : []),
          ],
        })
        firstToolName = tool.name
        events = selectedToolCall(callId, tool)
      } else if (text.includes(CONCLUSION)) {
        finalAnswers += 1
        events = [assistantMessage(COMPLETE)]
      } else {
        events = [assistantMessage('接收范围还未确定，等待你的确认。')]
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      active = true
      const capabilities = join(executorHome, 'capabilities')
      await mkdir(capabilities, { recursive: true })
      await writeFile(
        join(capabilities, 'model-catalog-overrides.json'),
        JSON.stringify([
          {
            slug: DEFAULT_MODEL_ID,
            fields: { experimental_supported_tools: ['request_user_input_async'] },
          },
        ])
      )
      await rm(join(executorHome, 'codex', 'models_cache.json'), { force: true })
      await control.command('waitFor', '[data-testid="new-chat-button"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await control.command('click', '[data-testid="new-chat-button"]')
      const workspace = join(workspacePath, 'question-discussion')
      await mkdir(workspace, { recursive: true })
      await createSingleRootLocalProject(control, workspace, '周报范围讨论')
      await selectE2EModel(control)
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: PROMPT })
      await control.command(
        'clickWhenEnabled',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
      )
      await control.command('waitFor', CARD, { text: QUESTION, visible: true })
      const original = await waitForWorkbenchDebugState(
        control,
        snapshot => snapshot.pane?.currentRuntimeTask?.taskId && !snapshot.pane.status.isBusy,
        'The original question must remain pending after its turn settles'
      )
      const source = original.pane.currentRuntimeTask
      await verifyQuestionDiscussionSourceLookup(control, { ...nativeSourceOptions, source })
      await captureScreenshot(control, 'question-discussion-01-original-question.png', 'body')
      const draftAnswer = `${CARD} [data-testid="request-user-input-custom-question_1"]`
      await control.command('fill', draftAnswer, { value: '只发给项目成员，先讨论敏感事项。' })
      await control.command('click', `${CARD} [data-testid="request-user-input-ignore-button"]`)
      const expandQuestion = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="request-user-input-expand"]`
      await control.command('waitFor', expandQuestion, { visible: true, text: QUESTION })
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, { visible: true })
      await captureScreenshot(control, 'question-discussion-01a-collapsed-question.png', 'body')
      await control.command('click', expandQuestion)
      assert.equal(
        await control.command('getValue', draftAnswer),
        '只发给项目成员，先讨论敏感事项。'
      )
      await control.command('press', draftAnswer, { key: 'Escape' })
      await control.command('waitFor', expandQuestion, { visible: true })
      await control.command('click', expandQuestion)
      assert.equal(
        await control.command('getValue', draftAnswer),
        '只发给项目成员，先讨论敏感事项。'
      )
      assert.equal(finalAnswers, 0, 'Folding and reopening cannot cancel or answer the question')
      const discussButton = `${CARD} [data-testid="request-user-input-discuss"]`
      await control.command('nativePress', discussButton, { key: 'Enter' })
      const sideComposer = `${SIDE} [data-testid="chat-message-input"]`
      await control.command('waitFor', sideComposer, { visible: true })
      await waitForValue(
        () => control.command('getActiveElementTestId', 'body'),
        activeId => activeId === 'question-discussion-dialog',
        'Opening the discussion panel must move focus into the dialog once interactive',
        DEFAULT_STEP_TIMEOUT_MS
      )
      await control.command('nativePress', `${DIALOG}:focus`, { key: 'Escape' })
      await control.command('waitFor', DIALOG, { visible: false })
      await waitForValue(
        () => control.command('getActiveElementTestId', 'body'),
        activeId => activeId === 'request-user-input-discuss',
        'Closing the discussion panel with Escape must restore focus to the opener button',
        DEFAULT_STEP_TIMEOUT_MS
      )
      await control.command('click', discussButton)
      await control.command('waitFor', sideComposer, { visible: true })
      await waitForValue(
        () => control.command('getActiveElementTestId', 'body'),
        activeId => activeId === 'question-discussion-dialog',
        'Reopening the discussion panel must move focus into the dialog again',
        DEFAULT_STEP_TIMEOUT_MS
      )
      const prepared = await control.command('getValue', sideComposer)
      assert.ok(prepared.includes(QUESTION), 'Opening should prepare an editable question')
      assert.equal(discussionCalls, 0, 'Opening must not send a model request')
      await control.command(
        'waitFor',
        '[data-testid="toggle-right-workspace-panel-button"]:not(:disabled)',
        { visible: true }
      )
      await captureScreenshot(control, 'question-discussion-02a-unsent-prompt.png', 'body')
      const editedPrompt = `${QUESTION} 请先讨论项目成员方案。`
      await control.command('fill', sideComposer, { value: editedPrompt })
      await control.command('press', 'body', {
        key: process.platform === 'darwin' ? 'Meta+t' : 'Control+t',
      })
      await control.command('waitFor', DIALOG, { visible: false })
      await control.command('waitFor', '[data-testid="workspace-browser-url-input"]', {
        visible: true,
      })
      await captureScreenshot(control, 'question-discussion-02a2-browser-shortcut.png', 'body')
      assert.equal(discussionCalls, 0, 'Switching panels must not send the prepared prompt')
      await control.command('click', '[data-testid="toggle-right-workspace-panel-button"]')
      await control.command('click', `${CARD} [data-testid="request-user-input-discuss"]`)
      await control.command('waitFor', sideComposer, {
        text: '请先讨论项目成员方案。',
        visible: true,
      })
      assert.equal(await control.command('getValue', sideComposer), editedPrompt)
      await captureScreenshot(control, 'question-discussion-02a3-restored-draft.png', 'body')
      await verifyQuestionDiscussionTabs({
        control,
        source,
        dialog: DIALOG,
        composer: sideComposer,
        draft: editedPrompt,
        captureScreenshot,
      })
      assert.equal(discussionCalls, 0, 'Task and tab switching must not send the prepared prompt')
      await control.command('click', `${DIALOG} [data-testid="question-discussion-close"]`)
      await openInteractionInbox(control)
      await control.command('waitFor', `${PAGE} [data-testid="interaction-list-item"]`, {
        text: QUESTION,
        visible: true,
      })
      await control.command('click', `${PAGE} [data-testid="interaction-list-item"]`, {
        text: QUESTION,
      })
      await verifyPendingQuestionLayout(control)
      await control.command('clickWhenEnabled', `${PAGE} [data-testid="interaction-discuss"]`)
      await control.command('waitFor', sideComposer, {
        text: '请先讨论项目成员方案。',
        visible: true,
      })
      assert.equal(
        await control.command('getValue', sideComposer),
        editedPrompt,
        'Unsent edits must be shared across entry points'
      )
      assert.equal(discussionCalls, 0, 'Cross-entry draft editing must not send')
      await captureScreenshot(control, 'question-discussion-02b-shared-unsent-prompt.png', 'body')
      await control.command('click', `${DIALOG} [data-testid="question-discussion-close"]`)
      await selectDesktopView(control, 'auxiliary', DEFAULT_STEP_TIMEOUT_MS)
      await control.command(
        'clickWhenEnabled',
        `${PAGE} [data-testid="interaction-open-original"]`,
        { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
      )
      await control.command('waitFor', CARD, { text: QUESTION, visible: true })
      await control.command('click', `${CARD} [data-testid="request-user-input-discuss"]`)
      await control.command('waitFor', sideComposer, {
        text: '请先讨论项目成员方案。',
        visible: true,
      })
      await control.command('clickWhenEnabled', `${SIDE} [data-testid="send-message-button"]`)
      await control.command('waitFor', `${SIDE} [data-testid="message-assistant"]`, {
        text: ADVICE,
        visible: true,
      })
      assert.equal(finalAnswers, 0, 'Opening discussion cannot answer the original question')
      const [originalCard] = JSON.parse(await control.command('getElementMetrics', CARD))
      const [discussionPanel] = JSON.parse(await control.command('getElementMetrics', DIALOG))
      assert.ok(
        originalCard.right <= discussionPanel.left + 1,
        'Discussion must sit beside the original question without covering it'
      )
      await captureScreenshot(control, 'question-discussion-02-discuss-options.png', 'body')
      await control.command('fill', sideComposer, { value: FOLLOW_UP })
      await control.command('clickWhenEnabled', `${SIDE} [data-testid="send-message-button"]`)
      await control.command('waitFor', `${SIDE} [data-testid="message-assistant"]`, {
        text: CONCLUSION,
        visible: true,
      })
      await captureScreenshot(control, 'question-discussion-03-follow-up.png', 'body')
      await control.command('click', `${DIALOG} [data-testid="question-discussion-close"]`)
      // Reach the actual pending-work page through its native tab entry.
      await openInteractionInbox(control)
      await control.command('waitFor', `${PAGE} [data-testid="interaction-list-item"]`, {
        text: QUESTION,
        visible: true,
      })
      await control.command('click', `${PAGE} [data-testid="interaction-list-item"]`, {
        text: QUESTION,
      })
      await control.command('clickWhenEnabled', `${PAGE} [data-testid="interaction-discuss"]`)
      await control.command('waitFor', `${SIDE} [data-testid="message-assistant"]`, {
        text: CONCLUSION,
        visible: true,
      })
      assert.equal(discussionCalls, 2, 'Both entry points must reuse the same two-turn discussion')
      await captureScreenshot(control, 'question-discussion-04-pending-work-reopen.png', 'body')
      const previousSize = await control.command('setMainWindowSize', 'body', {
        value: JSON.stringify({ width: 480, height: 760 }),
      })
      const narrow = await waitForElementWidth(
        control,
        DIALOG,
        width => width <= 480,
        'narrow discussion'
      )
      assert.ok(
        narrow.scrollWidth <= narrow.clientWidth,
        'The discussion must not overflow horizontally'
      )
      await control.command('selectText', `${SIDE} [data-testid="message-assistant"]`, {
        value: SELECTED,
      })
      await control.command('waitFor', FILL_SELECTION, { visible: true })
      const [fillButton] = JSON.parse(await control.command('getElementMetrics', FILL_SELECTION))
      assert.ok(
        fillButton.left >= 0 &&
          fillButton.right <= fillButton.viewportWidth &&
          fillButton.bottom <= fillButton.viewportHeight,
        'Selected-text fill must stay reachable on a narrow screen'
      )
      await captureScreenshot(control, 'question-discussion-04a-narrow.png', 'body')
      await control.command('clickAt', 'body', {
        value: JSON.stringify({
          x: fillButton.left + fillButton.width / 2,
          y: fillButton.top + fillButton.height / 2,
        }),
      })
      await control.command('waitFor', DIALOG, { visible: false })
      await control.command(
        'waitFor',
        `${CARD} [data-testid="request-user-input-custom-question_1"]`,
        { visible: true }
      )
      await captureScreenshot(control, 'question-discussion-04a2-narrow-answer.png', 'body')
      await control.command('setMainWindowSize', 'body', { value: previousSize })
      await control.command(
        'clickWhenEnabled',
        `${CARD} [data-testid="request-user-input-discuss"]`
      )
      await waitForElementWidth(
        control,
        DIALOG,
        width => Math.abs(width - discussionPanel.width) < 1,
        'restored sidebar discussion'
      )
      await control.command('click', `${DIALOG} [data-testid="question-discussion-close"]`)
      await control.command('navigate', 'body', { value: '/settings/appearance' })
      await control.command('clickWhenEnabled', '[data-testid="appearance-mode-dark"]')
      await control.command('waitFor', 'html[data-theme="dark"]')
      await control.command('navigate', 'body', { value: '/pending-interactions' })
      await control.command('clickWhenEnabled', `${PAGE} [data-testid="interaction-discuss"]`)
      await control.command('waitFor', `${SIDE} [data-testid="message-assistant"]`, {
        text: CONCLUSION,
        visible: true,
      })
      await captureScreenshot(control, 'question-discussion-04b-dark.png', 'body')
      await control.command('selectText', `${SIDE} [data-testid="message-assistant"]`, {
        value: SELECTED,
      })
      await control.command('clickWhenEnabled', FILL_SELECTION)
      // The earlier fill already has SELECTED; only closing proves the async revalidation finished.
      await control.command('waitFor', DIALOG, { visible: false })
      const answer = `${CARD} [data-testid="request-user-input-custom-question_1"]`
      await control.command('waitFor', answer, { visible: true })
      assert.equal(await control.command('getValue', answer), SELECTED)
      await control.command('fill', answer, { value: CONCLUSION })
      assert.equal(await control.command('getValue', `${ACTIVE} ${answer}`), CONCLUSION)
      assert.equal(finalAnswers, 0, 'Filling a draft cannot submit it')
      await captureScreenshot(control, 'question-discussion-05-editable-answer.png', 'body')
      await control.command(
        'clickWhenEnabled',
        `${CARD} [data-testid="request-user-input-submit-button"]`
      )
      await selectDesktopView(control, 'auxiliary', DEFAULT_STEP_TIMEOUT_MS)
      await control.command('waitFor', `${PAGE} [data-testid="interactions-pending-count"]`, {
        text: '0',
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await selectDesktopView(control, 'task', DEFAULT_STEP_TIMEOUT_MS)
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
        { text: COMPLETE, visible: true }
      )
      assert.equal(finalAnswers, 1, 'The original task must receive exactly one confirmed answer')
      const final = await waitForWorkbenchDebugState(
        control,
        snapshot =>
          snapshot.pane?.currentRuntimeTask?.taskId === source.taskId &&
          !snapshot.pane.status.isBusy,
        'The original task must continue after receiving the answer'
      )
      assert.equal(final.pane.currentRuntimeTask.taskId, source.taskId)
      assert.ok(firstToolName, 'The question must originate from the real model tool protocol')
      await captureScreenshot(control, 'question-discussion-06-original-resumed.png', 'body')
      await control.command('click', '[data-testid="new-chat-button"]')
      const ordinaryWorkspace = join(workspacePath, 'question-collapse-send')
      await mkdir(ordinaryWorkspace, { recursive: true })
      await createSingleRootLocalProject(control, ordinaryWorkspace, '收起问题后继续沟通')
      await selectE2EModel(control)
      const summaryTaskId = await awayMode.verify(control, captureScreenshot)
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: MULTI_PROMPT })
      await control.command(
        'clickWhenEnabled',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
      )
      await control.command('waitFor', CARD, {
        text: QUESTION,
        visible: true,
        timeoutMs: modelResponseTimeoutMs,
      })
      await waitForWorkbenchDebugState(
        control,
        snapshot => snapshot.pane?.currentRuntimeTask?.taskId === summaryTaskId,
        'The same task must be able to ask questions after leaving away mode'
      )
      await captureScreenshot(control, 'away-05-restored.png', 'body')
      await control.command(
        'clickWhenEnabled',
        `${CARD} [data-testid="request-user-input-discuss"]`
      )
      const multiSize = await control.command('setMainWindowSize', 'body', {
        value: JSON.stringify({ width: 480, height: 760 }),
      })
      await waitForElementWidth(
        control,
        DIALOG,
        width => width <= 480,
        'multi-question narrow sidebar'
      )
      const target = `${DIALOG} [data-testid="question-discussion-question"]`
      await control.command('select', target, { value: 'question_2' })
      assert.equal(
        await control.command('getValueWhenReady', target, { visible: true, text: LONG_QUESTION }),
        'question_2',
        'The narrow discussion selector must show the second question and retain its value'
      )
      assert.equal(
        await control.command('getText', `${DIALOG} > header p`),
        LONG_QUESTION,
        'The discussion header must follow the selected long question'
      )
      const [selectBounds] = JSON.parse(await control.command('getElementMetrics', target))
      assert.ok(
        selectBounds.left >= 0 && selectBounds.right <= selectBounds.viewportWidth,
        'Long target questions must fit the narrow sidebar'
      )
      await captureScreenshot(control, 'question-discussion-08-multi-question-narrow.png', 'body')
      assert.equal(discussionCalls, 2, 'Opening a second question must only prefill its composer')
      await control.command('click', `${DIALOG} [data-testid="question-discussion-close"]`)
      await control.command('setMainWindowSize', 'body', { value: multiSize })
      await control.command('click', `${CARD} [data-testid="request-user-input-ignore-button"]`)
      await control.command('waitFor', expandQuestion, { visible: true })
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: ORDINARY_MESSAGE })
      await control.command(
        'clickWhenEnabled',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
      )
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
        { text: COMPLETE, visible: true }
      )
      await control.command('waitFor', expandQuestion, { visible: false })
      await control.command('waitFor', CARD, { visible: false })
      assert.equal(
        ordinaryAnswers,
        1,
        'Only a delivered ordinary message should dismiss the old question'
      )
      await captureScreenshot(
        control,
        'question-discussion-07-message-dismissed-question.png',
        'body'
      )
      await writeFile(
        join(resultDir, 'question-discussion-user-story.json'),
        JSON.stringify(
          { source, discussionCalls, finalAnswers, ordinaryAnswers, result: 'passed' },
          null,
          2
        )
      )
      await answerEditor.verify(control)
      active = false
    },
  }
}
