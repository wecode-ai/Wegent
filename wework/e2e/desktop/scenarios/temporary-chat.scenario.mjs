import {
  createSse,
  handleEmptyReplyPrediction,
  latestModelInputText,
  mcpToolRequestEvents,
  readRequestBody as readJson,
  requestContainsToolOutput,
} from '../modules/response-protocol.mjs'
import { modelRequestTexts } from '../modules/model-tool-output.mjs'
import { controlResult, readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTemporaryChatFilePreview } from '../modules/temporary-chat-file-preview.mjs'
import {
  FORWARD_LINKS,
  SENT_LINKS,
  reopenForwardedLinks,
  verifyTemporaryChatForwarding,
} from '../modules/temporary-chat-forward.mjs'

import {
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  MODEL_PROVIDER_ID,
  selectE2EModel,
} from '../modules/shared.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  assertTemporaryChatMessages,
  readCachedMessages,
  verifyTemporaryChatCacheRecovery,
} from '../modules/temporary-chat-cache-recovery.mjs'
import { restartTemporaryChatCapabilities } from '../modules/temporary-chat-capability-recovery.mjs'
import {
  LEGACY_PROMPT,
  LEGACY_COMPLETION,
  createLegacyTemporaryChat,
  assertExpiredLegacyTemporaryChat,
} from '../modules/temporary-chat-legacy-recovery.mjs'

const ACTIVE_SURFACE = '[data-workspace-tab-content][aria-hidden="false"]'
const MAIN_COMPOSER = `${ACTIVE_SURFACE} [data-testid="desktop-empty-composer-frame"] [data-testid="chat-message-input"]`
const ACTIVE_COMPOSER = `${ACTIVE_SURFACE} [data-testid="desktop-workbench-main"][data-active-workbench-pane="true"] [data-testid="chat-message-input"][contenteditable="true"]`
const SIDE_CHAT = `${ACTIVE_SURFACE} [data-testid="right-workspace-chat-panel"]`
const SIDE_SCROLL = `${SIDE_CHAT} [data-testid="right-workspace-chat-scroll-area"]`
const SIDE_COMPOSER = `${SIDE_CHAT} [data-testid="chat-message-input"]`
const MAIN_MODEL_SELECTOR = `${ACTIVE_SURFACE} [data-testid="desktop-floating-composer-card"] [data-testid="model-selector-button"]`
const SIDE_MODEL_ID = 'gpt-5.6-sol'
const SIDE_MODEL_LABEL = 'GPT 5.6 Sol'
const SOURCE_PROMPT = 'TEMPORARY_CHAT_SOURCE_CONVERSATION'
const SOURCE_COMPLETION = 'TEMPORARY_CHAT_SOURCE_COMPLETE'
const INITIAL_PROMPT = 'TEMPORARY_CHAT_INITIAL_MESSAGE'
const INITIAL_COMPLETION = 'TEMPORARY_CHAT_INITIAL_COMPLETE'
const FOLLOW_UP_PROMPT = 'TEMPORARY_CHAT_DIRECT_FOLLOW_UP'
const FOLLOW_UP_COMPLETION = 'TEMPORARY_CHAT_FOLLOW_UP_COMPLETE'
const RECOVERY_PROMPT = 'Summarize our discussion. TEMPORARY_CHAT_AFTER_CAPABILITY_RESTART'
const RECOVERY_COMPLETION = 'TEMPORARY_CHAT_CAPABILITY_RESTART_COMPLETE'
const HANDOFF_PROMPT = 'Summarize our decision and ask the main chat to apply it.'
const HANDOFF_MESSAGE = 'From side chat: apply the agreed change to the preview.'
const HANDOFF_SENT = 'TEMPORARY_CHAT_HANDOFF_SENT'
const HANDOFF_DONE = 'MAIN_CHAT_HANDOFF_DONE'
const LINKS_DONE = 'MAIN_CHAT_LINKS_DONE'
const ATTACHMENT_FILENAME = 'clipboard-text-narrow-chat.txt'
const ATTACHMENT_TEXT = JSON.stringify({
  cardInstanceId: '501435'.repeat(20),
  content: 'Long attachment preview in a narrow chat '.repeat(20),
})

async function selectSideChatModel(control) {
  const mainModel = await control.command('getText', MAIN_MODEL_SELECTOR)
  assert.ok(mainModel.includes(DEFAULT_MODEL_LABEL), 'The source conversation must start on Luna')
  await selectE2EModel(control, SIDE_MODEL_ID, SIDE_MODEL_LABEL, SIDE_CHAT, MODEL_PROVIDER_ID)
  assert.equal(
    await control.command('getText', MAIN_MODEL_SELECTOR),
    mainModel,
    'Switching the temporary-chat model changed the main conversation model'
  )
}

