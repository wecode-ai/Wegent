import assert from 'node:assert/strict'
import { readRawRequestBody } from '../modules/response-protocol.mjs'
import {
  waitForHighlightedHistoryMatch,
  waitForHistorySearchCount,
} from '../modules/terminal-history-search.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import {
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  DEFAULT_STEP_TIMEOUT_MS,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'

const RIGHT_BLANK_MODEL_ID = 'gpt-6.1-sol'
const RIGHT_BLANK_MODEL_LABEL = 'GPT-6.1 Sol'
const RIGHT_BLANK_REASONING_EFFORT = 'high'

const SEED_PROMPT = 'SPLIT_SCOPE_SEED_TASK'
const LEFT_PLAIN_PROMPT_1 = 'LEFT_ONLY_TEXT_NO_ATTACH_1'
const LEFT_PLAIN_PROMPT_2 = 'LEFT_ONLY_TEXT_NO_ATTACH_2'
const RIGHT_BLANK_DRAFT = 'RIGHT_BLANK_UNSENT_DRAFT'
const RIGHT_BLANK_SEND_PROMPT = 'RIGHT_BLANK_SEND_WITH_ATTACH'
const RIGHT_RETRY_PROMPT = 'RIGHT_BLANK_FAIL_THEN_RECOVER'

const BLANK_ATTACHMENT_NAME = 'cross-pane-blank-only.txt'
const BLANK_ATTACHMENT_CONTENT = 'BLANK_PANE_SECRET_PAYLOAD_2026'
const SECOND_ATTACHMENT_NAME = 'cross-pane-second.txt'
const SECOND_ATTACHMENT_CONTENT = 'BLANK_PANE_SECOND_PAYLOAD_2026'
const RECOVERY_ATTACHMENT_NAME = 'recovery-attachment.txt'
const RECOVERY_ATTACHMENT_CONTENT = 'RECOVERY_PANE_PAYLOAD_2026'

const MODEL_RESPONSE_TIMEOUT_MS = Math.max(DEFAULT_STEP_TIMEOUT_MS, 30_000)
const KNOWN_PROMPTS = [
  SEED_PROMPT,
  LEFT_PLAIN_PROMPT_1,
  LEFT_PLAIN_PROMPT_2,
  RIGHT_BLANK_SEND_PROMPT,
  RIGHT_RETRY_PROMPT,
]

function sseResponse(response, id, text) {
  const events = [
    { type: 'response.created', response: { id } },
    {
      type: 'response.output_item.done',
      item: {
        id: `${id}-message`,
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text, annotations: [] }],
      },
    },
    {
      type: 'response.completed',
      response: { id, usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } },
    },
  ]
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  response.end(
    events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  )
}

function serializedUserTurn(parsed) {
  const input = Array.isArray(parsed.input) ? parsed.input : []
  const userTurns = input.filter(item => item.role === 'user')
  return JSON.stringify(userTurns.at(-1)?.content ?? [])
}

async function splitRightIntoBlankPane(control, uiTimeoutMs) {
  await control.command('waitFor', '[data-testid^="workbench-pane-menu-"]', {
    timeoutMs: uiTimeoutMs,
    visible: true,
  })
  await control.command('click', '[data-testid^="workbench-pane-menu-"]')
  await control.command('waitFor', '[data-testid^="workbench-split-right-"]', {
    timeoutMs: uiTimeoutMs,
    visible: true,
  })
  await control.command('click', '[data-testid^="workbench-split-right-"]')
  await control.command('waitFor', '[data-testid^="workbench-empty-pane-"]', {
    timeoutMs: uiTimeoutMs,
    visible: true,
  })
  await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]', {
    timeoutMs: uiTimeoutMs,
  })
  const blankPaneSelector = '[data-workbench-pane-host^="blank:"]'
  await control.command('waitFor', `${blankPaneSelector} [data-testid="chat-message-input"]`, {
    timeoutMs: uiTimeoutMs,
    visible: true,
  })
  return blankPaneSelector
}

