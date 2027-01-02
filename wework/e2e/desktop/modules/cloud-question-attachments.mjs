import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createCloudProjectFixture } from './cloud-checkpoint-flows.mjs'
import { readCloudProjectTask } from './cloud-attachment-flow.mjs'
import { clickWithNativeMouse } from './issue-conversation-drawers.mjs'
import { ensurePlanMode } from './conversation-navigation.mjs'
import { modelRequestTexts, readPreparedQuestionAttachmentPath } from './model-tool-output.mjs'
import { waitForSnapshot } from './conversation-layout.mjs'
import { openInteractionInbox } from './pending-interactions-tab.mjs'
import { waitForRestoredTranscript } from './transcript-restoration.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { runtimeTranscriptBlocks } from './runtime-transcript-evidence.mjs'
import { readSeededCloudPublicModel } from './cloud-model-recovery.mjs'
import { ACTIVE_WORKBENCH_SELECTOR, fetchJson } from './shared.mjs'
import {
  assistantMessage,
  selectedToolCall,
  selectTool,
  requestContainsToolOutput,
  toolOutputText,
} from './response-protocol.mjs'

const TASK_PROMPT = 'WEWORK_CLOUD_BLOCKING_QUESTION_FILES'
const PROMPT = 'Which changes does the attached brief need?'
const CONTENT = 'CLOUD_BLOCKING_QUESTION_REAL_FILE_BYTES'
const FILE = 'cloud-question-brief.txt'
const DONE = 'CLOUD_BLOCKING_QUESTION_FILES_COMPLETE'
const COMPLETE = 'CLOUD_HTTP_QUESTION_FILES_COMPLETE'
const CARD = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="request-user-input-card"]`
const INTERACTIONS =
  '[data-workspace-tab-content][aria-hidden="false"] [data-testid="runtime-interactions-page"]'
const INTERACTION_ROW = `${INTERACTIONS} [data-testid="interaction-list-item"]`
const OPEN_ORIGINAL = `${INTERACTIONS} [data-testid="interaction-open-original"]`
const ASSISTANT = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`
const CASES = [
  { kind: 'socket', prompt: PROMPT, content: CONTENT, questionId: 'brief' },
  {
    kind: 'blocking-http',
    prompt: 'WEWORK_CLOUD_HTTP_BLOCKING_QUESTION_FILES',
    content: 'CLOUD_HTTP_BLOCKING_QUESTION_REAL_BYTES',
    questionId: 'brief',
  },
  {
    kind: 'async-http',
    prompt: 'WEWORK_CLOUD_HTTP_ASYNC_QUESTION_FILES',
    content: 'CLOUD_HTTP_ASYNC_QUESTION_REAL_BYTES',
    questionId: 'question_1',
    async: true,
  },
]
const callId = fixture => `cloud-question-files-${fixture.kind}`
const readId = fixture => `cloud-question-read-${fixture.kind}`

function questionCall(body, fixture, outputIndex = 0) {
  return selectedToolCall(
    callId(fixture),
    selectTool(body, fixture.async ? 'request_user_input_async' : 'request_user_input', {
      questions: fixture.async
        ? [{ title: fixture.prompt }]
        : [
            {
              id: fixture.questionId,
              header: 'Brief',
              question: fixture.prompt,
              options: [
                { label: 'Review', description: 'Review the attached brief' },
                { label: 'Revise', description: 'Revise the attached brief' },
              ],
            },
          ],
    }),
    outputIndex
  )
}

function readQuestionFile(body, fixture) {
  const grouped = fixture.async
    ? modelRequestTexts(body, 'user').match(/^Question answers:\n(\{[\s\S]*?\n\})/m)?.[1]
    : null
  if (fixture.async) {
    assert.deepEqual(JSON.parse(toolOutputText(body, callId(fixture))), { accepted: true })
    if (!grouped) return [assistantMessage('Waiting for the remote answer.')]
  }
  const answers = fixture.async
    ? JSON.parse(grouped)
    : JSON.parse(toolOutputText(body, callId(fixture))).answers
  const path = readPreparedQuestionAttachmentPath(answers[fixture.questionId].answers, FILE)
  const quoted = `'${path.replaceAll("'", "'\\''")}'`
  return selectedToolCall(
    readId(fixture),
    selectTool(body, 'exec_command', {
      cmd: `node -e "process.stdout.write(require('fs').readFileSync(process.argv[1], 'utf8'))" ${quoted}`,
      max_output_tokens: 200,
    })
  )
}

