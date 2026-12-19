import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { storyUntil } from './stand-in-source-story-evidence.mjs'

const PEER_ID = 'delayed-index-peer'
const PEER_NAME = 'Delayed Index Peer'
const PROFILE = 'fixture-org:fixture-user'
const CONVERSATION_ID = 'delayed-index-direct'
const MESSAGE_ID = 'DIRECT_DELAYED_INDEX_REPLY'
const REQUEST_ID = 'direct-delayed-index-inquiry'
const START_MARKER = 'DIRECT_DELAYED_INDEX_START'
const ASKED_MARKER = 'DIRECT_DELAYED_INDEX_ASKED'
const RESUMED_MARKER = 'DIRECT_DELAYED_INDEX_RESUMED'
const CLOSE_MARKER = 'DIRECT_DELAYED_INDEX_CLOSE'
const CLOSED_MARKER = 'DIRECT_DELAYED_INDEX_CLOSED'
const CHAT = '[data-testid="stand-in-conversation"]'
const INPUT = `${CHAT} [data-testid="chat-message-input"]`
const SEND = `${CHAT} [data-testid="send-message-button"]`

function parseCallLog(text) {
  return text
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line =>
      Object.fromEntries(
        line.split('\t').map(entry => {
          const index = entry.indexOf('=')
          return [entry.slice(0, index), entry.slice(index + 1)]
        })
      )
    )
}

function callStandInTool(body, id, name, args) {
  return mcpToolRequestEvents(body, {
    toolName: name,
    directToolName: `mcp__wework_stand_in__${name}`,
    argumentsValue: args,
    searchCallId: `${id}-search`,
    toolCallId: id,
  }).events
}

/**
 * Protocol integration: real Electron, Codex, MCP ask_dingtalk inquiry lifecycle,
 * DSH DingTalk provider, Executor and SQLite; only the external DWS CLI is simulated
 * with strict [--start, --end] filtering and search-index delay.
 */
