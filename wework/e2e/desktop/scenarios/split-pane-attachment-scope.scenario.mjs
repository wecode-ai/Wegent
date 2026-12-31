import assert from 'node:assert/strict'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { waitForSingleProjectByTitle } from '../modules/project-identity-flows.mjs'
import { readRawRequestBody } from '../modules/response-protocol.mjs'
import { readPersistedRuntimeWorkTask } from '../modules/runtime-task-evidence.mjs'
import {
  waitForHighlightedHistoryMatch,
  waitForHistorySearchCount,
} from '../modules/terminal-history-search.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import {
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  DEFAULT_STEP_TIMEOUT_MS,
  IMAGE_ARTIFACT_BASE64,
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
const LOCAL_CREATE_FAIL_PROMPT = 'LOCAL_PROJECT_CREATE_FAIL_PROMPT'
const LOCAL_CREATE_RETRY_PROMPT = 'LOCAL_PROJECT_CREATE_RETRY_PROMPT'
const IMAGE_FAIL_RETRY_PROMPT = 'IMAGE_SEND_FAIL_THEN_RETRY_PROMPT'

const BLANK_ATTACHMENT_NAME = 'cross-pane-blank-only.txt'
const BLANK_ATTACHMENT_CONTENT = 'BLANK_PANE_SECRET_PAYLOAD_2026'
const SECOND_ATTACHMENT_NAME = 'cross-pane-second.txt'
const SECOND_ATTACHMENT_CONTENT = 'BLANK_PANE_SECOND_PAYLOAD_2026'
const RECOVERY_ATTACHMENT_NAME = 'recovery-attachment.txt'
const RECOVERY_ATTACHMENT_CONTENT = 'RECOVERY_PANE_PAYLOAD_2026'
const LOCAL_FAIL_IMAGE_NAME = 'local-create-fail-preview.png'
const IMAGE_RETRY_FILENAME = 'image-retry-preview.png'