// One existing cloud task exercises Socket and HTTP through the same native
// channel. Only the model is scripted; upload, download and file reads are real.
export function createCloudQuestionAttachments({ modelResponseTimeoutMs }) {
  const verified = new Set()
  return {
    respond(body) {
      if (!modelRequestTexts(body).includes(TASK_PROMPT)) return undefined
      for (const [index, fixture] of CASES.entries()) {
        if (!requestContainsToolOutput(body, callId(fixture))) {
          return [...(index === 1 ? [assistantMessage(DONE)] : []), ...questionCall(body, fixture)]
        }
        if (!requestContainsToolOutput(body, readId(fixture)))
          return readQuestionFile(body, fixture)
        assert.ok(
          toolOutputText(body, readId(fixture)).includes(fixture.content),
          `The real cloud Executor must read the ${fixture.kind} uploaded bytes`
        )
        verified.add(fixture.kind)
      }
      return [assistantMessage(COMPLETE)]
    },
    async verify(cloud, control) {
      const request = (path, body) =>
        fetchJson(`${cloud.backendUrl}${path}`, {
          ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
          headers: {
            Authorization: `Bearer ${cloud.authToken}`,
            'Content-Type': 'application/json',
          },
        })
      const workspacePath = join(cloud.runtimeWorkspaceRoot, `question-files-${process.pid}`)
      await mkdir(workspacePath, { recursive: true })
      const model = await readSeededCloudPublicModel(request)
      const { composerSelector } = await createCloudProjectFixture(
        control,
        workspacePath,
        model.name,
        model.displayName || model.modelId || model.name
      )
      await ensurePlanMode(control)
      await control.command('fill', composerSelector, { value: TASK_PROMPT })
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
        { enabled: true, timeoutMs: modelResponseTimeoutMs }
      )
      await control.command('press', composerSelector, { key: 'Enter' })
      const interactionId = await verifySocketAnswer(control, modelResponseTimeoutMs)
      const address = await readCloudProjectTask(control, cloud, workspacePath)
      assert.ok(verified.has('socket'))
      for (const fixture of CASES.slice(1)) {
        await verifyHttpQuestionAttachment(cloud, request, address, fixture, modelResponseTimeoutMs)
        assert.ok(verified.has(fixture.kind), `The native model must read ${fixture.kind} bytes`)
      }
      const task = await cloud.waitForRuntimeTask(address)
      assert.equal(task.status, 'done')
      assert.ok(task.title, 'The cloud question transcript must have a task title')
      await verifyResolvedQuestionSource(
        control,
        interactionId,
        address,
        task.title,
        modelResponseTimeoutMs
      )
      assert.deepEqual(await readCloudProjectTask(control, cloud, workspacePath), address)
      const readyCount = control.readyCount
      await control.command('reloadMainWindow', 'body')
      await control.awaitReadyAfter(readyCount)
      await waitForRestoredTranscript(control, address.taskId, modelResponseTimeoutMs)
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
        { text: COMPLETE, visible: true, timeoutMs: modelResponseTimeoutMs }
      )
      assert.equal(
        Number(await control.command('getElementCount', CARD)),
        0,
        'Reloading the cloud conversation must keep all three answered questions settled'
      )
    },
  }
}