async function focusExistingTaskPane(control, paneSelector, taskId, uiTimeoutMs) {
  await control.command(
    'click',
    `[data-testid^="workbench-pane-"]:has(${paneSelector}) [data-testid^="workbench-pane-title-"]`
  )
  await waitForWorkbenchDebugState(
    control,
    snapshot => snapshot.workbench?.currentRuntimeTask?.taskId === taskId,
    `Expected active runtime task ${taskId} after focusing its pane`,
    uiTimeoutMs
  )
}

async function focusBlankPane(control, paneSelector, uiTimeoutMs) {
  await control.command(
    'click',
    `[data-testid^="workbench-pane-"]:has(${paneSelector}) [data-testid^="workbench-pane-title-"]`
  )
  await control.command(
    'waitFor',
    `[data-testid^="workbench-pane-"][data-focused="true"]:has(${paneSelector})`,
    { timeoutMs: uiTimeoutMs }
  )
}

async function verifySplitFind(control, left, right, timeoutMs) {
  const primary = process.platform === 'darwin' ? 'Meta' : 'Control'
  const composer = '[data-testid="chat-message-input"]'
  const side = `${right.pane} [data-testid="right-workspace-chat-panel"] ${composer}`
  const input = '[data-testid="conversation-find-input"]'
  const openFind = async target => {
    await control.command('nativePress', target, { key: `${primary}+F` })
    await control.command('waitFor', input + ':focus', { visible: true, timeoutMs })
    assert.equal(Number(await control.command('getElementCount', input)), 1)
  }

  await control.command('nativePress', `${right.pane} ${composer}`, { key: `${primary}+Alt+S` })
  await control.command('waitFor', side, { visible: true, timeoutMs })
  await openFind(side)
  await control.command('fill', input, { value: right.reply })
  await waitForHistorySearchCount(control, '0 ', timeoutMs)

  const focusSideFromLeft = async () => {
    await focusExistingTaskPane(control, left.pane, left.taskId, timeoutMs)
    await control.command('waitFor', input, { visible: false, timeoutMs })
    await control.command('focus', side)
  }
  const waitForRight = () =>
    waitForWorkbenchDebugState(
      control,
      snapshot => snapshot.workbench?.currentRuntimeTask?.taskId === right.taskId,
      'Expected the side chat interaction to activate its pane',
      timeoutMs
    )

  // Keyboard focus alone must not activate a pane. A direct find request must.
  await focusSideFromLeft()
  await control.command('waitFor', 'section[data-focused="true"]:has(' + left.pane + ')', {
    timeoutMs,
  })
  await openFind(side + ':focus')
  await waitForRight()
  assert.equal(await control.command('getValue', input), right.reply)

  // Leave find open while switching panes. A title is outside both conversation surfaces.
  for (const { pane, taskId, reply } of [left, right]) {
    await focusExistingTaskPane(control, pane, taskId, timeoutMs)
    await control.command('waitFor', input, { visible: false, timeoutMs })
    await openFind(
      `section[data-focused="true"]:has(${pane}) [data-testid^="workbench-pane-title-"]`
    )
    await control.command('fill', input, { value: reply })
    await waitForHighlightedHistoryMatch(
      control,
      reply,
      timeoutMs,
      `${pane} [data-testid="assistant-message-content"]`
    )
  }
  // A restored main search must not take focus back from the side composer.
  await focusSideFromLeft()
  await control.command('pointerClick', side)
  await waitForRight()
  await control.command('waitFor', input, { visible: true, timeoutMs })
  assert.equal(await control.command('getValue', input), right.reply)
  await openFind(side + ':focus')
  assert.equal(await control.command('getValue', input), '')
  await control.command('nativePress', input, { key: 'Escape' })
  await control.command('waitFor', input, { visible: false, timeoutMs })
  await control.command('waitFor', side, { visible: true, timeoutMs })
}