const MODEL_RESPONSE_TIMEOUT_MS = Math.max(DEFAULT_STEP_TIMEOUT_MS, 30_000)
const KNOWN_PROMPTS = [
  SEED_PROMPT,
  LEFT_PLAIN_PROMPT_1,
  LEFT_PLAIN_PROMPT_2,
  RIGHT_BLANK_SEND_PROMPT,
  RIGHT_RETRY_PROMPT,
  LOCAL_CREATE_FAIL_PROMPT,
  LOCAL_CREATE_RETRY_PROMPT,
  IMAGE_FAIL_RETRY_PROMPT,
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
  await control.command('clickWhenEnabled', '[data-testid^="workbench-split-menu-"]', {
    timeoutMs: uiTimeoutMs,
    visible: true,
  })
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

async function verifySplitBrowserRefresh(control, panes, loads) {
  const primary = process.platform === 'darwin' ? 'Meta' : 'Control'
  const timeoutMs = 5_000
  const visible = { visible: true, timeoutMs }
  const panel = '[data-testid="workspace-browser-panel"]:not(.hidden)'
  const address = '[data-testid="workspace-browser-url-input"]'
  const selected = '[role="tab"][data-testid^="right-workspace-browser-tab-"][aria-selected="true"]'
  const focus = ({ pane, taskId }) => focusExistingTaskPane(control, pane, taskId, timeoutMs)
  const expected = [0, 0]
  const waitForLoad = async index => {
    const title = `split-browser-${index}-${++expected[index]}`
    await control.command('waitFor', `${panes[index].pane} ${selected}`, {
      ...visible,
      text: title,
    })
    assert.deepEqual(loads, expected, 'Only the requested page should load')
  }
  for (const [index, task] of panes.entries()) {
    await focus(task)
    const title = `section[data-focused="true"]:has(${task.pane}) [data-testid^="workbench-pane-title-"]`
    await control.command('nativePress', title, { key: `${primary}+T` })
    const input = `${task.pane} ${panel} ${address}`
    await control.command('waitFor', input, visible)
    await control.command('fill', input, { value: `${control.url}/split-browser/${index}` })
    await control.command('submit', input)
    await waitForLoad(index)
  }
  assert.equal(Number(await control.command('getElementCount', panel)), 2)
  for (const index of [1, 0, 1, 0]) {
    const task = panes[index]
    await focus(task)
    const owner = await control.command('getAttribute', `${task.pane} ${panel}`, {
      value: 'data-embedded-browser-label',
    })
    assert.ok(owner)
    await control.command('nativePress', `${task.pane} ${panel} ${address}`, {
      key: `${primary}+F`,
    })
    const find = `[data-browser-find-owner=${JSON.stringify(owner)}] [data-testid="workspace-browser-find-input"]:focus`
    await control.command('waitFor', find, visible)
    assert.equal(
      JSON.parse(
        await control.command('activateApplicationMenu', 'body', {
          value: JSON.stringify({ id: 'view.refresh' }),
        })
      ),
      true
    )
    await waitForLoad(index)
  }
  for (const task of panes) {
    await focus(task)
    const tab = `${task.pane} ${selected}`
    await control.command('hover', tab)
    await control.command('clickWhenEnabled', `${tab} [data-testid$="-close-button"]`, {
      timeoutMs,
    })
    await control.command('waitFor', `${task.pane} ${panel}`, { visible: false, timeoutMs })
  }
}

async function waitForComposerImagePreview(control, selector, predicate, description, timeoutMs) {
  return waitForValue(
    async () => {
      try {
        const states = JSON.parse(
          await control.command('getImageLoadState', selector, { value: 'includeSource' })
        )
        const state = states[0] ?? null
        return state && predicate(state) ? state : null
      } catch {
        return null
      }
    },
    Boolean,
    description,
    timeoutMs
  )
}

async function openNewLocalProjectConversation(control, projectId, timeoutMs) {
  const rowSelector = `[data-testid="project-row-${projectId}"]`
  await control.command('hover', rowSelector)
  await control.command(
    'clickWhenEnabled',
    `${rowSelector} [data-testid="project-new-conversation-button"]`,
    {
      timeoutMs,
    }
  )
  await control.command('waitFor', '[data-testid="chat-message-input"]', {
    timeoutMs,
    visible: true,
  })
}

export function createDesktopScenario({
  captureScreenshot,
  executorHome,
  workspacePath,
  uiTimeoutMs,
}) {
  const recordedRequests = new Map()
  const browserLoads = [0, 0]
  let retryFailuresRemaining = 1
  let responseSequence = 0

  return {
    async handleHttp(request, response, url) {
      if (
        request.method === 'GET' &&
        ['/split-browser/0', '/split-browser/1'].includes(url.pathname)
      ) {
        const index = Number(url.pathname.at(-1))
        const title = `split-browser-${index}-${++browserLoads[index]}`
        response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
        response.end(`<title>${title}</title><p>${title}</p>`)
        return true
      }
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
      await verifySplitBrowserRefresh(
        control,
        [
          { pane: leftPane, taskId: leftTask.taskId },
          { pane: rightTaskPane, taskId: rightTask.taskId },
        ],
        browserLoads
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

      // 7. Send-failure recovery for local device project binding & image thumbnail restoration:
      // Close the right split pane so we return to a single-pane workbench on the local project.
      await control.command(
        'click',
        `[data-testid^="workbench-pane-"]:has(${recoveryPane}) [data-testid^="workbench-close-pane-"]`
      )
      await control.command('waitFor', `${leftPane} [data-testid="chat-message-input"]`, {
        timeoutMs: uiTimeoutMs,
        visible: true,
      })

      const localProjectKey = seededSnapshot.workbench?.activeTaskProjectKey
      assert.ok(
        typeof localProjectKey === 'string' && localProjectKey.length > 0,
        'Seeded local device project did not expose its runtimeProjectKey'
      )
      const { projectId: localProjectId } = await waitForSingleProjectByTitle(
        control,
        'split-pane-attachment-scope',
        'Local device project row was not found in the sidebar',
        uiTimeoutMs
      )

      // 7A. Real local-project create failure retains the failed optimistic workspace without
      // polluting workspace.projectId, strips revoked blob URLs on attachment restore, and the
      // subsequent create retry in the same local project still carries runtimeProjectKey.
      await openNewLocalProjectConversation(control, localProjectId, uiTimeoutMs)
      await control.command('selectFile', '[data-testid="attachment-file-input"]', {
        filename: LOCAL_FAIL_IMAGE_NAME,
        mimeType: 'image/png',
        value: IMAGE_ARTIFACT_BASE64,
      })
      const composerImageSelector =
        '[data-testid="attachment-badge"] [data-testid="attachment-image-preview"]'
      const initialCreateImage = await waitForComposerImagePreview(
        control,
        composerImageSelector,
        state => state.complete && state.naturalWidth > 0 && state.sourceProtocol === 'blob:',
        'Initial local-project image attachment did not render its blob preview',
        uiTimeoutMs
      )
      await control.command('fill', '[data-testid="chat-message-input"]', {
        value: LOCAL_CREATE_FAIL_PROMPT,
      })

      const projectStateLockPath = join(executorHome, 'runtime-work', 'project-state.lock')
      let lockObstructed = false
      try {
        await rm(projectStateLockPath, { recursive: true, force: true })
        await mkdir(projectStateLockPath)
        lockObstructed = true
        await control.command('clickWhenEnabled', '[data-testid="send-message-button"]', {
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', '[data-testid="chat-input-error"]', {
          timeoutMs: uiTimeoutMs,
          visible: true,
        })
        const failedSnapshot = await waitForWorkbenchDebugState(
          control,
          snapshot =>
            snapshot.workbench?.activeTask?.status === 'failed' &&
            Boolean(snapshot.workbench?.currentRuntimeTask?.taskId) &&
            snapshot.workbench.currentRuntimeTask.taskId !== leftTask.taskId,
          'Failed local-project creation did not retain its optimistic failed task state',
          uiTimeoutMs
        )
        const failedTaskId = failedSnapshot.workbench.currentRuntimeTask.taskId
        assert.equal(
          readPersistedRuntimeWorkTask(executorHome, failedTaskId),
          null,
          'Rejected local-project task unexpectedly persisted to Executor storage'
        )
        const restoredCreateImage = await waitForComposerImagePreview(
          control,
          composerImageSelector,
          state =>
            state.complete &&
            state.naturalWidth > 0 &&
            state.naturalHeight > 0 &&
            Boolean(state.src) &&
            state.src !== initialCreateImage.src,
          'Restored image thumbnail after local create failure did not reload from local_path',
          uiTimeoutMs
        )
        assert.notEqual(restoredCreateImage.src, initialCreateImage.src)
      } finally {
        if (lockObstructed) {
          await rm(projectStateLockPath, { recursive: true, force: true })
          lockObstructed = false
        }
      }

      // Immediately retry creating a conversation in the same local device project while the
      // retained failed optimistic workspace is still in workbench state (no manual list refresh).
      await openNewLocalProjectConversation(control, localProjectId, uiTimeoutMs)
      await control.command('fill', '[data-testid="chat-message-input"]', {
        value: LOCAL_CREATE_RETRY_PROMPT,
      })
      await control.command('clickWhenEnabled', '[data-testid="send-message-button"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: `${LOCAL_CREATE_RETRY_PROMPT}_DONE`,
        timeoutMs: MODEL_RESPONSE_TIMEOUT_MS,
      })
      const retriedSnapshot = await waitForWorkbenchDebugState(
        control,
        snapshot =>
          snapshot.workbench?.activeTaskProjectKey === localProjectKey &&
          Boolean(snapshot.workbench?.currentRuntimeTask?.taskId) &&
          snapshot.workbench.currentRuntimeTask.taskId !== leftTask.taskId,
        'Retried local-project conversation lost its local runtimeProjectKey binding',
        uiTimeoutMs
      )
      const retriedTaskId = retriedSnapshot.workbench.currentRuntimeTask.taskId
      const persistedRetriedTask = readPersistedRuntimeWorkTask(executorHome, retriedTaskId)
      assert.ok(persistedRetriedTask, 'Retried local-project task was not persisted by Executor')
      assert.equal(
        persistedRetriedTask.runtime_project_key,
        localProjectKey,
        'Retried local-project task did not carry runtimeProjectKey'
      )
      assert.equal(
        persistedRetriedTask.runtime_handle?.projectId ?? null,
        null,
        'Retried local-project task unexpectedly carried a synthetic backend projectId'
      )
      assert.equal(
        persistedRetriedTask.runtime_handle?.executionRequest?.project_id ?? null,
        null,
        'Retried local-project executionRequest unexpectedly carried a synthetic project_id'
      )
      assert.equal(
        persistedRetriedTask.runtime_handle?.cloudProjectId ?? null,
        null,
        'Retried local-project task unexpectedly carried a cloudProjectId'
      )
      const projectExpandButton = `[data-testid="project-row-${localProjectId}"] [data-testid="project-item-button"]`
      if (
        (await control.command('getAttribute', projectExpandButton, { value: 'aria-expanded' })) !==
        'true'
      ) {
        await control.command('click', projectExpandButton)
      }
      await control.command(
        'waitFor',
        `[data-testid="project-local-tasks-panel-${localProjectId}"] [data-testid="runtime-local-task-row-${retriedTaskId}"]`,
        { timeoutMs: uiTimeoutMs, visible: true }
      )

      // 7B. Real image send failure restores the draft and image preview into the same composer
      // with revoked blob URLs stripped, displays a localized error, and retrying sends the image.
      await openNewLocalProjectConversation(control, localProjectId, uiTimeoutMs)
      await control.command('clickWhenEnabled', '[data-testid="execution-mode-button"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command(
        'clickWhenEnabled',
        '[data-testid="execution-mode-git-worktree-button"]',
        { timeoutMs: uiTimeoutMs }
      )
      await control.command('selectFile', '[data-testid="attachment-file-input"]', {
        filename: IMAGE_RETRY_FILENAME,
        mimeType: 'image/png',
        value: IMAGE_ARTIFACT_BASE64,
      })
      const initialRetryImage = await waitForComposerImagePreview(
        control,
        composerImageSelector,
        state => state.complete && state.naturalWidth > 0 && state.sourceProtocol === 'blob:',
        'Image attachment did not render its initial blob preview before worktree failure',
        uiTimeoutMs
      )
      await control.command('fill', '[data-testid="chat-message-input"]', {
        value: IMAGE_FAIL_RETRY_PROMPT,
      })

      const gitDir = join(workspacePath, '.git')
      const hiddenGitDir = join(workspacePath, '.git.e2e-hidden')
      await rename(gitDir, hiddenGitDir)
      try {
        // A missing marker lets Git discover the enclosing checkout and create a real worktree there.
        await writeFile(gitDir, 'gitdir: .git.e2e-missing\n', { flag: 'wx' })
        await control.command('clickWhenEnabled', '[data-testid="send-message-button"]', {
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', '[data-testid="chat-input-error"]', {
          timeoutMs: uiTimeoutMs,
          visible: true,
        })
        assert.equal(
          await control.command('getValue', '[data-testid="chat-message-input"]'),
          IMAGE_FAIL_RETRY_PROMPT,
          'Failed image submission did not restore draft prompt into the composer'
        )
        const restoredRetryImage = await waitForComposerImagePreview(
          control,
          composerImageSelector,
          state =>
            state.complete &&
            state.naturalWidth > 0 &&
            state.naturalHeight > 0 &&
            Boolean(state.src) &&
            state.src !== initialRetryImage.src,
          'Restored composer image attachment failed to reload after revoked blob URL cleanup',
          uiTimeoutMs
        )
        assert.notEqual(restoredRetryImage.src, initialRetryImage.src)
      } finally {
        await rm(gitDir, { force: true })
        await rename(hiddenGitDir, gitDir)
      }

      // Retry sending directly from the restored composer without re-attaching or re-typing.
      await control.command('clickWhenEnabled', '[data-testid="send-message-button"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: `${IMAGE_FAIL_RETRY_PROMPT}_DONE`,
        timeoutMs: MODEL_RESPONSE_TIMEOUT_MS,
      })
      const imageRetryAttempts = recordedRequests.get(IMAGE_FAIL_RETRY_PROMPT) ?? []
      assert.equal(
        imageRetryAttempts.length,
        1,
        'Expected exactly one model request after repairing and retrying the image submission'
      )
      assert.ok(
        imageRetryAttempts[0].fullPayload.includes(IMAGE_RETRY_FILENAME),
        `Retried image submission did not deliver ${IMAGE_RETRY_FILENAME}: ${imageRetryAttempts[0].fullPayload}`
      )
      await captureScreenshot(control, 'split-pane-04-local-project-image-recovery.png', 'body')
    },
  }
}