async function verifySocketAnswer(control, timeoutMs) {
  await control.command('waitFor', CARD, { text: PROMPT, timeoutMs })
  const input = `${CARD} [data-testid="request-user-input-custom-brief"]`
  const draft = 'Review the brief\nPreserve both lines'
  await control.command('fill', input, { value: 'Review the brief' })
  await control.command('press', input, { key: 'Shift+Enter' })
  await control.command('pasteText', input, { value: 'Preserve both lines' })
  assert.equal(await control.command('getValue', input), draft)
  await control.command('click', `${CARD} [data-testid="request-user-input-discuss"]`)
  const dialog = '[aria-hidden="false"] > [data-testid="question-discussion-dialog"]'
  const sideComposer = `${dialog} [data-testid="question-discussion-conversation"] [data-testid="chat-message-input"]`
  await control.command('waitFor', sideComposer, { text: PROMPT, visible: true, timeoutMs })
  const discussionDraft = 'Discuss the cloud brief before sending the attachment'
  await control.command('fill', sideComposer, { value: discussionDraft })
  await control.command('press', 'body', {
    key: process.platform === 'darwin' ? 'Meta+t' : 'Control+t',
  })
  await control.command('waitFor', '[data-testid="workspace-browser-url-input"]', {
    visible: true,
    timeoutMs,
  })
  await control.command('waitFor', dialog, { visible: false, timeoutMs })
  const tabContainer =
    process.platform === 'win32'
      ? ACTIVE_WORKBENCH_SELECTOR
      : '[data-testid="titlebar-right-panel"]'
  await control.command(
    'click',
    tabContainer + ' [role="tab"][data-testid^="right-workspace-discussion-tab-"]'
  )
  await control.command('waitFor', sideComposer, {
    text: discussionDraft,
    visible: true,
    timeoutMs,
  })
  const toggle = '[data-testid="toggle-right-workspace-panel-button"]'
  await control.command('clickWhenEnabled', toggle)
  await control.command('waitFor', dialog, { visible: false, timeoutMs })
  await control.command('clickWhenEnabled', toggle)
  await control.command('waitFor', sideComposer, {
    text: discussionDraft,
    visible: true,
    timeoutMs,
  })
  assert.equal(await control.command('getValue', sideComposer), discussionDraft)
  await control.command('click', `${dialog} [data-testid="question-discussion-close"]`)
  await control.command('waitFor', dialog, { visible: false, timeoutMs })
  await openInteractionInbox(control)
  await control.command('waitFor', INTERACTION_ROW, { text: PROMPT, visible: true, timeoutMs })
  await control.command('click', INTERACTION_ROW, { text: PROMPT })
  const interactionId = await control.command(
    'getAttribute',
    INTERACTION_ROW + '[aria-pressed="true"]',
    {
      value: 'data-interaction-id',
    }
  )
  assert.ok(interactionId, 'The selected pending cloud question must have an interaction ID')
  await control.command('clickWhenEnabled', OPEN_ORIGINAL, { timeoutMs })
  await control.command('waitFor', CARD, { text: PROMPT, visible: true, timeoutMs })
  assert.equal(await control.command('getValue', input), draft)
  await clickWithNativeMouse(control, input, timeoutMs)
  await control.command('waitFor', input + ':focus-within', { visible: true, timeoutMs })
  await control.command('pasteFile', input, {
    filename: FILE,
    mimeType: 'text/plain',
    value: Buffer.from(CONTENT).toString('base64'),
  })
  await control.command('waitFor', `${CARD} [data-testid="attachment-badge"]`, { text: FILE })
  await control.command(
    'clickWhenEnabled',
    `${CARD} [data-testid="request-user-input-submit-button"]`
  )
  await control.command('waitFor', ASSISTANT, { text: DONE, timeoutMs })
  return interactionId
}