async function assertComposerBottomSpacing(control, timeoutMs, expanded = false) {
  const sideSelector = `${SIDE_CHAT} [data-testid="project-chat-composer"]`
  await control.command('waitFor', sideSelector, { stableMs: 300, timeoutMs })
  const [side] = JSON.parse(await control.command('getElementMetrics', sideSelector))
  const [shell] = JSON.parse(
    await control.command(
      'getElementMetrics',
      `${SIDE_CHAT} [data-testid="right-workspace-chat-composer-shell"]`
    )
  )
  assert.ok(side && shell, 'The side-chat composer and its shell were not measurable')
  assert.ok(
    Math.abs(shell.bottom - side.bottom - 8) <= 1,
    `The side-chat composer did not retain an 8px bottom gap: ${JSON.stringify({ side, shell })}`
  )
  if (expanded) return
  const [main] = JSON.parse(
    await control.command(
      'getElementMetrics',
      `${ACTIVE_SURFACE} [data-testid="desktop-floating-composer-card"] [data-testid="project-chat-composer"]`
    )
  )
  assert.ok(main, 'The main conversation composer was not measurable')
  assert.ok(
    Math.abs(main.bottom - side.bottom) <= 1,
    `The main and side-chat composers did not align at the bottom: ${JSON.stringify({ main, side })}`
  )
}

async function waitForRightPanelWidth(control, predicate, message, timeoutMs) {
  const selector = `${ACTIVE_SURFACE} [data-testid="right-workspace-panel-shell"]`
  const startedAt = Date.now()
  let lastWidth = null
  while (Date.now() - startedAt < timeoutMs) {
    const [metrics] = JSON.parse(await control.command('getElementMetrics', selector))
    lastWidth = metrics?.width ?? null
    if (typeof lastWidth === 'number' && predicate(lastWidth)) return lastWidth
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error(`${message}: observed=${lastWidth}`)
}

async function narrowSideChatPanel(control, timeoutMs) {
  const panelSelector = `${ACTIVE_SURFACE} [data-testid="right-workspace-panel-shell"]`
  await control.command('waitFor', '[data-testid="right-workspace-resize-handle"]', {
    timeoutMs,
  })
  const [panel] = JSON.parse(await control.command('getElementMetrics', panelSelector))
  assert.ok(panel, 'The right workspace panel was not measurable before narrowing')
  const targetWidth = 320
  const handle = '[data-testid="right-workspace-resize-handle"]'
  let narrowed = panel.width
  if (panel.width > targetWidth + 1) {
    await control.command('dragBy', handle, {
      value: JSON.stringify({ x: Math.max(1, Math.round(panel.width - targetWidth)), y: 0 }),
    })
    narrowed = await waitForRightPanelWidth(
      control,
      width => width <= targetWidth + 8,
      'The temporary-chat side panel did not narrow for attachment regression',
      timeoutMs
    )
  }
  const minimum = Number(await control.command('getAttribute', handle, { value: 'aria-valuemin' }))
  const maximum = Number(await control.command('getAttribute', handle, { value: 'aria-valuemax' }))
  assert.ok(maximum - minimum >= 16, 'The resize separator must expose a usable width range')
  assert.equal(await control.command('getAttribute', handle, { value: 'tabindex' }), '0')
  const grows = narrowed + 16 <= maximum
  const resized = narrowed + (grows ? 16 : -16)
  await control.command('press', handle, { key: grows ? 'ArrowLeft' : 'ArrowRight' })
  await waitForRightPanelWidth(
    control,
    width => Math.abs(width - resized) <= 2,
    'Keyboard resizing must change the actual side panel width',
    timeoutMs
  )
  await control.command('press', handle, { key: grows ? 'ArrowRight' : 'ArrowLeft' })
  return waitForRightPanelWidth(
    control,
    width => Math.abs(width - narrowed) <= 2,
    'Keyboard resizing must restore the original side panel width',
    timeoutMs
  )
}

async function assertTextAttachmentFits(control, timeoutMs) {
  const attachmentSelector = `${SIDE_CHAT} [data-testid="message-text-attachment"]`
  await control.command('waitFor', attachmentSelector, {
    visible: true,
    stableMs: 500,
    timeoutMs,
  })
  const [attachment] = JSON.parse(await control.command('getElementMetrics', attachmentSelector))
  const [message] = JSON.parse(
    await control.command(
      'getElementMetrics',
      `${SIDE_CHAT} [data-testid="message-user"] [data-testid="message-hover-region"]`
    )
  )
  const [preview] = JSON.parse(
    await control.command(
      'getElementMetrics',
      `${attachmentSelector} [data-testid="message-text-attachment-preview"]`
    )
  )
  assert.ok(attachment && message && preview, 'The sent text attachment was not measurable')
  assert.ok(
    attachment.left >= message.left - 1 && attachment.right <= message.right + 1,
    `The sent text attachment overflowed its message: ${JSON.stringify({ attachment, message })}`
  )
  assert.ok(attachment.width <= 360, 'The text attachment exceeded its desktop width limit')
  assert.ok(preview.scrollWidth > preview.clientWidth, 'The long text preview did not truncate')
  return attachment.width
}

function sse(events) {
  return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

function responseCreated(id) {
  return { type: 'response.created', response: { id } }
}

function responseCompleted(id) {
  return {
    type: 'response.completed',
    response: {
      id,
      usage: {
        input_tokens: 0,
        input_tokens_details: null,
        output_tokens: 0,
        output_tokens_details: null,
        total_tokens: 0,
      },
    },
  }
}

function assistantMessage(text) {
  return {
    type: 'response.output_item.done',
    item: {
      id: `wework-temporary-chat-message-${Date.now()}`,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    },
  }
}

function streamingAssistantResponse(id, text) {
  const itemId = `${id}-message`
  return {
    start: [
      responseCreated(id),
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: {
          id: itemId,
          type: 'message',
          status: 'in_progress',
          role: 'assistant',
          content: [],
          phase: 'final_answer',
        },
      },
      {
        type: 'response.content_part.added',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      },
    ],
    finish: [
      {
        type: 'response.output_text.done',
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        text,
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          id: itemId,
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text, annotations: [] }],
          phase: 'final_answer',
        },
      },
      responseCompleted(id),
    ],
  }
}

