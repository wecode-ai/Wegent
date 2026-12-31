import { startTaskFromStandIn } from '../modules/stand-in-profile-navigation.mjs'
import assert from 'node:assert/strict'
import { createDesktopScenario as createSessions } from './stand-in-sessions.scenario.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  countTextOccurrences,
  getSingleElementMetrics,
  waitForElementInsideScroller,
  waitForElementWidth,
} from '../modules/conversation-layout.mjs'
import { isDetachedResponsesContext } from '../modules/model-tool-output.mjs'
import { isCollaborationSubagentRequest } from '../modules/subagent-request.mjs'
import { storyUntil } from '../modules/stand-in-source-story-evidence.mjs'
import { holdDatabaseLock } from '../modules/database-lock.mjs'
import {
  assistantMessage,
  createSse,
  isReplyPredictionRequest,
  modelMessageText,
  readRequestBody,
  responseCreated,
  responseCompleted,
  selectTool,
  streamingTextEvents,
  toolOutputText,
} from '../modules/response-protocol.mjs'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import { reasoningEvents, textDeltaEvents } from '../modules/streaming-text-fixture.mjs'

const FIRST = 'STAND_IN_NATIVE_BACKGROUND_REQUEST'
const NEXT = 'STAND_IN_NATIVE_SECOND_MESSAGE'
const AUTO = 'STAND_IN_NATIVE_AUTOMATIC_GUIDANCE'
const CHILD = 'STAND_IN_NATIVE_CHILD_WORK'
const CHILD_RESULT = 'Native child verified its isolated work.'
const START = '我先安排一次后台检查。'
const ACKNOWLEDGEMENT = '已交给原生子代理，你可以继续交代其他事情。'
const ACKNOWLEDGEMENT_ID = 'native-chat-acknowledgement'
const RESULT = '原生子代理已经完成后台检查。'
// With its header and the reply, this quote crosses the ten-line user message threshold.
const RESULT_PARAGRAPHS = [
  RESULT,
  '明天下午两点的客户演示还有一项准备工作。',
  '会议邀请已送达，三位参会人都已确认。',
  '演示账号可以登录，试用期到本周五结束。',
  '测试数据已更新，订单和报表的金额一致。',
  '同事可以打开演示文档，访客打开时却需要申请权限。',
  '请先确认客户能否以访客身份查看文档。',
  '确认后再把演示链接放进会议邀请，并提醒参会人用收到邀请的邮箱登录，以免会议开始时无法打开文档。',
]
const NOTIFICATION_REQUEST = '请再核对一下访客权限，完成后提醒我。'
const NOTIFICATION_RESULT = '助理已完成后台核对。'
const NOTIFICATION_RESULT_ID = 'native-chat-notification-result'
const NOTIFICATION_RESPONSE_ID = 'native-chat-notification'
const CHAT =
  '[data-workspace-tab-content][aria-hidden="false"] [data-testid="stand-in-conversation"]'
const TRANSCRIPT = `${CHAT} [data-testid="right-workspace-chat-scroll-area"]`
const WAITING = `${CHAT} [data-testid="message-assistant-waiting"]`
const PROGRESS = `${CHAT} [data-testid="assistant-progress"]`
const QUOTE_PREVIEW = `${CHAT} [data-testid="assistant-message-quote-preview"]`
const QUOTE_TOGGLE = '[data-testid="toggle-message-quote-button"]'

async function quoteMessage(control, source, expectedText) {
  const region = `${CHAT} [data-testid="message-hover-region"]:has(${source})`
  await control.command('hover', region)
  await control.command('clickWhenEnabled', `${region} [data-testid="quote-message-button"]`, {
    visible: true,
  })
  return control.command('waitFor', `${QUOTE_PREVIEW} blockquote`, {
    text: expectedText,
    visible: true,
  })
}

async function removeQuote(control) {
  await control.command('clickWhenEnabled', `${CHAT} [data-testid="remove-message-quote-button"]`)
  await control.command('waitFor', QUOTE_PREVIEW, { visible: false })
}