async function verifyResolvedQuestionSource(control, interactionId, address, taskTitle, timeoutMs) {
  const row = INTERACTION_ROW + `[data-interaction-id=${JSON.stringify(interactionId)}]`
  // Stay in the inbox when the last remote answer clears the sidebar queue.
  await openInteractionInbox(control)
  await control.command('waitFor', INTERACTIONS + ' [data-testid="interactions-pending-count"]', {
    visible: true,
    timeoutMs,
  })
  await control.command('waitFor', row, { visible: false, timeoutMs })
  await control.command(
    'clickWhenEnabled',
    INTERACTIONS + ' [data-testid="interactions-history"]',
    {
      timeoutMs,
    }
  )
  await control.command('waitFor', row, { text: PROMPT, visible: true, timeoutMs })
  await control.command('clickWhenEnabled', row, { timeoutMs })
  const summary = '[data-testid="interaction-history-summary"]'
  await control.command('waitFor', `${INTERACTIONS} ${summary}`, {
    text: PROMPT,
    visible: true,
    timeoutMs,
  })
  // The popover puts the source in its heading instead of the inline summary.
  const detail = `${INTERACTIONS} :is([data-testid="interaction-popover"], ${summary})`
  await control.command('waitFor', `${detail} [data-tooltip-label=${JSON.stringify(taskTitle)}]`, {
    text: taskTitle,
    visible: true,
    timeoutMs,
  })
  await control.command('clickWhenEnabled', OPEN_ORIGINAL, { timeoutMs })
  await waitForSnapshot(
    control,
    snapshot => {
      const url = new URL(snapshot.location)
      return (
        url.pathname.endsWith('/runtime-tasks') &&
        url.searchParams.get('deviceId') === address.deviceId &&
        url.searchParams.get('taskId') === address.taskId
      )
    },
    'The answered cloud question did not open its original task',
    timeoutMs
  )
  await waitForRestoredTranscript(control, address.taskId, timeoutMs)
  await control.command('waitFor', ASSISTANT, { text: COMPLETE, visible: true, timeoutMs })
  await control.command('waitFor', CARD, { visible: false, timeoutMs })
}

async function uploadQuestionFile(cloud, fixture, timeoutMs) {
  const form = new FormData()
  form.set('file', new Blob([fixture.content], { type: 'text/plain' }), FILE)
  const uploaded = await fetch(`${cloud.backendUrl}/api/attachments/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cloud.authToken}` },
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  })
  assert.equal(uploaded.status, 200, 'The real question attachment upload must succeed')
  const attachment = await uploaded.json()
  assert.ok(Number.isInteger(attachment.id) && attachment.id > 0)
  assert.equal(attachment.status, 'ready')
  return attachment.id
}

// Backend resolves the uploaded ID and intentionally omits executionRequest.
async function verifyHttpQuestionAttachment(cloud, request, address, fixture, timeoutMs) {
  const transcript = () =>
    request('/api/runtime-work/transcript', { ...address, limit: 100, includeFullContent: true })
  const question = value =>
    runtimeTranscriptBlocks(value).find(block => {
      const payload = block.render_payload
      return (
        payload?.kind === 'request_user_input' &&
        payload.questions?.some(item => item.question === fixture.prompt) &&
        (fixture.async
          ? payload.delivery === 'async' && payload.response == null
          : payload.interactionStatus === 'pending')
      )
    })?.render_payload
  const pending = await until(
    transcript,
    value => Boolean(question(value)),
    `The ${fixture.kind} question was not published`,
    timeoutMs
  )
  const payload = question(pending)
  assert.ok(payload.itemId && payload.interactionScope, 'HTTP answers require question identity')
  if (fixture.async) {
    assert.equal(payload.delivery, 'async')
    // The answer starts a new execution after the native question turn settles.
    const waiting = await cloud.waitForRuntimeTask(address)
    assert.equal(waiting.status, 'done')
  } else {
    assert.ok(payload.requestId !== undefined, 'Blocking answers require the native request ID')
  }
  const id = await uploadQuestionFile(cloud, fixture, timeoutMs)
  const sent = await request('/api/runtime-work/send', {
    address,
    message: 'Review the remote brief',
    attachmentIds: [id],
    requestUserInputResponse: {
      ...(!fixture.async ? { requestId: payload.requestId } : {}),
      itemId: payload.itemId,
      interactionScope: payload.interactionScope,
      ...(fixture.async ? { delivery: 'async' } : {}),
      answers: {
        [fixture.questionId]: { answers: ['Review the remote brief'], attachments: [{ id }] },
      },
    },
  })
  assert.equal(sent.accepted, true, sent.error)
  const next = fixture.async ? COMPLETE : CASES[2].prompt
  await until(
    transcript,
    value => JSON.stringify(value.turns).includes(next),
    `The native executor did not read the ${fixture.kind} uploaded bytes`,
    timeoutMs
  )
}