export function createDesktopScenario({ captureScreenshot, workspacePath, uiTimeoutMs }) {
  const recordedRequests = new Map()
  let retryFailuresRemaining = 1
  let responseSequence = 0

  return {
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname)) {
        return false
      }
      const body = await readRawRequestBody(request)
      const parsed = JSON.parse(body)
      const lastTurn = serializedUserTurn(parsed)
      const fullPayload = JSON.stringify(parsed.input ?? [])
      const marker =
        KNOWN_PROMPTS.find(prompt => lastTurn.includes(prompt)) ??
        (fullPayload.includes(RIGHT_RETRY_PROMPT) ? RIGHT_RETRY_PROMPT : undefined)
      if (!marker) return false

      const attempts = recordedRequests.get(marker) ?? []
      attempts.push({
        lastTurn,
        fullPayload,
        model: parsed.model ?? null,
        reasoningEffort: parsed.reasoning?.effort ?? null,
      })
      recordedRequests.set(marker, attempts)

      if (marker === RIGHT_RETRY_PROMPT && retryFailuresRemaining > 0) {
        retryFailuresRemaining -= 1
        response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        response.end(
          JSON.stringify({
            error: {
              message: 'Simulated model rejection for split blank pane recovery',
              type: 'invalid_request_error',
            },
          })
        )
        return true
      }

      responseSequence += 1
      sseResponse(response, `split-scope-${responseSequence}`, `${marker}_DONE`)
      return true
    },

    async verify(control) {
      await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-task"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command(
        'waitFor',
        '[data-testid="workspace-tab-select-fixed-task"][aria-selected="true"]',
        { timeoutMs: uiTimeoutMs }
      )
      await createSingleRootLocalProject(control, workspacePath, 'split-pane-attachment-scope')
      await selectE2EModel(control)

      // 1. Seed an existing runtime task in the left pane.
      await control.command('fill', '[data-testid="chat-message-input"]', { value: SEED_PROMPT })
      await control.command('clickWhenEnabled', '[data-testid="send-message-button"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: `${SEED_PROMPT}_DONE`,
        timeoutMs: MODEL_RESPONSE_TIMEOUT_MS,
      })

      const seededSnapshot = await waitForWorkbenchDebugState(
        control,
        snapshot => Boolean(snapshot.workbench?.currentRuntimeTask?.taskId),
        'Seeded runtime task did not become active',
        uiTimeoutMs
      )
      const [seededRecorded] = recordedRequests.get(SEED_PROMPT) ?? []
      assert.ok(seededRecorded, 'Model did not receive the seeded left task prompt')
      assert.equal(
        seededRecorded.model,
        DEFAULT_MODEL_ID,
        `Seeded left task did not use ${DEFAULT_MODEL_ID} (got ${seededRecorded.model})`
      )
      const leftBaselineEffort = seededRecorded.reasoningEffort
      const leftTask = seededSnapshot.workbench.currentRuntimeTask
      const leftScopeKey = `runtime:${leftTask.deviceId}:${leftTask.taskId}`
      const leftPane = `[data-workbench-pane-host="${leftScopeKey}"]`
      await control.command('waitFor', `${leftPane} [data-testid="chat-message-input"]`, {
        timeoutMs: uiTimeoutMs,
        visible: true,
      })

      // 2. Split right and open a blank new conversation beside the existing task.
      const rightBlankPane = await splitRightIntoBlankPane(control, uiTimeoutMs)

      // 3. Focus the left existing task so workbench.projectChat.scopeKey points to leftTask.
      await focusExistingTaskPane(control, leftPane, leftTask.taskId, uiTimeoutMs)

      // Switch both the model and reasoning effort inside the RIGHT blank pane while leftTask is active.
      // This must bind only to the blank pane's own scope and never mutate leftTask's model or options.
      await selectE2EModel(control, RIGHT_BLANK_MODEL_ID, RIGHT_BLANK_MODEL_LABEL, rightBlankPane)
      await control.command(
        'clickWhenEnabled',
        `${rightBlankPane} [data-testid="model-selector-button"]`,
        { timeoutMs: uiTimeoutMs, visible: true }
      )
      await control.command(
        'waitFor',
        `[data-testid="model-control-reasoning-${RIGHT_BLANK_REASONING_EFFORT}"]`,
        { timeoutMs: uiTimeoutMs, visible: true }
      )
      await control.command(
        'click',
        `[data-testid="model-control-reasoning-${RIGHT_BLANK_REASONING_EFFORT}"]`
      )
      await control.command('press', 'body', { key: 'Escape' })
      await focusExistingTaskPane(control, leftPane, leftTask.taskId, uiTimeoutMs)
      const leftModelLabel = await control.command(
        'getText',
        `${leftPane} [data-testid="model-selector-button"]`
      )
      assert.ok(
        leftModelLabel.includes(DEFAULT_MODEL_LABEL) || leftModelLabel.includes('GPT-5.6 Luna'),
        `Left task model selector changed after right blank pane model switch: ${leftModelLabel}`
      )
      const rightModelLabel = await control.command(
        'getText',
        `${rightBlankPane} [data-testid="model-selector-button"]`
      )
      assert.ok(
        rightModelLabel.includes(RIGHT_BLANK_MODEL_LABEL),
        `Right blank pane model selector did not retain ${RIGHT_BLANK_MODEL_LABEL}: ${rightModelLabel}`
      )

      // Upload a file into the RIGHT blank pane while leftTask is active.
      await control.command(
        'selectFile',
        `${rightBlankPane} [data-testid="attachment-file-input"]`,
        {
          filename: BLANK_ATTACHMENT_NAME,
          mimeType: 'text/plain',
          value: Buffer.from(BLANK_ATTACHMENT_CONTENT).toString('base64'),
        }
      )
      await control.command('waitFor', `${rightBlankPane} [data-testid="project-chat-composer"]`, {
        text: BLANK_ATTACHMENT_NAME,
        timeoutMs: uiTimeoutMs,
      })

      // Verify the right blank pane does not leak attachment or draft into the left pane,
      // nor inherit the left pane's context usage indicator.
      await control.command('fill', `${rightBlankPane} [data-testid="chat-message-input"]`, {
        value: RIGHT_BLANK_DRAFT,
      })
      const leftComposerText = await control.command(
        'getText',
        `${leftPane} [data-testid="project-chat-composer"]`
      )
      assert.equal(
        leftComposerText.includes(BLANK_ATTACHMENT_NAME),
        false,
        `Blank pane attachment leaked into the left task composer: ${leftComposerText}`
      )
      assert.equal(
        await control.command('getValue', `${leftPane} [data-testid="chat-message-input"]`),
        '',
        'Blank pane draft text leaked into the left task composer'
      )
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            `${rightBlankPane} [data-testid="context-usage-indicator"]`
          )
        ),
        0,
        'Blank pane unexpectedly inherited context usage from the active left task'
      )
      await captureScreenshot(control, 'split-pane-01-isolated-blank-attachment.png', 'body')

      // 4. Send plain text from the left task (and repeat once to verify idempotency).
      for (const prompt of [LEFT_PLAIN_PROMPT_1, LEFT_PLAIN_PROMPT_2]) {
        await focusExistingTaskPane(control, leftPane, leftTask.taskId, uiTimeoutMs)
        await control.command('fill', `${leftPane} [data-testid="chat-message-input"]`, {
          value: prompt,
        })
        await control.command(
          'clickWhenEnabled',
          `${leftPane} [data-testid="send-message-button"]`,
          { timeoutMs: uiTimeoutMs }
        )
        await control.command('waitFor', `${leftPane} [data-testid="message-assistant"]`, {
          text: `${prompt}_DONE`,
          timeoutMs: MODEL_RESPONSE_TIMEOUT_MS,
        })
        const [recorded] = recordedRequests.get(prompt) ?? []
        assert.ok(recorded, `Model did not receive ${prompt}`)
        assert.equal(
          recorded.fullPayload.includes(BLANK_ATTACHMENT_NAME) ||
            recorded.fullPayload.includes(BLANK_ATTACHMENT_CONTENT),
          false,
          `Left plain-text send (${prompt}) leaked blank pane attachment: ${recorded.fullPayload}`
        )
        assert.equal(
          recorded.model,
          DEFAULT_MODEL_ID,
          `Left plain-text send (${prompt}) inherited right blank pane model ${recorded.model} instead of ${DEFAULT_MODEL_ID}`
        )
        assert.equal(
          recorded.reasoningEffort,
          leftBaselineEffort,
          `Left plain-text send (${prompt}) inherited right blank pane reasoning effort ${recorded.reasoningEffort} instead of ${leftBaselineEffort}`
        )
      }

      // Confirm right blank pane still retains both its uploaded file and unsent draft.
      const retainedRightComposer = await control.command(
        'getText',
        `${rightBlankPane} [data-testid="project-chat-composer"]`
      )
      assert.ok(
        retainedRightComposer.includes(BLANK_ATTACHMENT_NAME),
        'Right blank pane lost its attachment after left pane sends'
      )
      assert.equal(
        await control.command('getValue', `${rightBlankPane} [data-testid="chat-message-input"]`),
        RIGHT_BLANK_DRAFT,
        'Right blank pane lost its draft text after left pane sends'
      )

      // 5. Upload a second attachment to the right blank pane while leftTask stays active,
      // then submit from the right blank pane and verify it creates a NEW task with its own files.
      await focusExistingTaskPane(control, leftPane, leftTask.taskId, uiTimeoutMs)
      await control.command(
        'selectFile',
        `${rightBlankPane} [data-testid="attachment-file-input"]`,
        {
          filename: SECOND_ATTACHMENT_NAME,
          mimeType: 'text/plain',
          value: Buffer.from(SECOND_ATTACHMENT_CONTENT).toString('base64'),
        }
      )
      await control.command('waitFor', `${rightBlankPane} [data-testid="project-chat-composer"]`, {
        text: SECOND_ATTACHMENT_NAME,
        timeoutMs: uiTimeoutMs,
      })
      const leftComposerAfterSecondUpload = await control.command(
        'getText',
        `${leftPane} [data-testid="project-chat-composer"]`
      )
      assert.equal(
        leftComposerAfterSecondUpload.includes(SECOND_ATTACHMENT_NAME),
        false,
        'Second blank pane attachment leaked into the left task composer'
      )

      // Focus the right blank pane (matching real pointer focus); workbench.currentRuntimeTask
      // still points at leftTask, so submission must force a new task inside the right pane.
      await focusBlankPane(control, rightBlankPane, uiTimeoutMs)
      await control.command('fill', `${rightBlankPane} [data-testid="chat-message-input"]`, {
        value: RIGHT_BLANK_SEND_PROMPT,
      })
      await control.command(
        'clickWhenEnabled',
        `${rightBlankPane} [data-testid="send-message-button"]`,
        { timeoutMs: uiTimeoutMs }
      )
      const createdRightSnapshot = await waitForWorkbenchDebugState(
        control,
        snapshot =>
          Boolean(snapshot.workbench?.currentRuntimeTask?.taskId) &&
          snapshot.workbench.currentRuntimeTask.taskId !== leftTask.taskId,
        'Submitting from the right blank pane did not create a distinct runtime task',
        MODEL_RESPONSE_TIMEOUT_MS
      )
      const rightTask = createdRightSnapshot.workbench.currentRuntimeTask
      const rightTaskPane = `[data-workbench-pane-host="runtime:${rightTask.deviceId}:${rightTask.taskId}"]`
      await control.command('waitFor', `${rightTaskPane} [data-testid="message-assistant"]`, {
        text: `${RIGHT_BLANK_SEND_PROMPT}_DONE`,
        timeoutMs: MODEL_RESPONSE_TIMEOUT_MS,
      })

      const [rightRecorded] = recordedRequests.get(RIGHT_BLANK_SEND_PROMPT) ?? []
      assert.ok(rightRecorded, 'Model did not receive the right blank pane submission')
      assert.ok(
        rightRecorded.fullPayload.includes(BLANK_ATTACHMENT_NAME) &&
          rightRecorded.fullPayload.includes(SECOND_ATTACHMENT_NAME),
        `Right blank pane submission did not include both scoped attachments: ${rightRecorded.fullPayload}`
      )
      assert.equal(
        rightRecorded.model,
        RIGHT_BLANK_MODEL_ID,
        `Right blank pane submission did not use its own model ${RIGHT_BLANK_MODEL_ID} (got ${rightRecorded.model})`
      )
      assert.equal(
        rightRecorded.reasoningEffort,
        RIGHT_BLANK_REASONING_EFFORT,
        `Right blank pane submission did not use its own reasoning effort ${RIGHT_BLANK_REASONING_EFFORT} (got ${rightRecorded.reasoningEffort})`
      )
      const leftTranscriptText = await control.command('getText', leftPane)
      assert.equal(
        leftTranscriptText.includes(RIGHT_BLANK_SEND_PROMPT),
        false,
        'Right blank pane submission hijacked the left task conversation'
      )
      await captureScreenshot(control, 'split-pane-02-distinct-task-created.png', 'body')

      await verifySplitFind(
        control,
        { pane: leftPane, taskId: leftTask.taskId, reply: `${LEFT_PLAIN_PROMPT_2}_DONE` },
        { pane: rightTaskPane, taskId: rightTask.taskId, reply: `${RIGHT_BLANK_SEND_PROMPT}_DONE` },
        uiTimeoutMs
      )

      // 6. Failure recovery in a fresh split blank pane: first turn fails with HTTP 500,
      // left task remains clean, and retrying succeeds without hanging or losing the attachment.
      await control.command(
        'click',
        `[data-testid^="workbench-pane-"]:has(${rightTaskPane}) [data-testid^="workbench-close-pane-"]`
      )
      await control.command('waitFor', `${leftPane} [data-testid="chat-message-input"]`, {
        timeoutMs: uiTimeoutMs,
        visible: true,
      })

      const recoveryBlankPane = await splitRightIntoBlankPane(control, uiTimeoutMs)
      await focusExistingTaskPane(control, leftPane, leftTask.taskId, uiTimeoutMs)
      await control.command(
        'selectFile',
        `${recoveryBlankPane} [data-testid="attachment-file-input"]`,
        {
          filename: RECOVERY_ATTACHMENT_NAME,
          mimeType: 'text/plain',
          value: Buffer.from(RECOVERY_ATTACHMENT_CONTENT).toString('base64'),
        }
      )
      await control.command(
        'waitFor',
        `${recoveryBlankPane} [data-testid="project-chat-composer"]`,
        {
          text: RECOVERY_ATTACHMENT_NAME,
          timeoutMs: uiTimeoutMs,
        }
      )
      await focusBlankPane(control, recoveryBlankPane, uiTimeoutMs)
      await control.command('fill', `${recoveryBlankPane} [data-testid="chat-message-input"]`, {
        value: RIGHT_RETRY_PROMPT,
      })
      await control.command(
        'clickWhenEnabled',
        `${recoveryBlankPane} [data-testid="send-message-button"]`,
        { timeoutMs: uiTimeoutMs }
      )

      const recoverySnapshot = await waitForWorkbenchDebugState(
        control,
        snapshot =>
          Boolean(snapshot.workbench?.currentRuntimeTask?.taskId) &&
          snapshot.workbench.currentRuntimeTask.taskId !== leftTask.taskId &&
          snapshot.workbench.currentRuntimeTask.taskId !== rightTask.taskId,
        'Recovery blank pane submission did not create a new task',
        MODEL_RESPONSE_TIMEOUT_MS
      )
      const recoveryTask = recoverySnapshot.workbench.currentRuntimeTask
      const recoveryPane = `[data-workbench-pane-host="runtime:${recoveryTask.deviceId}:${recoveryTask.taskId}"]`
      await control.command('waitFor', `${recoveryPane} [data-testid="assistant-error-retry"]`, {
        timeoutMs: MODEL_RESPONSE_TIMEOUT_MS,
        visible: true,
      })
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            `${leftPane} [data-testid="assistant-error-retry"]`
          )
        ),
        0,
        'Failure in the right pane leaked an error card into the left task pane'
      )

      await control.command(
        'clickWhenEnabled',
        `${recoveryPane} [data-testid="assistant-error-retry"]`,
        { timeoutMs: uiTimeoutMs }
      )
      await control.command('waitFor', `${recoveryPane} [data-testid="message-assistant"]`, {
        text: `${RIGHT_RETRY_PROMPT}_DONE`,
        timeoutMs: MODEL_RESPONSE_TIMEOUT_MS,
      })
      const recoveryAttempts = recordedRequests.get(RIGHT_RETRY_PROMPT) ?? []
      assert.equal(recoveryAttempts.length, 2, 'Expected one failed attempt followed by one retry')
      assert.ok(
        recoveryAttempts[1].fullPayload.includes(RECOVERY_ATTACHMENT_NAME),
        'Retry after failure did not retain the recovery pane attachment'
      )
      await captureScreenshot(control, 'split-pane-03-recovery-succeeded.png', 'body')
    },
  }
}