async function verifyNarrowQuotePreview(control, captureScreenshot) {
  const size = await control.command('setMainWindowSize', 'body', {
    value: JSON.stringify({ width: 560, height: 740 }),
  })
  try {
    await waitForElementWidth(control, 'body', width => width <= 560, 'Narrow assistant window')
    await control.command('waitFor', `${QUOTE_PREVIEW} ${QUOTE_TOGGLE}[aria-expanded="true"]`, {
      visible: true,
    })
    const preview = await getSingleElementMetrics(control, QUOTE_PREVIEW, 'Narrow quote preview')
    assert.ok(preview.scrollWidth <= preview.clientWidth + 1, 'The preview fits the composer')
    const text = await getSingleElementMetrics(
      control,
      QUOTE_PREVIEW + ' blockquote',
      'Wrapped quote'
    )
    assert.ok(
      text.scrollWidth <= text.clientWidth + 1,
      'The quoted sentence wraps inside the preview'
    )
    assert.ok(text.scrollHeight > text.clientHeight, 'The full quote remains scrollable')
    await captureScreenshot(control, 'assistant-quote-preview-expanded-narrow.png')
  } finally {
    await control.command('setMainWindowSize', 'body', { value: size })
  }
}

async function verifyLongQuote(control, container, captureScreenshot) {
  const quote = `${container} blockquote`
  const toggle = `${container} ${QUOTE_TOGGLE}`
  const collapsed = `${toggle}[aria-expanded="false"]`
  const expanded = `${toggle}[aria-expanded="true"]`
  const stage = container === QUOTE_PREVIEW ? 'preview' : 'sent'
  const text = await control.command('waitFor', quote, { text: RESULT, visible: true })
  assert.equal(text.replace(/\n+/g, '\n'), `助理：${RESULT_PARAGRAPHS.join('\n')}`)
  await control.command('waitFor', collapsed, { visible: true })
  const compact = await getSingleElementMetrics(control, quote, `Collapsed ${stage} quote`)
  const lineHeight = await control.command('getComputedStyleValue', quote, { value: 'line-height' })
  assert.ok(compact.height <= 2 * parseFloat(lineHeight) + 1, 'At most two lines appear initially')
  assert.ok(compact.scrollHeight > compact.clientHeight, 'The long quote starts clipped')
  await captureScreenshot(control, `assistant-quote-${stage}.png`)
  await control.command('clickWhenEnabled', collapsed, { visible: true })
  await control.command('waitFor', expanded, { visible: true })
  const open = await getSingleElementMetrics(control, quote, `Expanded ${stage} quote`)
  assert.ok(open.height > compact.height, 'Expanding reveals more of the quoted answer')
  if (container === QUOTE_PREVIEW) await verifyNarrowQuotePreview(control, captureScreenshot)
  else await captureScreenshot(control, 'assistant-quote-sent-expanded.png')
  await control.command('clickWhenEnabled', expanded, { visible: true })
  await control.command('waitFor', collapsed, { visible: true })
  const closed = await getSingleElementMetrics(control, quote, `Collapsed ${stage} quote`)
  assert.equal(closed.height, compact.height, 'Collapsing restores the compact quote')
}

