import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { timerSubscriptionEvents } from './conversation-event-model.mjs'
import { readConversationEventReceipt } from './conversation-event-receipt.mjs'
import { selectedToolCall } from './model-tool-calls.mjs'
import {
  assistantMessage,
  createSse,
  modelMessageText,
  selectTool,
  streamingTextEvents,
} from './response-protocol.mjs'
import { sendStandInNotificationFollowUp } from './stand-in-flows.mjs'
import { textDeltaEvents } from './streaming-text-fixture.mjs'
import { isCollaborationSubagentRequest } from './subagent-request.mjs'

const ACTIVE = '[data-workspace-tab-content][aria-hidden="false"]'
const PANE = `${ACTIVE} [data-active-workbench-pane="true"]`
const STOP = `${PANE} [data-testid="pause-response-button"]`
const THINKING = `${PANE} [data-testid="thinking-indicator"]`
const ANSWER = `${PANE} [data-testid="message-assistant"]`

// Only the model is scripted. The timer, child and both queue handoffs use the real Executor.
export function createExpiredResumeStory() {
  let run

  function handle(body, headers, response, reply) {
    if (!run) return false
    const { marker, event, successor } = run
    if (isCollaborationSubagentRequest(headers)) {
      if (!JSON.stringify(body.input).includes(marker)) return false
      run.child = response
      run.releaseChild = () => reply(response, [assistantMessage(`${marker} evidence`)])
      return true
    }
    const current = (body.input ?? [])
      .filter(item => item.role === 'user')
      .map(modelMessageText)
      .findLast(text => text.includes(marker))
    if (!current) return false
    assert.ok(
      !current.includes('Native subagent evidence:'),
      'An expired child result started the model'
    )
    if (current.includes('"eventType":"timer.elapsed"')) {
      if (current.includes(successor)) {
        run.next = response
        run.releaseNext = () => reply(response, [assistantMessage(run.result)])
        return true
      }
      assert.ok(current.includes(event))
      if (run.takeover) {
        const events = timerSubscriptionEvents(body, successor, { scoped: true })
        if (events) {
          reply(response, events)
          return true
        }
      }
      run.connection = response
      run.releaseEvent = () => reply(response, [assistantMessage(run.eventReply)])
      return true
    }

    if (!run.spawned) {
      run.spawned = true
      reply(
        response,
        selectedToolCall(
          `${marker}_spawn`,
          selectTool(body, 'spawn_agent', {
            task_name: run.takeover ? 'queued_handoff' : 'queued_check',
            message: `Return ${marker} evidence.`,
            fork_turns: 'none',
          })
        )
      )
      return true
    }
    const events = timerSubscriptionEvents(body, event, { scoped: true })
    if (events) {
      reply(response, events)
      return true
    }
    // A child finishing before final_answer starts is consumed as ordinary native mail.
    const stream = streamingTextEvents(marker, run.parentReply, 'final_answer')
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    response.write(createSse([...stream.start, ...textDeltaEvents(stream.itemId, run.parentReply)]))
    run.parent = response
    run.releaseParent = () => response.end(createSse(stream.finish))
    return true
  }

  async function verify({ control, executorHome, rpc, until, user, binding, threadId, previous }) {
    const taskId = binding.task_id
    const open = () =>
      control.command('openWeworkScheme', 'body', {
        value: `wework://tasks/${encodeURIComponent(binding.device_id)}/${encodeURIComponent(taskId)}`,
      })
    const read = async () => (await rpc('runtime.tasks.get', { taskId })).task
    const command = async commandId => {
      try {
        return await rpc('runtime.tasks.commands.get', { taskId, commandId, userId: user.id })
      } catch (error) {
        if (error.rpcCode !== 'not_found') throw error
        return null
      }
    }
    const queuedEvent = async key => {
      const receipt = await until(
        async () => readConversationEventReceipt(executorHome, taskId, key),
        item => item?.status === 'delivered' && item.operationId,
        `Timer ${key} must reach the occupied Issue conversation`,
        15000
      )
      // A fresh send returns queue position only. The Issue owner command is keyed by
      // the digest of its client message ID, which is the timer operation ID.
      const digest = createHash('sha256').update(receipt.operationId).digest('hex')
      const commandId = receipt.reusedOperationId ?? `stand-in-owner-input:${digest}`
      const queued = await command(commandId)
      assert.ok(queued, `Timer ${key} did not persist command ${commandId} for ${taskId}`)
      assert.equal(queued.commandId, commandId)
      assert.equal(queued.state, 'queued')
      assert.equal(queued.native, null)
    }
    const expectIdle = async (text, turnId) => {
      const task = await until(
        read,
        value =>
          value.status === 'done' &&
          value.running === false &&
          value.executionState?.phase === 'idle',
        'Expired resume must leave the completed task idle',
        10000
      )
      assert.equal(task.threadId, threadId)
      assert.equal(task.threadStatus, 'idle')
      assert.equal(task.executionState.latestTurnId, turnId)
      await control.command('waitFor', ANSWER, { text, visible: true })
      await control.command('waitFor', THINKING, { visible: false })
      await control.command('waitFor', STOP, { visible: false })
    }

    await open()
    await control.command('waitFor', ANSWER, { text: previous, visible: true })
    for (const takeover of [false, true]) {
      const marker = `expired_${process.pid}_${takeover ? 'handoff' : 'idle'}`
      run = {
        marker,
        takeover,
        event: `${marker}_connection`,
        successor: `${marker}_next`,
        parentReply: `${marker} awaiting evidence`,
        eventReply: `${marker} connection handled`,
        result: `${marker} successor completed`,
      }
      try {
        await sendStandInNotificationFollowUp(
          control,
          ACTIVE,
          `${marker} delegate and watch the connection.`
        )
        await until(
          async () => Boolean(run.child && run.parent),
          Boolean,
          'Both parent and child streams must start'
        )
        await control.command('waitFor', ANSWER, { text: run.parentReply, visible: true })
        await queuedEvent(run.event)
        const parent = await read()
        assert.ok(parent.executionState.turnId)
        const childCommand = `stand-in-result:native-subagent:${threadId}:${parent.executionState.turnId}`
        run.releaseChild()
        await until(
          () => command(childCommand),
          item => item?.state === 'queued',
          'The late child must queue behind the connection event',
          10000
        )
        run.releaseParent()
        await until(
          async () => Boolean(run.connection),
          Boolean,
          'Connection event must start first'
        )
        await control.command('waitFor', STOP, { visible: true })
        if (!takeover) await control.command('waitFor', THINKING, { visible: true })
        const eventTurn = (await read()).executionState.turnId
        assert.ok(eventTurn && eventTurn !== parent.executionState.turnId)
        assert.equal((await command(childCommand)).state, 'queued')
        if (takeover) await queuedEvent(run.successor)
        run.releaseEvent()
        const cancelled = await until(
          () => command(childCommand),
          item => item?.state === 'cancelled',
          'The obsolete child continuation must cancel without model dispatch',
          10000
        )
        assert.equal(cancelled.native, null)
        if (takeover) {
          await until(async () => Boolean(run.next), Boolean, 'The queued successor must take over')
          const next = await read()
          assert.equal(next.running, true)
          assert.ok(next.executionState.turnId && next.executionState.turnId !== eventTurn)
          await control.command('waitFor', STOP, { visible: true })
          run.releaseNext()
          await expectIdle(run.result, next.executionState.turnId)
        } else {
          await expectIdle(run.eventReply, eventTurn)
          await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]')
          await control.command('waitFor', ANSWER, { visible: false })
          await open()
          await expectIdle(run.eventReply, eventTurn)
        }
      } finally {
        for (const stream of [run.child, run.parent, run.connection, run.next]) {
          if (stream && !stream.writableEnded) stream.destroy()
        }
        run = undefined
      }
    }
  }

  return { handle, verify }
}