async function waitForProjectWorkButton(control, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (
      Number(await control.command('getElementCount', '[data-testid="project-work-button"]')) > 0
    ) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The temporary-chat project selector did not become available')
}

async function waitForFolderPath(control, workspacePath, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (
      (await control.command('getValue', '[data-testid="device-folder-path-input"]')) ===
      workspacePath
    ) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The temporary-chat folder picker did not retain the workspace path')
}

async function createLocalProject(control, workspacePath, timeoutMs) {
  await waitForProjectWorkButton(control, timeoutMs)
  await control.command('click', '[data-testid="project-work-button"]')
  await control.command('click', '[data-testid="add-local-project-option"]')
  await control.command('waitFor', '[data-testid="device-folder-path-input"]', { timeoutMs })
  await control.command('fill', '[data-testid="device-folder-path-input"]', {
    value: workspacePath,
  })
  await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
  await waitForFolderPath(control, workspacePath, timeoutMs)
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="local-project-create-dialog"]', { timeoutMs })
  await control.command('fill', '[data-testid="local-project-create-name-input"]', {
    value: 'temporary-chat',
  })
  await control.command('clickWhenEnabled', '[data-testid="confirm-local-project-create-button"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="project-work-button"]', {
    text: 'temporary-chat',
    timeoutMs,
  })
  await verifyProjectMenuAttachment(control, timeoutMs)
}

async function assertProjectMenuAttached(control) {
  const triggerSelector = `${ACTIVE_SURFACE} [data-testid="project-work-button"]`
  const triggers = JSON.parse(await control.command('getElementMetrics', triggerSelector))
  const menus = JSON.parse(
    await control.command('getElementMetrics', '[data-testid="project-work-menu"]')
  )
  assert.equal(triggers.length, 1, 'The project menu must have one active trigger')
  assert.equal(menus.length, 1, 'The project chooser must have one visible surface')
  const gap = triggers[0].top - menus[0].bottom
  assert.ok(
    Math.abs(gap - 8) <= 1,
    `The project chooser detached from the composer: ${JSON.stringify({ trigger: triggers[0], menu: menus[0], gap })}`
  )
  return menus[0].height
}

export async function verifyProjectMenuAttachment(control, timeoutMs) {
  const triggerSelector = `${ACTIVE_SURFACE} [data-testid="project-work-button"]`
  await control.command('click', triggerSelector)
  await control.command('waitFor', '[data-testid="project-work-menu"]', {
    visible: true,
    stableMs: 300,
    timeoutMs,
  })
  const initialHeight = await assertProjectMenuAttached(control)
  await control.command('fill', '[data-testid="project-search-input"]', {
    value: '__WEWORK_E2E_NO_MATCHING_PROJECT__',
  })
  await control.command('waitFor', '[data-testid="project-search-empty"]', {
    visible: true,
    timeoutMs,
  })
  const filteredHeight = await assertProjectMenuAttached(control)
  assert.ok(filteredHeight < initialHeight, 'Filtering projects did not shrink the chooser')
  await control.command('click', triggerSelector)
}

async function waitForNewTaskRow(control, knownRows, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    const taskRow = snapshot.testIds.find(
      testId => testId.startsWith('runtime-local-task-row-') && !knownRows.has(testId)
    )
    if (taskRow) return taskRow
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The temporary-chat source task row did not appear')
}

async function expandProject(control, timeoutMs) {
  const selector = `${ACTIVE_SURFACE} [data-testid="project-item-button"]`
  if ((await control.command('getAttribute', selector, { value: 'aria-expanded' })) !== 'true') {
    await control.command('click', selector)
  }
  await control.command('waitFor', `${selector}[aria-expanded="true"]`, {
    stableMs: 300,
    timeoutMs,
  })
}

async function waitForThinkingToSettle(control, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('snapshot', SIDE_CHAT))
    if (!snapshot.testIds.includes('thinking-indicator')) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The temporary-chat response did not settle before the direct follow-up')
}

async function assertSideChatBottomAnchored(control) {
  assert.equal(
    await control.command('getAttribute', SIDE_SCROLL, {
      value: 'data-scroll-origin',
    }),
    'top',
    'The temporary chat did not use normal DOM scrolling'
  )
  const [metrics] = JSON.parse(await control.command('getElementMetrics', SIDE_SCROLL))
  assert.ok(metrics, 'The temporary-chat scroll container was not measurable')
  assert.ok(
    metrics.scrollTop >= -1 &&
      Math.max(0, metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop) <= 8,
    `The temporary chat was not anchored at the bottom: ${JSON.stringify(metrics)}`
  )
}

async function waitForRuntimeSource(control, taskId, timeoutMs) {
  const startedAt = Date.now()
  let lastTask = null
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    lastTask = snapshot.workbench?.currentRuntimeTask ?? null
    if (
      lastTask?.taskId === taskId &&
      lastTask.hasRuntimeHandle &&
      typeof lastTask.workspacePath === 'string' &&
      lastTask.workspacePath.length > 0
    )
      return lastTask
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(
    `The temporary-chat source did not gain a runtime handle: ${JSON.stringify(lastTask)}`
  )
}