async function sendQuotedNotificationRequest(control, editor, captureScreenshot) {
  const result =
    '[data-testid="assistant-message-content"][data-runtime-item-id="native-chat-result"]'
  await control.command('waitFor', `${CHAT} ${result}`, {
    text: RESULT_PARAGRAPHS.at(-1),
    visible: true,
  })
  await control.command('fill', editor, { value: NOTIFICATION_REQUEST })
  const selection = '访客打开时却需要申请权限'
  await control.command('selectText', `${CHAT} ${result}`, { value: selection })
  await control.command(
    'clickWhenEnabled',
    '[data-testid="add-selection-to-conversation-button"]',
    {
      visible: true,
    }
  )
  const preview = await control.command('waitFor', `${QUOTE_PREVIEW} blockquote`, {
    text: selection,
    visible: true,
  })
  assert.equal(preview, `助理：${selection}`, 'Quote only the selected text with its author')
  await captureScreenshot(control, 'assistant-quote-selection.png')
  await removeQuote(control)
  assert.equal(await control.command('getValue', editor), NOTIFICATION_REQUEST)

  await quoteMessage(control, result, RESULT)
  await control.command('waitFor', `${editor}:focus`, { visible: true })
  await verifyLongQuote(control, QUOTE_PREVIEW, captureScreenshot)
  assert.equal(await control.command('getValue', editor), NOTIFICATION_REQUEST)
  await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
  await control.command('waitFor', QUOTE_PREVIEW, { visible: false })
}

function verifyQuotedTurn(input) {
  const latest = modelMessageText(
    input.findLast(item => item.role === 'user' && !isDetachedResponsesContext(item))
  )
  assert.ok(latest.includes(`> [!QUOTE] assistant\n> ${RESULT}`), 'Send the assistant quote header')
  assert.ok(
    latest.includes(`> ${RESULT_PARAGRAPHS.at(-1)}\n\n${NOTIFICATION_REQUEST}`),
    'The current user turn must contain the end of the quote followed by the new request'
  )
  for (const part of ['> [!QUOTE]', ...RESULT_PARAGRAPHS, NOTIFICATION_REQUEST]) {
    assert.equal(countTextOccurrences(latest, part), 1, `Send exactly one copy of ${part}`)
  }
}

async function verifyReopenedQuote(control, userReply, captureScreenshot) {
  const bubble = `${CHAT} ${userReply}`
  const reply = `${bubble} .user-markdown`
  await control.command('waitFor', reply, { text: NOTIFICATION_REQUEST, visible: true })
  const { element } = await waitForElementInsideScroller(
    control,
    reply,
    TRANSCRIPT,
    'The reply must remain visible below the collapsed quote after reopening'
  )
  assert.ok(element.hitTestVisible, 'The long quote must not obscure the reply')
  assert.equal(
    await control.command(
      'getElementCount',
      `${CHAT} [data-user-message-bubble]:has(> ${userReply}) [data-testid="toggle-user-message-button"]`
    ),
    '0',
    'Only the quote should collapse when the reply is short'
  )
  assert.equal(await control.command('getElementCount', `${bubble} blockquote`), '1')
  await verifyLongQuote(control, bubble, captureScreenshot)
  const quotedReply = await quoteMessage(control, userReply, NOTIFICATION_REQUEST)
  assert.equal(quotedReply, `我：${NOTIFICATION_REQUEST}`, 'Quoting a reply omits its parent quote')
  await captureScreenshot(control, 'assistant-quote-reply.png')
  await removeQuote(control)
}

function progressEvents(id, text, outputIndex) {
  return reasoningEvents(id, text).map(event => ({ ...event, output_index: outputIndex }))
}

async function assertAssistantBubble(control, selector) {
  const style = {
    backgroundColor: await control.command('getComputedStyleValue', selector, {
      value: 'background-color',
    }),
    boxShadow: await control.command('getComputedStyleValue', selector, { value: 'box-shadow' }),
    borderTopWidth: await control.command('getComputedStyleValue', selector, {
      value: 'border-top-width',
    }),
  }
  const muted = await control.command('getComputedStyleValue', 'html', { value: '--color-muted' })
  assert.match(muted, /^\d+\s+\d+\s+\d+$/, 'The selected theme provides a muted RGB surface')
  assert.equal(
    style.backgroundColor,
    `rgb(${muted.split(/\s+/).join(', ')})`,
    'The assistant bubble uses the muted surface from the selected theme'
  )
  const maxWidth = await control.command('getComputedStyleValue', selector, { value: 'max-width' })
  assert.match(maxWidth, /88%/, 'The assistant bubble caps at 88% of the thread column')
  assert.match(maxWidth, /72px/, 'The assistant bubble preserves 72px opposite-edge clearance')
  assert.equal(style.boxShadow, 'none')
  assert.equal(style.borderTopWidth, '0px')
  return style
}