export function createDirectDelayedIndexInquiry({ root, executorHome, modelResponseTimeoutMs }) {
  const subscriptionDbPath = join(
    executorHome,
    'runtime-work',
    'conversation-event-subscriptions.sqlite'
  )
  let active = false
  let inquiryId = null
  let resumeCount = 0
  let initialThreadId = null
  let firstCall = null
  let createMs = NaN

  const readCalls = async () =>
    parseCallLog(
      await readFile(join(root, 'delayed-index-calls.log'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
        return ''
      })
    )

  const readInquiryState = () => {
    if (!inquiryId) return null
    let db
    try {
      db = new DatabaseSync(subscriptionDbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 1000')
      const inquiryRow = db
        .prepare("SELECT value FROM records WHERE section='inquiries' AND id=?")
        .get(inquiryId)
      if (!inquiryRow) return null
      const inquiry = JSON.parse(inquiryRow.value)
      const observationRow = inquiry.observation_id
        ? db
            .prepare("SELECT value FROM records WHERE section='observations' AND id=?")
            .get(inquiry.observation_id)
        : null
      const observation = observationRow ? JSON.parse(observationRow.value) : null
      return { inquiry, observation }
    } catch {
      return null
    } finally {
      db?.close()
    }
  }

  const sendInConversation = async (control, message) => {
    await control.command('waitFor', INPUT, { visible: true })
    await control.command('fill', INPUT, { value: message })
    await control.command('clickWhenEnabled', SEND)
  }

  return {
    handleModelRequest(body) {
      if (!active) return null
      const latestUser = (body.input ?? []).filter(item => item.role === 'user').at(-1)
      const latestText = JSON.stringify(latestUser?.content ?? '')

      if (latestText.includes(START_MARKER)) {
        const findId = 'delayed-index-find-target'
        const askId = 'delayed-index-ask-dingtalk'
        if (!requestContainsToolOutput(body, findId)) {
          return callStandInTool(body, findId, 'find_dingtalk_inquiry_targets', {
            kind: 'direct',
            query: PEER_NAME,
            profile: PROFILE,
          })
        }
        if (!requestContainsToolOutput(body, askId)) {
          const found = JSON.parse(readMcpToolOutput(body, findId))
          const target = found.items?.find(item => item.id === PEER_ID)
          assert.ok(target, `Expected ${PEER_ID} in find_dingtalk_inquiry_targets output`)
          assert.ok(target.accountId, 'Verified inquiry target must include accountId')
          return callStandInTool(body, askId, 'ask_dingtalk', {
            requestId: REQUEST_ID,
            source: target,
            text: 'Please confirm the delayed index rule.',
          })
        }
        const asked = JSON.parse(readMcpToolOutput(body, askId))
        assert.equal(asked.status, 'waiting', 'ask_dingtalk must register a waiting inquiry')
        assert.ok(asked.inquiryId, 'ask_dingtalk must return an inquiryId')
        inquiryId = asked.inquiryId
        return [assistantMessage(ASKED_MARKER)]
      }

      if (
        inquiryId &&
        latestText.includes(`DingTalk inquiry ${inquiryId} received business feedback`)
      ) {
        assert.ok(
          latestText.includes(MESSAGE_ID),
          'Resumed inquiry feedback must contain the delayed reply message ID'
        )
        assert.ok(
          latestText.includes('Delayed direct confirmation'),
          'Resumed inquiry feedback must contain the delayed reply text'
        )
        resumeCount += 1
        return [assistantMessage(RESUMED_MARKER)]
      }

      if (inquiryId && latestText.includes(CLOSE_MARKER)) {
        const closeId = 'delayed-index-close-inquiry'
        if (!requestContainsToolOutput(body, closeId)) {
          return callStandInTool(body, closeId, 'close_dingtalk_inquiry', { inquiryId })
        }
        return [assistantMessage(CLOSED_MARKER)]
      }

      return null
    },

    async start({ control, rpc, taskId }) {
      await writeFile(
        join(root, 'delayed-index-spec.txt'),
        [
          `conversation_id=${CONVERSATION_ID}`,
          `sender_id=${PEER_ID}`,
          `message_id=${MESSAGE_ID}`,
          'visible_after_calls=1',
        ].join('\n')
      )
      const beforeTask = await rpc('runtime.tasks.get', { taskId })
      initialThreadId = beforeTask.task?.runtimeHandle?.threadId
      assert.ok(initialThreadId, 'Primary stand-in conversation must have an active threadId')

      active = true
      await sendInConversation(
        control,
        `${START_MARKER}: Ask ${PEER_NAME} to confirm the delayed index rule.`
      )
      await storyUntil(
        async () => ({
          task: (await rpc('runtime.tasks.get', { taskId })).task,
          transcript: await rpc('runtime.tasks.transcript', { taskId, limit: 100 }),
        }),
        value =>
          Boolean(inquiryId) &&
          value.task?.status === 'done' &&
          value.transcript.messages?.some(
            message => message.role === 'assistant' && message.content?.includes(ASKED_MARKER)
          ),
        modelResponseTimeoutMs,
        'Primary conversation must send the ask_dingtalk inquiry and return to waiting state'
      )

      const initial = await storyUntil(
        async () => ({ calls: await readCalls(), state: readInquiryState() }),
        value =>
          value.calls.length >= 1 &&
          Date.parse(value.state?.observation?.checkpoint?.after) >= Date.parse(value.calls[0].end),
        25_000,
        'First inquiry poll must commit its empty watermark advance before delayed reply arrives'
      )
      const createTime = (
        await readFile(join(root, 'delayed-index-message-time.txt'), 'utf8')
      ).trim()
      createMs = Date.parse(createTime)
      assert.ok(Number.isFinite(createMs), 'Fixture must record a valid RFC3339 inquiry send time')
      firstCall = initial.calls[0]
      assert.equal(firstCall.returned, '0', 'First poll must simulate search-index lag (empty)')
      assert.ok(
        Date.parse(firstCall.end) > createMs,
        'First poll watermark must advance strictly past the delayed message createTime'
      )
      assert.ok(
        Date.parse(initial.state.observation.checkpoint.after) >= Date.parse(firstCall.end),
        'First poll watermark must be durably committed in conversation-event-subscriptions.sqlite'
      )
      assert.ok(
        Date.parse(initial.state.observation.checkpoint.overlapAfter) <= createMs,
        'Poll 1 must persist an overlap cursor covering the delayed message createTime'
      )
      if (initial.calls.length === 1) {
        assert.equal(initial.state.observation.sequence, 0)
        assert.equal(initial.state.inquiry.status, 'waiting')
        assert.equal(resumeCount, 0)
      }
    },

    async verify({ rpc, taskId }) {
      const recovered = await storyUntil(
        async () => ({
          calls: await readCalls(),
          state: readInquiryState(),
          task: (await rpc('runtime.tasks.get', { taskId })).task,
          transcript: await rpc('runtime.tasks.transcript', { taskId, limit: 100 }),
        }),
        value =>
          value.calls.length >= 2 &&
          resumeCount >= 1 &&
          value.task?.status === 'done' &&
          value.transcript.messages?.some(
            message => message.role === 'assistant' && message.content?.includes(RESUMED_MARKER)
          ),
        30_000,
        'Delayed inquiry reply must be caught by overlap poll and resume the original conversation'
      )

      const secondCall = recovered.calls[1]
      assert.equal(secondCall.returned, '1', 'Second poll must recover the delayed inquiry reply')
      assert.ok(
        Date.parse(secondCall.start) < Date.parse(firstCall.end),
        'Second poll must overlap backwards before Poll 1 committed watermark'
      )
      assert.ok(
        Date.parse(secondCall.start) <= createMs,
        'Second poll must overlap back to or before the delayed message createTime'
      )
      assert.equal(
        recovered.task.runtimeHandle.threadId,
        initialThreadId,
        'Delayed inquiry reply must resume the original conversation thread'
      )
      assert.ok(
        Number.isFinite(recovered.state.observation.checkpoint.seen?.[MESSAGE_ID]),
        'Persisted observation checkpoint must record the collected message ID'
      )

      // Keep the inquiry open until a third overlapping poll re-fetches the exact same reply
      // from the DWS CLI, proving deduplication prevents a second delivery to the conversation.
      const deduplicated = await storyUntil(
        async () => ({
          calls: await readCalls(),
          state: readInquiryState(),
          task: (await rpc('runtime.tasks.get', { taskId })).task,
          transcript: await rpc('runtime.tasks.transcript', { taskId, limit: 100 }),
        }),
        value =>
          value.calls.length >= 3 &&
          Date.parse(value.state?.observation?.checkpoint?.after) >=
            Date.parse(value.calls[2].end) &&
          value.task?.status === 'done',
        25_000,
        'Third overlapping poll must complete so duplicate-fetch deduplication is verified'
      )

      const thirdCall = deduplicated.calls[2]
      assert.equal(
        thirdCall.returned,
        '1',
        'Third overlapping poll must re-fetch the same reply from the DWS fixture'
      )
      assert.ok(
        Date.parse(thirdCall.start) <= createMs,
        'Third poll must still overlap the delayed message timestamp'
      )
      assert.equal(
        deduplicated.state.observation.sequence,
        1,
        'Duplicate overlap fetch must not append a second observation event'
      )
      assert.equal(
        deduplicated.state.observation.events.length,
        1,
        'Observation journal must retain exactly one event for the reply'
      )
      assert.equal(
        deduplicated.state.inquiry.seen_feedback?.[MESSAGE_ID],
        'delivered',
        'Inquiry must record the reply as delivered once'
      )
      assert.equal(
        deduplicated.state.inquiry.feedback.length,
        0,
        'No undelivered duplicate feedback may remain queued'
      )
      assert.equal(
        resumeCount,
        1,
        'Original conversation must be resumed strictly once across duplicate overlap fetches'
      )
      const resumedMessages = deduplicated.transcript.messages.filter(
        message => message.role === 'assistant' && message.content?.includes(RESUMED_MARKER)
      )
      assert.equal(
        resumedMessages.length,
        1,
        'Transcript must contain strictly one inquiry resumption reply'
      )
    },

    async cleanup({ control, rpc, taskId }) {
      try {
        if (inquiryId) {
          await sendInConversation(control, `${CLOSE_MARKER}: Close inquiry ${inquiryId}.`)
          await storyUntil(
            async () => ({
              state: readInquiryState(),
              task: (await rpc('runtime.tasks.get', { taskId })).task,
            }),
            value => value.state?.inquiry?.status === 'closed' && value.task?.status === 'done',
            modelResponseTimeoutMs,
            'Delayed-index inquiry must close cleanly after verification'
          )
        }
      } finally {
        active = false
        await rm(join(root, 'delayed-index-spec.txt'), { force: true })
      }
    },

    diagnostics() {
      return { inquiryId, resumeCount }
    },
  }
}