async function waitForFollowUpRequest(getRequestCount, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (getRequestCount() > 0) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The temporary-chat direct follow-up did not reach the model server')
}

async function waitForRetainedSideThread(executorLogPath, sourceTaskId, fromOffset, timeoutMs) {
  const startedAt = Date.now()
  let sideThreadId = null
  let sideTaskId = null
  while (Date.now() - startedAt < timeoutMs) {
    const content = await readFile(executorLogPath, 'utf8').catch(() => '')
    const recentContent = content.slice(fromOffset)
    if (sideThreadId === null) {
      const completedTurns = [
        ...recentContent.matchAll(
          /codex shared turn request finished task_id=([^\s]+)[^\n]* thread_id=([^\s]+)[^\n]* outcome=completed/g
        ),
      ]
      const completed = completedTurns.find(match => match[1] !== sourceTaskId)
      sideThreadId = completed?.[2] ?? null
      sideTaskId = completed?.[1] ?? null
    }
    if (sideThreadId !== null) {
      await new Promise(resolve => setTimeout(resolve, 500))
      const settledContent = (await readFile(executorLogPath, 'utf8').catch(() => '')).slice(
        fromOffset
      )
      assert.ok(
        !settledContent.includes(
          `codex shared thread unsubscribe background started thread_id=${sideThreadId}`
        ),
        'The active temporary-chat thread was unsubscribed before its direct follow-up'
      )
      return { taskId: sideTaskId, threadId: sideThreadId }
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The temporary-chat ephemeral thread did not complete its first turn')
}

async function waitForSecondTurnOnSideThread(executorLogPath, sideThreadId, fromOffset, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const content = (await readFile(executorLogPath, 'utf8').catch(() => '')).slice(fromOffset)
    const completedTurnCount = [
      ...content.matchAll(
        new RegExp(
          `codex shared turn request finished[^\\n]* thread_id=${sideThreadId}[^\\n]* outcome=completed`,
          'g'
        )
      ),
    ].length
    assert.ok(
      !content.includes(
        `codex shared thread unsubscribe background started thread_id=${sideThreadId}`
      ),
      'The active temporary-chat thread was unsubscribed between its two turns'
    )
    if (completedTurnCount >= 2) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The temporary-chat follow-up did not complete on the retained side thread')
}

async function handoffEvents(body, source, mainReply) {
  const input = modelRequestTexts(body, 'user')
  if (input.includes(HANDOFF_MESSAGE)) {
    assert.ok(input.includes(SOURCE_PROMPT), 'The handoff did not resume the original main chat')
    assert.ok(!input.includes(INITIAL_PROMPT), 'Private side chat history reached the main chat')
    // A terminal transcript refresh could otherwise hide a missing live user message.
    await mainReply
    return [assistantMessage(HANDOFF_DONE)]
  }
  if (!input.includes(HANDOFF_PROMPT)) return null

  const parent = /Parent conversation_id: (conv_[\w-]+)/.exec(input)?.[1]
  assert.ok(parent, 'The resumed model did not receive a parent conversation address')
  assert.deepEqual(JSON.parse(Buffer.from(parent.slice(5), 'base64url').toString()), [
    source.deviceId,
    source.taskId,
  ])
  const callId = 'temporary-chat-handoff'
  if (requestContainsToolOutput(body, callId)) {
    const receipt = controlResult(readMcpToolOutput(body, callId))
    assert.equal(receipt?.operation?.conversation_id, parent)
    assert.equal(receipt.operation.delivery_status, 'accepted')
    assert.equal(receipt.duplicate, false)
    return [assistantMessage(`${HANDOFF_SENT} ${FORWARD_LINKS}`)]
  }
  return mcpToolRequestEvents(body, {
    toolName: 'continue_conversation',
    directToolName: 'mcp__wework_control__continue_conversation',
    argumentsValue: { conversation_id: parent, message: HANDOFF_MESSAGE, request_key: callId },
    searchCallId: callId + '-search',
    toolCallId: callId,
  }).events
}

export function createDesktopScenario({
  captureScreenshot,
  executorHome,
  resultDir,
  uiTimeoutMs,
  workspacePath,
}) {
  let active = false
  let followUpRequestCount = 0
  let recoveredModelHistory = null
  let handoffSource
  const mainReply = Promise.withResolvers()
  let initialModel
  const filePreview = createTemporaryChatFilePreview(workspacePath)
  let releaseSource
  let releaseFollowUp
  const sourceRelease = new Promise(resolve => {
    releaseSource = resolve
  })
  const followUpRelease = new Promise(resolve => {
    releaseFollowUp = resolve
  })

  return {
    async handleHttp(request, response, url) {
      if (
        !active ||
        request.method !== 'POST' ||
        !['/v1/responses', '/responses'].includes(url.pathname)
      ) {
        return false
      }

      const body = await readJson(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const input = latestModelInputText(body)
      const responseId = `wework-temporary-chat-${Date.now()}`
      const handoff = handoffSource && (await handoffEvents(body, handoffSource, mainReply.promise))
      if (handoff) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([responseCreated(responseId), ...handoff, responseCompleted(responseId)])
        )
        return true
      }
      if (filePreview.respond(body, response)) return true
      const match = [
        [SENT_LINKS, LINKS_DONE],
        [RECOVERY_PROMPT, RECOVERY_COMPLETION],
        [LEGACY_PROMPT, LEGACY_COMPLETION],
        [FOLLOW_UP_PROMPT, FOLLOW_UP_COMPLETION],
        [INITIAL_PROMPT, INITIAL_COMPLETION],
        [SOURCE_PROMPT, SOURCE_COMPLETION],
      ].find(([prompt]) => input.includes(prompt))
      if (!match) return false
      const [prompt, completion] = match
      if (prompt === INITIAL_PROMPT) initialModel = body.model
      if (prompt === RECOVERY_PROMPT) {
        recoveredModelHistory = JSON.stringify(body.input ?? body.messages ?? [])
      }
      if (prompt === FOLLOW_UP_PROMPT) {
        followUpRequestCount += 1
      }
      if (prompt === SOURCE_PROMPT) {
        const stream = streamingAssistantResponse(responseId, completion)
        response.writeHead(200, {
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Content-Type': 'text/event-stream; charset=utf-8',
        })
        response.flushHeaders()
        response.write(sse(stream.start))
        await sourceRelease
        response.end(sse(stream.finish))
        return true
      }
      if (prompt !== FOLLOW_UP_PROMPT) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(
          sse([
            responseCreated(responseId),
            assistantMessage(completion),
            responseCompleted(responseId),
          ])
        )
        return true
      }

      const stream = streamingAssistantResponse(responseId, completion)
      response.writeHead(200, {
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Content-Type': 'text/event-stream; charset=utf-8',
      })
      response.flushHeaders()
      response.write(sse(stream.start))
      await followUpRelease
      response.end(sse(stream.finish))
      return true
    },

    async verify(control) {
      active = true
      const taskTimeoutMs = Math.max(uiTimeoutMs, 30_000)
      await createLocalProject(control, workspacePath, uiTimeoutMs)
      await control.command('waitFor', MAIN_COMPOSER, { timeoutMs: uiTimeoutMs })
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL, ACTIVE_SURFACE)

      const knownRows = new Set(
        JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
          testId.startsWith('runtime-local-task-row-')
        )
      )
      await control.command('fill', MAIN_COMPOSER, { value: SOURCE_PROMPT })
      await control.command('press', MAIN_COMPOSER, { key: 'Enter' })
      const sourceTaskRow = await waitForNewTaskRow(control, knownRows, taskTimeoutMs)
      const sourceTaskId = sourceTaskRow.replace('runtime-local-task-row-', '')
      await expandProject(control, uiTimeoutMs)
      await control.command('waitFor', `[data-testid="${sourceTaskRow}"]`, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', `[data-testid="${sourceTaskRow}"]`)
      await control.command('waitFor', '[data-testid="user-message-content"]', {
        text: SOURCE_PROMPT,
        timeoutMs: taskTimeoutMs,
      })
      const sourceAddress = await waitForRuntimeSource(control, sourceTaskId, taskTimeoutMs)

      const primary = process.platform === 'darwin' ? 'Meta' : 'Control'
      await control.command('waitFor', ACTIVE_COMPOSER, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('nativePress', ACTIVE_COMPOSER, { key: `${primary}+Alt+S` })
      await control.command('waitFor', SIDE_COMPOSER, { timeoutMs: uiTimeoutMs })
      await assertComposerBottomSpacing(control, uiTimeoutMs)
      await selectSideChatModel(control)
      const sideModelButton = `${SIDE_CHAT} [data-testid="model-selector-button"]`
      const pickerFocus =
        '[data-model-selector-layer="true"]:focus, [data-model-selector-layer="true"] :focus'
      await control.command('nativePress', SIDE_COMPOSER, { key: 'Control+Shift+M' })
      await control.command('waitFor', `${sideModelButton}[aria-expanded="true"]`, {
        timeoutMs: 5_000,
      })
      assert.equal(
        await control.command('getAttribute', MAIN_MODEL_SELECTOR, { value: 'aria-expanded' }),
        'false'
      )
      await control.command('waitFor', pickerFocus, { visible: true, timeoutMs: 5_000 })
      await control.command('nativePress', pickerFocus, { key: 'Control+Shift+M' })
      await control.command('waitFor', `${sideModelButton}[aria-expanded="false"]`, {
        timeoutMs: 5_000,
      })
      const executorLogPath = join(resultDir, 'executor.log')
      const executorLogOffset = (await readFile(executorLogPath, 'utf8').catch(() => '')).length
      await control.command('dropFile', SIDE_COMPOSER, {
        filename: ATTACHMENT_FILENAME,
        mimeType: 'text/plain',
        value: Buffer.from(ATTACHMENT_TEXT).toString('base64'),
      })
      await control.command('waitFor', `${SIDE_CHAT} [data-testid="attachment-badge"]`, {
        text: ATTACHMENT_FILENAME,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('fill', SIDE_COMPOSER, { value: INITIAL_PROMPT })
      await control.command('press', SIDE_COMPOSER, { key: 'Enter' })
      await control.command('waitFor', `${SIDE_CHAT} [data-testid="message-assistant"]`, {
        text: INITIAL_COMPLETION,
        timeoutMs: taskTimeoutMs,
      })
      assert.equal(
        initialModel,
        SIDE_MODEL_ID,
        'The first temporary-chat message did not use the selected model'
      )
      await assertSideChatBottomAnchored(control)
      const [scrollMetrics] = JSON.parse(await control.command('getElementMetrics', SIDE_SCROLL))
      const [firstUserMetrics] = JSON.parse(
        await control.command('getElementMetrics', `${SIDE_CHAT} [data-testid="message-user"]`)
      )
      assert.ok(scrollMetrics && firstUserMetrics, 'The first side-chat message was not measurable')
      assert.ok(
        firstUserMetrics.top >= scrollMetrics.top - 1 &&
          firstUserMetrics.top <= scrollMetrics.top + 40,
        'The first side-chat message did not start at the top of the viewport'
      )
      await waitForThinkingToSettle(control, taskTimeoutMs)
      const sideThread = await waitForRetainedSideThread(
        executorLogPath,
        sourceTaskId,
        executorLogOffset,
        taskTimeoutMs
      )
      assert.match(
        (await readFile(executorLogPath, 'utf8')).slice(executorLogOffset),
        new RegExp(
          `codex shared thread request finished task_id=${sideThread.taskId}[^\\n]* operation=thread/fork[^\\n]* thread_id=${sideThread.threadId}`
        ),
        'The temporary chat did not fork the real source thread'
      )

      await narrowSideChatPanel(control, uiTimeoutMs)
      const narrowWidth = await assertTextAttachmentFits(control, uiTimeoutMs)
      assert.ok(narrowWidth < 360, 'The attachment regression did not exercise a narrow container')
      const expandButton =
        '[data-testid="workbench-main-header"] [data-testid="toggle-right-workspace-panel-expanded-button"]'
      await control.command('click', expandButton)
      const expandedWidth = await assertTextAttachmentFits(control, uiTimeoutMs)
      assert.ok(expandedWidth > narrowWidth, 'The text attachment did not grow with its container')
      await assertComposerBottomSpacing(control, uiTimeoutMs, true)
      await control.command('click', expandButton)
      const restoredWidth = await assertTextAttachmentFits(control, uiTimeoutMs)
      assert.ok(
        Math.abs(restoredWidth - narrowWidth) <= 1,
        'The text attachment did not shrink after restoring the panel'
      )
      await assertComposerBottomSpacing(control, uiTimeoutMs)
      await captureScreenshot(control, 'temporary-chat-text-attachment-narrow.png', SIDE_CHAT)

      await expandProject(control, uiTimeoutMs)
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', MAIN_COMPOSER, { stableMs: 300, timeoutMs: uiTimeoutMs })
      await control.command('click', `[data-testid="${sourceTaskRow}"]`)
      await control.command('waitFor', `${SIDE_CHAT} [data-testid="message-assistant"]`, {
        text: INITIAL_COMPLETION,
        timeoutMs: taskTimeoutMs,
      })

      await control.command('fill', SIDE_COMPOSER, { value: FOLLOW_UP_PROMPT })
      await control.command('press', SIDE_COMPOSER, { key: 'Enter' })
      try {
        await waitForFollowUpRequest(() => followUpRequestCount, uiTimeoutMs)
        await control.command('waitFor', `${SIDE_CHAT} [data-testid="thinking-indicator"]`, {
          visible: true,
          timeoutMs: taskTimeoutMs,
        })
        const userMetrics = JSON.parse(
          await control.command(
            'getElementMetrics',
            `${SIDE_CHAT} [data-testid="user-message-content"]`
          )
        )
        const thinkingMetrics = JSON.parse(
          await control.command(
            'getElementMetrics',
            `${SIDE_CHAT} [data-testid="thinking-indicator"]`
          )
        )
        const latestUser = userMetrics.at(-1)
        const thinking = thinkingMetrics.at(-1)
        assert.ok(latestUser && thinking, 'The follow-up ordering elements were not measurable')
        assert.ok(
          latestUser.top < thinking.top,
          `The thinking indicator appeared above the direct follow-up: ${JSON.stringify({
            latestUser,
            thinking,
          })}`
        )
        await captureScreenshot(control, '01-temporary-chat-follow-up-order.png', ACTIVE_SURFACE)

        await expandProject(control, uiTimeoutMs)
        await control.command('click', '[data-testid="new-chat-button"]')
        await control.command('waitFor', MAIN_COMPOSER, { stableMs: 300, timeoutMs: uiTimeoutMs })
        await control.command('click', `[data-testid="${sourceTaskRow}"]`)
        await control.command('waitFor', `${SIDE_CHAT} [data-testid="user-message-content"]`, {
          text: FOLLOW_UP_PROMPT,
          timeoutMs: taskTimeoutMs,
        })
        await assertSideChatBottomAnchored(control)

        const restoredSideChat = JSON.parse(await control.command('snapshot', SIDE_CHAT))
        assert.ok(
          restoredSideChat.text.includes(INITIAL_PROMPT),
          'Switching conversations cleared the temporary chat initial message'
        )
        assert.ok(
          restoredSideChat.text.includes(FOLLOW_UP_PROMPT),
          'Switching conversations cleared the temporary chat follow-up'
        )
        releaseFollowUp()
        await control.command('waitFor', `${SIDE_CHAT} [data-testid="message-assistant"]`, {
          text: FOLLOW_UP_COMPLETION,
          timeoutMs: taskTimeoutMs,
        })
        await waitForThinkingToSettle(control, taskTimeoutMs)
        await waitForSecondTurnOnSideThread(
          executorLogPath,
          sideThread.threadId,
          executorLogOffset,
          taskTimeoutMs
        )
        for (let switchCount = 0; switchCount < 2; switchCount += 1) {
          await expandProject(control, uiTimeoutMs)
          await control.command('click', '[data-testid="new-chat-button"]')
          await control.command('waitFor', MAIN_COMPOSER, {
            stableMs: 300,
            timeoutMs: uiTimeoutMs,
          })
          await control.command('click', `[data-testid="${sourceTaskRow}"]`)
          for (const text of [INITIAL_COMPLETION, FOLLOW_UP_COMPLETION]) {
            await control.command('waitFor', `${SIDE_CHAT} [data-testid="message-assistant"]`, {
              text,
              timeoutMs: uiTimeoutMs,
            })
          }
          await assertSideChatBottomAnchored(control)
        }
        await captureScreenshot(control, '02-temporary-chat-two-turns.png', ACTIVE_SURFACE)

        // A capability update waits for native turns to finish before rebuilding Codex.
        releaseSource()
        await control.command(
          'waitFor',
          `${ACTIVE_SURFACE} [data-testid="desktop-workbench-main"] [data-testid="message-assistant"]`,
          { text: SOURCE_COMPLETION, timeoutMs: taskTimeoutMs }
        )
        const address = {
          deviceId: sourceAddress.deviceId,
          taskId: sideThread.taskId,
          threadId: sideThread.threadId,
          workspacePath: sourceAddress.workspacePath,
        }
        const expectedMessages = [
          { role: 'user', content: INITIAL_PROMPT },
          { role: 'assistant', content: INITIAL_COMPLETION },
          { role: 'user', content: FOLLOW_UP_PROMPT },
          { role: 'assistant', content: FOLLOW_UP_COMPLETION },
        ]
        const assertions = {
          address,
          expectedMessages,
          sideChatSelector: SIDE_CHAT,
          forbiddenTexts: [SOURCE_PROMPT, SOURCE_COMPLETION],
        }
        const recovery = await verifyTemporaryChatCacheRecovery(control, {
          ...assertions,
          sourceTaskRow,
          mainComposerSelector: MAIN_COMPOSER,
          uiTimeoutMs,
          resultDir,
        })
        await captureScreenshot(control, '03-temporary-chat-cache-recovered.png', SIDE_CHAT)
        const forwarding = {
          surface: ACTIVE_SURFACE,
          side: SIDE_CHAT,
          expandButton,
          timeoutMs: uiTimeoutMs,
        }
        await verifyTemporaryChatForwarding(control, recovery.restored.messages, forwarding)

        const legacy = await createLegacyTemporaryChat(control, {
          workspacePath: sourceAddress.workspacePath,
          resultDir,
          uiTimeoutMs: taskTimeoutMs,
        })
        const restart = await restartTemporaryChatCapabilities(control, {
          executorHome,
          resultDir,
          workspacePath: sourceAddress.workspacePath,
          uiTimeoutMs: taskTimeoutMs,
        })
        await control.command('fill', SIDE_COMPOSER, { value: RECOVERY_PROMPT })
        await control.command('press', SIDE_COMPOSER, { key: 'Enter' })
        await control.command('waitFor', `${SIDE_CHAT} [data-testid="message-assistant"]`, {
          text: RECOVERY_COMPLETION,
          timeoutMs: taskTimeoutMs,
        })
        await waitForThinkingToSettle(control, taskTimeoutMs)
        expectedMessages.push(
          { role: 'user', content: RECOVERY_PROMPT },
          { role: 'assistant', content: RECOVERY_COMPLETION }
        )
        const resumedSnapshot = await assertTemporaryChatMessages(control, {
          ...assertions,
          requireAllRendered: false,
        })
        const searchMessage =
          resumedSnapshot.messages.find(
            message =>
              message.role === 'assistant' &&
              !resumedSnapshot.renderedMessageIds.includes(message.id)
          ) ?? resumedSnapshot.messages.findLast(message => message.role === 'assistant')
        assert.ok(searchMessage, 'Temporary chat search requires an assistant message')
        const sideFindKey = process.platform === 'darwin' ? 'Meta+F' : 'Control+F'
        const findBar = '[data-testid="conversation-find-bar"]'
        const findInput = '[data-testid="conversation-find-input"]'
        const settledFindCount =
          '[data-testid="conversation-find-bar"]:has([data-testid="conversation-find-input"]:not([aria-busy="true"])) [data-testid="conversation-find-count"]'
        await control.command('nativePress', SIDE_COMPOSER, { key: sideFindKey })
        await control.command('waitFor', findInput, { visible: true, timeoutMs: uiTimeoutMs })
        await control.command('waitFor', findInput + ':focus', {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('fill', findInput, { value: searchMessage.content })
        await control.command('waitFor', settledFindCount, {
          text: '1 / 1',
          timeoutMs: uiTimeoutMs,
        })
        assert.match(
          (await control.command('getText', settledFindCount)).trim(),
          /^1 \/ 1 (?:results|个结果)$/,
          'Temporary chat search must find exactly one message'
        )
        await control.command('waitFor', SIDE_CHAT + ' [data-testid="assistant-message-content"]', {
          text: searchMessage.content,
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        let searchHighlight
        const highlightDeadline = Date.now() + uiTimeoutMs
        do {
          searchHighlight = JSON.parse(
            await control.command(
              'getConversationSearchHighlightMetrics',
              SIDE_CHAT + ' [data-testid="assistant-message-content"]',
              { text: searchMessage.content }
            )
          )
          if (
            searchHighlight.ranges.some(
              range => range.text === searchMessage.content && range.height > 0
            )
          )
            break
          await new Promise(resolve => setTimeout(resolve, 100))
        } while (Date.now() < highlightDeadline)
        assert.ok(
          searchHighlight.ranges.some(
            range => range.text === searchMessage.content && range.height > 0
          ),
          'Temporary chat search did not highlight the selected message'
        )
        await control.command('nativePress', findInput, { key: 'Escape' })
        await control.command('waitFor', findBar, { visible: false, timeoutMs: uiTimeoutMs })
        assert.ok(
          recoveredModelHistory,
          'The resumed side chat did not reach the real model transport'
        )
        assert.match(recoveredModelHistory, /Only when the user explicitly asks here/)
        assert.match(recoveredModelHistory, /A summary request alone stays here\./)
        const mainUserMessages = async () =>
          (await readCachedMessages(control, sourceAddress))
            .filter(message => message.role === 'user')
            .map(message => message.content)
        assert.deepEqual(
          await mainUserMessages(),
          [SOURCE_PROMPT],
          'A plain summary escaped the side chat'
        )
        let previousIndex = -1
        for (const { content } of expectedMessages.slice(0, -1)) {
          const index = recoveredModelHistory.indexOf(content)
          assert.ok(index > previousIndex, `The resumed model history lost or reordered ${content}`)
          assert.equal(recoveredModelHistory.indexOf(content, index + content.length), -1)
          previousIndex = index
        }
        const resumedLog = (await readFile(executorLogPath, 'utf8')).slice(restart.afterLogOffset)
        assert.match(
          resumedLog,
          new RegExp(
            `codex shared thread request finished[^\\n]* operation=thread/resume[^\\n]* thread_id=${sideThread.threadId}`
          ),
          'The same temporary-chat thread was not resumed by the rebuilt native Codex'
        )
        const listed = await requestExecutor(control, 'runtime.tasks.list', {}, taskTimeoutMs)
        const listedTasks = listed.workspaces.flatMap(workspace => workspace.tasks)
        assert.ok(listedTasks.some(task => task.taskId === sourceTaskId))
        assert.ok(
          listedTasks.every(
            task =>
              task.taskId !== address.taskId && task.runtimeHandle?.threadId !== address.threadId
          ),
          'The recovered temporary chat leaked into the task list'
        )
        await writeFile(
          join(resultDir, 'temporary-chat-resumed.json'),
          JSON.stringify(
            {
              address,
              restart,
              expectedMessages,
              modelHistoryVerified: true,
              listedTaskIds: listedTasks.map(task => task.taskId),
            },
            null,
            2
          )
        )
        await captureScreenshot(control, '04-temporary-chat-capability-resumed.png', SIDE_CHAT)
        // Keep the cache recovery's exact plain-text transcript assertions unchanged.
        await filePreview.verify(control, {
          sourceAddress,
          sideTaskId: sideThread.taskId,
          sideChatSelector: SIDE_CHAT,
          sideComposerSelector: SIDE_COMPOSER,
        })
        handoffSource = sourceAddress
        await control.command('fill', SIDE_COMPOSER, { value: HANDOFF_PROMPT })
        await control.command('press', SIDE_COMPOSER, { key: 'Enter' })
        await control.command('waitFor', `${SIDE_CHAT} [data-testid="message-assistant"]`, {
          text: HANDOFF_SENT,
          timeoutMs: taskTimeoutMs,
        })
        const main = `${ACTIVE_SURFACE} [data-testid="desktop-workbench-conversation-layout"]`
        const bubbles = `${main} [data-testid="user-message-content"]`
        const assertSummaryOnce = async stage => {
          const rendered = JSON.parse(
            await control.command('getElementMetrics', bubbles, { value: 'includeText' })
          )
          assert.equal(
            rendered.filter(row => row.text === HANDOFF_MESSAGE).length,
            1,
            `Expected one summary in the main pane ${stage}`
          )
          assert.deepEqual(await mainUserMessages(), [SOURCE_PROMPT, HANDOFF_MESSAGE])
        }
        await control.command('waitFor', bubbles, {
          text: HANDOFF_MESSAGE,
          timeoutMs: uiTimeoutMs,
        })
        await assertSummaryOnce('before the main reply')
        mainReply.resolve()
        await control.command('waitFor', `${main} [data-testid="message-assistant"]`, {
          text: HANDOFF_DONE,
          timeoutMs: taskTimeoutMs,
        })
        await assertSummaryOnce('after the main reply')
        handoffSource = undefined
        const mainComposer = await reopenForwardedLinks(
          control,
          await readCachedMessages(control, address),
          forwarding
        )
        await assertSummaryOnce('after reopening the unsent link draft')
        await control.command('press', mainComposer, { key: 'Enter' })
        await control.command('waitFor', `${main} [data-testid="message-assistant"]`, {
          text: LINKS_DONE,
          timeoutMs: taskTimeoutMs,
        })
        assert.deepEqual(await mainUserMessages(), [
          SOURCE_PROMPT,
          HANDOFF_MESSAGE,
          `${HANDOFF_SENT} ${SENT_LINKS}`,
        ])
        await assertExpiredLegacyTemporaryChat(control, {
          fixture: legacy,
          resultDir,
          uiTimeoutMs: taskTimeoutMs,
        })
      } finally {
        mainReply.resolve()
        releaseSource()
        releaseFollowUp()
      }
    },
  }
}