/** Extend the CI-owned session checkpoint without another app or Backend lifecycle. */
export function createDesktopScenario(options) {
  return createNativeChatStory(options, createSessions(options))
}

export function createNativeChatStory(options, sessions) {
  // The cloud-device story exercises concurrent replies without the local session walkthrough.
  const resultText = sessions ? RESULT_PARAGRAPHS.join('\n\n') : RESULT
  let active = false
  let spawned = false
  let followedUp = false
  let automaticallyGuided = false
  let childResultObserved = false
  let nativeWaitObserved = false
  let lastWaitCallId
  let lastWaitResult
  let childResponse
  let notificationResponse
  let released = false
  let sequence = 0
  const reply = (response, events) => {
    const id = `native-stand-in-${++sequence}`
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
  }
  const start = streamingTextEvents('native-chat-start', START)
  const firstVisible = Promise.withResolvers()
  async function verifyFirstReply(control, chat, captureScreenshot) {
    try {
      await control.command('waitFor', chat + ' [data-testid="assistant-message-content"]', {
        text: START,
        visible: true,
        timeoutMs: options.uiTimeoutMs,
      })
      await captureScreenshot?.(control, 'remote-assistant-first.png', chat)
    } finally {
      firstVisible.resolve()
    }
  }
  async function verifyLiveReplies(control, chat) {
    const counts = {}
    for (const [id, expected] of [
      [start.itemId, START],
      [ACKNOWLEDGEMENT_ID, ACKNOWLEDGEMENT],
    ]) {
      const selector = `${chat} [data-testid="assistant-message-content"][data-runtime-item-id="${id}"]`
      await control.command('waitFor', selector, {
        text: expected,
        visible: true,
        timeoutMs: options.uiTimeoutMs,
      })
      counts[id] = await control.command('getElementCount', selector)
      assert.equal(counts[id], '1')
    }
    const text = await control.command('getText', chat)
    assert.ok(
      text.includes(START) && text.indexOf(START) < text.indexOf(ACKNOWLEDGEMENT),
      'Both updates must appear in order before the child finishes'
    )
    assert.ok(!released && !text.includes(RESULT))
    return counts
  }
  const releaseChild = () => {
    firstVisible.resolve()
    if (!childResponse || released) return
    released = true
    reply(childResponse, [assistantMessage(CHILD_RESULT)])
  }
  return {
    ...sessions,
    async handleHttp(request, response, url) {
      if (!active) return sessions.handleHttp(request, response, url)
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (isReplyPredictionRequest(body)) return false
      const input = JSON.stringify(body.input ?? [])
      if (input.includes(NOTIFICATION_REQUEST)) {
        verifyQuotedTurn(body.input)
        assert.equal(
          notificationResponse,
          undefined,
          'The notification request uses one model turn'
        )
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(createSse([responseCreated(NOTIFICATION_RESPONSE_ID)]))
        notificationResponse = response
        return true
      }
      if (isCollaborationSubagentRequest(request.headers) && input.includes(CHILD)) {
        assert.equal(childResponse, undefined, 'Create exactly one real native child')
        childResponse = response
        return true
      }
      if (!input.includes(FIRST)) return false
      if (lastWaitCallId) {
        const output = toolOutputText(body, lastWaitCallId)
        if (output != null) {
          lastWaitResult = output.slice(0, 2000)
          try {
            if (typeof JSON.parse(output).timed_out === 'boolean') nativeWaitObserved = true
          } catch {
            // Retain the result for diagnosis; the final assertion requires a real native wait.
          }
        }
      }
      if (!spawned) {
        spawned = true
        // An unphased stream can become a reply only when the transcript settles.
        reply(response, [
          ...start.start.slice(1),
          ...textDeltaEvents(start.itemId, START),
          ...start.finish.slice(0, -1),
          ...selectedToolCall(
            'native-chat-spawn',
            selectTool(body, 'spawn_agent', {
              task_name: 'stand_in_native_chat',
              message: CHILD,
            }),
            1
          ),
        ])
      } else if (released && input.includes(CHILD_RESULT)) {
        childResultObserved = true
        const result = assistantMessage(resultText)
        result.item.id = 'native-chat-result'
        reply(response, [result])
      } else {
        const receivedNext = input.includes(NEXT)
        const events = []
        if (receivedNext && !followedUp) {
          followedUp = true
          const acknowledgement = assistantMessage('第二句话已收到，原来的子代理继续执行。')
          acknowledgement.item.id = 'native-chat-followup'
          events.push(acknowledgement)
        } else if (!receivedNext && sequence === 1) {
          await firstVisible.promise
          const acknowledgement = assistantMessage(ACKNOWLEDGEMENT)
          acknowledgement.item.id = ACKNOWLEDGEMENT_ID
          events.push(acknowledgement)
        }
        if (input.includes(AUTO) && !automaticallyGuided) {
          automaticallyGuided = true
          events.push(assistantMessage('普通发送也已进入正在运行的这一轮。'))
        }
        for (const event of events) event.item.phase = 'commentary'
        lastWaitCallId = `native-chat-wait-${sequence}`
        // A held child alone is not a live signal. Emit progress after the acknowledgement.
        const progress =
          events[0]?.item.id === ACKNOWLEDGEMENT_ID
            ? progressEvents('native-chat-progress', 'Reviewing the pending result.', events.length)
            : []
        events.push(
          ...progress,
          ...selectedToolCall(
            lastWaitCallId,
            selectTool(body, 'wait_agent', {
              timeout_ms: 60000,
            }),
            events.length + Number(progress.length > 0)
          )
        )
        reply(response, events)
      }
      return true
    },
    async verifyConcurrentReply(control, chat, send, verifyTurn) {
      active = true
      try {
        // Slow project activity writes must not stall the owner's live conversation.
        const { cloud, captureScreenshot } = options
        const lock = await holdDatabaseLock(cloud, 'LOCK TABLES project_chat_messages WRITE')
        try {
          await send(FIRST)
          await storyUntil(
            () => Promise.resolve(Boolean(childResponse)),
            Boolean,
            options.modelResponseTimeoutMs,
            'The remote native child must reach the model'
          )
          await verifyFirstReply(control, chat, captureScreenshot)
          await control.command('waitFor', chat, {
            text: ACKNOWLEDGEMENT,
            timeoutMs: options.modelResponseTimeoutMs,
          })
          await verifyLiveReplies(control, chat)
          await captureScreenshot(control, 'remote-assistant-second.png', chat)
        } finally {
          await lock.release()
        }
        await send(NEXT)
        await control.command('waitFor', chat, {
          text: '第二句话已收到',
          timeoutMs: options.modelResponseTimeoutMs,
        })
        assert.ok(followedUp && !released && !childResponse.destroyed)
        releaseChild()
        await control.command('waitFor', chat, {
          text: RESULT,
          timeoutMs: options.modelResponseTimeoutMs,
        })
        assert.ok(childResultObserved && nativeWaitObserved)
        await verifyTurn(FIRST, RESULT)
      } finally {
        releaseChild()
        active = false
      }
    },
    async verify(control) {
      await sessions.verify(control)
      const rpc = (method, params) => requestExecutor(control, method, params, options.uiTimeoutMs)
      const editor = `${CHAT} [data-testid="chat-message-input"][contenteditable="true"]`
      const send = async text => {
        await control.command('fill', editor, { value: text })
        await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
      }
      const badge = '[data-testid="personal-stand-in-unread-count"]'
      try {
        await control.command('focusMainWindow', 'body')
        await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
        await control.command('waitFor', CHAT)
        await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
          text: '后续消息仍在第二段',
          timeoutMs: options.modelResponseTimeoutMs,
        })
        await control.command('waitFor', badge, { visible: false })
        active = true
        await send(FIRST)
        await storyUntil(
          () => Promise.resolve(Boolean(childResponse)),
          Boolean,
          options.modelResponseTimeoutMs,
          'The real native subagent must reach the model'
        )
        await verifyFirstReply(control, CHAT)
        const assistantContent = `${CHAT} [data-testid="assistant-message-content"]`
        const initialAcknowledgement = `${assistantContent}[data-runtime-item-id="${ACKNOWLEDGEMENT_ID}"]`
        await control.command('waitFor', initialAcknowledgement, {
          text: ACKNOWLEDGEMENT,
          visible: true,
          timeoutMs: options.modelResponseTimeoutMs,
        })
        await control.command('waitFor', PROGRESS, {
          text: '正在思考',
          visible: true,
          timeoutMs: options.uiTimeoutMs,
        })
        assert.equal(await control.command('getElementCount', `${PROGRESS} svg`), '1')
        assert.equal(
          await control.command('getElementCount', `${PROGRESS} > [aria-hidden="true"]`),
          '3',
          'Fresh progress after the acknowledgement shows the three dots'
        )
        assert.equal(await control.command('getText', PROGRESS), '正在思考')
        const primary = await rpc('runtime.tasks.get', { taskId: 'stand-in-chat-9001-primary' })
        assert.equal(
          primary.task.running,
          true,
          'The parent remains active while waiting on its native child'
        )
        const counts = await verifyLiveReplies(control, CHAT)
        const style = await assertAssistantBubble(control, initialAcknowledgement)
        const childHeld = Boolean(
          childResponse && !released && !childResponse.writableEnded && !childResponse.destroyed
        )
        assert.equal(
          childHeld,
          true,
          'The acknowledgement is visible while the native child is held'
        )
        console.log(
          '[stand-in-native-chat] acknowledgement-style',
          JSON.stringify({
            currentSelectorMatches: counts[ACKNOWLEDGEMENT_ID],
            style,
            parentRunning: primary.task.running,
            childHeld,
          })
        )
        await control.command('waitFor', WAITING, {
          visible: false,
          timeoutMs: options.uiTimeoutMs,
        })
        await control.command('waitFor', `${CHAT} [data-testid="send-message-button"]`, {
          visible: true,
          timeoutMs: options.uiTimeoutMs,
        })
        await control.command('waitFor', `${CHAT} [data-testid="pause-response-button"]`, {
          visible: false,
          timeoutMs: options.uiTimeoutMs,
        })
        // The explicit guide action remains available during the active parent turn.
        await control.command(
          'fill',
          `${CHAT} [data-testid="chat-message-input"][contenteditable="true"]`,
          {
            value: NEXT,
          }
        )
        await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-mode-menu-button"]`)
        await control.command('clickWhenEnabled', '[data-testid="guide-current-turn-option"]')
        await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
          text: '第二句话已收到',
          timeoutMs: options.modelResponseTimeoutMs,
        })
        assert.equal(released, false, 'Follow-up must be processed before the child completes')
        assert.equal(followedUp, true)
        await send(AUTO)
        await control.command('waitFor', `${CHAT} [data-testid="message-assistant"]`, {
          text: '普通发送也已进入正在运行的这一轮。',
          timeoutMs: options.modelResponseTimeoutMs,
        })
        assert.equal(automaticallyGuided, true)
        assert.equal(released, false)
        // Renderer controls can remain usable even after macOS gives focus to another app.
        // Establish that all foreground replies have been read before leaving the conversation.
        await control.command('focusMainWindow', 'body')
        await control.command('waitFor', badge, { visible: false })
        await startTaskFromStandIn(control)
        await control.command('closeMainWindowToTray', 'body')
        releaseChild()
        await control.command('waitFor', badge, {
          text: '1',
          timeoutMs: options.modelResponseTimeoutMs,
        })
        await control.command('focusMainWindow', 'body')
        await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
        await control.command('waitFor', `${CHAT} [data-testid="assistant-message-content"]`, {
          text: RESULT,
        })
        await control.command('waitFor', PROGRESS, {
          visible: false,
          timeoutMs: options.uiTimeoutMs,
        })
        assert.equal(
          childResultObserved,
          true,
          'The parent must receive the real child result before reporting it'
        )
        assert.equal(
          nativeWaitObserved,
          true,
          'The parent must successfully use native mailbox wait, not poll tool errors'
        )
        const followUp = `${CHAT} [data-testid="message-assistant"]:has([data-runtime-item-id="native-chat-followup"]):not(:has([data-runtime-item-id="native-chat-result"]))`
        await control.command('waitFor', followUp, { text: '第二句话已收到' })
        await control.command(
          'waitFor',
          `${CHAT} [data-testid="message-assistant"]:has([data-runtime-item-id="native-chat-result"]):not(:has([data-runtime-item-id="native-chat-followup"]))`,
          {
            text: RESULT,
          }
        )
        await control.command('waitFor', `${CHAT} [data-testid="processing-duration-label"]`, {
          visible: false,
        })
        // The long answer can move the earlier acknowledgement outside the virtualized window.
        await control.command('scrollIntoViewAsUser', followUp, { value: 'end' })
        await control.command('waitFor', initialAcknowledgement, {
          text: ACKNOWLEDGEMENT,
          visible: true,
          timeoutMs: options.uiTimeoutMs,
        })
        assert.equal(
          await control.command(
            'getElementCount',
            `${CHAT} :is([data-testid="final-processing-toggle"], [data-testid="processing-summary-header"])`
          ),
          '0',
          'The acknowledgement stays visible without exposing the tool timeline'
        )
        await control.command('scrollToBottomAsUser', TRANSCRIPT)
        await control.command('waitFor', badge, { visible: false })
        const after = await rpc('runtime.tasks.get', { taskId: 'stand-in-chat-9001-primary' })
        assert.equal(
          after.task.threadId,
          primary.task.threadId,
          'All messages remain in the same identity conversation'
        )
        await control.command('clearSystemNotifications', 'body')
        await sendQuotedNotificationRequest(control, editor, options.captureScreenshot)
        await storyUntil(
          () => Promise.resolve(Boolean(notificationResponse)),
          Boolean,
          options.modelResponseTimeoutMs,
          'The background notification request must reach the model'
        )
        const running = await rpc('runtime.tasks.get', { taskId: primary.task.taskId })
        assert.equal(running.task.threadId, primary.task.threadId)
        assert.equal(
          running.task.running,
          true,
          'The assistant turn is running with the model held'
        )
        const content = '[data-testid="user-message-content"]'
        const userMessage = `${CHAT} ${content}`
        const thinking = `${WAITING} [data-testid="thinking-indicator"][role="status"]`
        const dots = `${thinking} > [aria-hidden="true"]`
        await control.command('waitFor', PROGRESS, {
          visible: false,
          timeoutMs: options.uiTimeoutMs,
        })
        await control.command('waitFor', userMessage, {
          text: NOTIFICATION_REQUEST,
          visible: true,
          timeoutMs: options.uiTimeoutMs,
        })
        await control.command('waitFor', editor, {
          visible: true,
          timeoutMs: options.uiTimeoutMs,
        })
        let outputIndex = 0
        try {
          for (const [preference, animationName] of [
            ['no-preference', 'pulse'],
            ['reduce', 'none'],
          ]) {
            await control.command('setReducedMotion', 'body', { value: preference })
            // Give each check fresh activity on the same open model stream.
            notificationResponse.write(
              createSse(
                progressEvents(`motion-${preference}`, 'Checking the result.', outputIndex++)
              )
            )
            await control.command('waitFor', thinking, {
              text: '正在思考',
              visible: true,
              timeoutMs: options.uiTimeoutMs,
            })
            assert.equal(
              await control.command('getElementCount', dots),
              '3',
              `The held turn shows three thinking dots with ${preference}`
            )
            assert.equal(
              await control.command('getComputedStyleValue', `${dots}:last-child`, {
                value: 'animation-name',
              }),
              animationName,
              `The running indicator respects ${preference} while the model response is held`
            )
            if (preference === 'no-preference') {
              assert.equal(await control.command('getElementCount', `${thinking} svg`), '1')
              assert.equal(
                await control.command('getComputedStyleValue', `${dots}:nth-last-child(2)`, {
                  value: 'animation-delay',
                }),
                '0.25s',
                'The pulse shorthand must not reset the stagger between the dots'
              )
            }
          }
        } finally {
          await control.command('setReducedMotion', 'body', { value: 'system' })
        }
        await startTaskFromStandIn(control)
        await control.command('closeMainWindowToTray', 'body')
        const acknowledgement = assistantMessage('收到，正在核对。')
        acknowledgement.item.phase = 'commentary'
        const result = assistantMessage(NOTIFICATION_RESULT)
        result.item.id = NOTIFICATION_RESULT_ID
        notificationResponse.end(
          createSse([
            { ...acknowledgement, output_index: outputIndex },
            { ...result, output_index: outputIndex + 1 },
            responseCompleted(NOTIFICATION_RESPONSE_ID),
          ])
        )
        const notifications = await storyUntil(
          async () =>
            JSON.parse(await control.command('getSystemNotifications', 'body')).filter(
              item => item.address?.taskId === primary.task.taskId
            ),
          items => items.some(item => item.body === NOTIFICATION_RESULT),
          options.modelResponseTimeoutMs,
          'The assistant must deliver the final reply through the system notification channel'
        )
        assert.deepEqual(
          notifications.map(({ title, body }) => ({ title, body })),
          [{ title: '我的助理', body: NOTIFICATION_RESULT }],
          'The acknowledgement and result must produce only one system notification from the assistant'
        )
        await control.command('focusMainWindow', 'body')
        await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
        const assistantMessageContent = `${assistantContent}[data-runtime-item-id="${NOTIFICATION_RESULT_ID}"]`
        await control.command('waitFor', assistantMessageContent, {
          text: NOTIFICATION_RESULT,
          visible: true,
          timeoutMs: options.uiTimeoutMs,
        })
        await control.command('waitFor', WAITING, {
          visible: false,
          timeoutMs: options.uiTimeoutMs,
        })
        assert.equal(await control.command('getElementCount', WAITING), '0')
        await control.command('waitFor', userMessage, { text: NOTIFICATION_REQUEST, visible: true })
        const userMessageId = await control.command('getAttribute', userMessage, {
          text: NOTIFICATION_REQUEST,
          visible: true,
          value: 'data-search-region-id',
        })
        assert.ok(userMessageId, 'The reopened reply retains its message identifier')
        const userReply = `${content}[data-search-region-id=${JSON.stringify(userMessageId)}]`
        await verifyReopenedQuote(control, userReply, options.captureScreenshot)
        assert.match(
          await control.command('getComputedStyleValue', `${CHAT} div:has(> ${userReply})`, {
            value: 'background-color',
          }),
          /^rgb\((232, 243, 254|23, 62, 118)\)$/,
          'The user message uses a blue bubble background'
        )
        await assertAssistantBubble(control, assistantMessageContent)
      } finally {
        releaseChild()
        if (notificationResponse && !notificationResponse.writableEnded) notificationResponse.end()
        await control.command('focusMainWindow', 'body')
      }
      active = false
      await sessions.verifyArchiveRecovery(control)
      await sessions.verifySegmentRetention(control)
    },
    diagnostics() {
      return {
        sessions: sessions.diagnostics(),
        active,
        spawned,
        followedUp,
        childResultObserved,
        nativeWaitObserved,
        lastWaitResult,
        released,
        sequence,
      }
    },
  }
}
