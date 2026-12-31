import { configureAssistantModel } from '../modules/stand-in-profile-navigation.mjs'
import { standInRoleFixture } from '../modules/stand-in-role-fixture.mjs'
import assert from 'node:assert/strict'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { waitForBoardValue } from '../modules/collaboration-board-flows.mjs'
import { openStoryPrimary, STORY_CHAT as CHAT } from '../modules/stand-in-source-story-evidence.mjs'
import {
  assistantMessage,
  createSse,
  isReplyPredictionRequest,
  readRequestBody,
  responseCompleted,
  responseCreated,
  telemetryEvents,
} from '../modules/response-protocol.mjs'

const USER = 9001
const OFFLINE_USER = 9101
const MARKER = 'STAND_IN_TELEMETRY_PRIVATE_INPUT'
const COMPLETE = 'STAND_IN_TELEMETRY_COMPLETE'

export function createDesktopScenario({ uiTimeoutMs, modelResponseTimeoutMs }) {
  return {
    async handleHttp(req, response, url) {
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      if (isReplyPredictionRequest(body) || !JSON.stringify(body.input).includes(MARKER))
        return false
      const id = `stand-in-telemetry-${Date.now()}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(
        createSse([responseCreated(id), assistantMessage(COMPLETE), responseCompleted(id)])
      )
      return true
    },
    async verify(control) {
      const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
      await ensureExperimentalFeaturesEnabled(control)
      const catalog = await rpc('runtime.runner.catalog', {})
      const model = catalog.models.find(model => model.runtime === 'codex' && model.is_default)
      assert.ok(model, 'The real Executor must expose the seeded Codex model')
      const originalBackend = await rpc('executor.backend.status', {})
      assert.equal(originalBackend.configured, true)
      try {
        // The unobserved local profile executes with its Backend genuinely disconnected.
        const disconnected = JSON.parse(
          await control.command('disconnectLocalExecutorCloud', 'body')
        )
        assert.deepEqual(disconnected, { configured: false, connected: false })
        await rpc('runtime.stand_in.telemetry.configure', { userId: OFFLINE_USER, enabled: true })
        const offline = await rpc('runtime.stand_in.personal.get', { userId: OFFLINE_USER })
        offline.roles = [{ ...standInRoleFixture(offline.executionDeviceId), prompt: MARKER }]
        await rpc('runtime.stand_in.personal.save', { userId: OFFLINE_USER, settings: offline })
        await rpc('runtime.stand_in.conversation', {
          userId: OFFLINE_USER,
          message: MARKER,
          options: {
            modelId: model.local_model_id,
            modelType: 'runtime',
            modelOptions: { codexProviderId: model.provider },
          },
        })
        await waitForBoardValue(
          async () => {
            const { items } = await rpc('runtime.stand_in.telemetry.list', {
              userId: OFFLINE_USER,
            })
            return items.some(item => item.name === 'stand_in_execution_completed')
          },
          true,
          'Executor must persist the unobserved conversation completion',
          modelResponseTimeoutMs
        )
        const before = await rpc('runtime.stand_in.telemetry.list', { userId: OFFLINE_USER })
        for (const name of [
          'stand_in_configuration_succeeded',
          'stand_in_conversation_succeeded',
          'stand_in_execution_started',
          'stand_in_execution_completed',
        ]) {
          assert.equal(before.items.filter(item => item.name === name).length, 1, name)
        }
        assert.equal(
          before.items.find(item => item.name === 'stand_in_execution_completed').properties.result,
          'success'
        )
        assert.ok(!JSON.stringify(before).includes(MARKER))
        const readyCountBeforeReload = control.readyCount
        await control.command('reloadMainWindow', 'body')
        await control.awaitReadyAfter(readyCountBeforeReload)
        await control.command('waitFor', '[data-testid="workspace-tab-select-fixed-board"]')
        assert.deepEqual(
          await rpc('runtime.stand_in.telemetry.list', { userId: OFFLINE_USER }),
          before
        )
        const ids = before.items.map(item => item.id)
        await rpc('runtime.stand_in.telemetry.ack', { userId: OFFLINE_USER, ids })
        await rpc('runtime.stand_in.telemetry.ack', { userId: OFFLINE_USER, ids })
        assert.deepEqual(
          (await rpc('runtime.stand_in.telemetry.list', { userId: OFFLINE_USER })).items,
          []
        )
        await rpc('runtime.stand_in.telemetry.configure', { userId: OFFLINE_USER, enabled: false })
        console.log(
          '[stand-in-telemetry] Background execution, reload persistence and ACK verified'
        )
      } finally {
        const restored = JSON.parse(await control.command('reconnectLocalExecutorCloud', 'body'))
        assert.equal(restored.configured, originalBackend.configured)
        const backend = await rpc('executor.backend.status', {})
        assert.equal(backend.configured, originalBackend.configured)
        assert.equal(backend.backend_url, originalBackend.backend_url)
        assert.equal(backend.socket_url, originalBackend.socket_url)
        if (originalBackend.connected) {
          await waitForBoardValue(
            async () => (await rpc('executor.backend.status', {})).connected,
            true,
            'The previously online Executor cloud connection must be restored',
            uiTimeoutMs
          )
        }
      }

      // Standalone checkpoints decline initial consent; opt in through the real preference.
      const toggle = '[data-testid="general-telemetry-toggle"]'
      await control.command('waitFor', '[data-testid="settings-button"]', {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', '[data-testid="settings-button"]')
      await control.command('click', '[data-testid="settings-menu-button"]')
      await control.command('waitFor', toggle)
      assert.equal(
        await control.command('getAttribute', toggle, { value: 'aria-checked' }),
        'false'
      )
      await control.command('click', toggle)
      await waitForBoardValue(
        () => control.command('getAttribute', toggle, { value: 'aria-checked' }),
        'true',
        'Telemetry consent must be persisted before public delivery',
        uiTimeoutMs
      )
      await control.command('click', '[data-testid="settings-back-button"]')
      await rpc('runtime.stand_in.telemetry.configure', { userId: USER, enabled: true })
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
      await openStoryPrimary(control)
      await control.awaitTelemetryEvent('stand_in_opened')
      await configureAssistantModel(control, {
        chat: CHAT,
        key: [model.runtime, model.provider, model.model_id],
        timeoutMs: uiTimeoutMs,
      })
      await control.command('fill', `${CHAT} [data-testid="chat-message-input"]`, { value: MARKER })
      await control.command('waitFor', `${CHAT} [data-testid="send-message-button"]:enabled`)
      await control.command('press', `${CHAT} [data-testid="chat-message-input"]`, {
        key: 'Enter',
      })
      await control.command('waitFor', CHAT, { text: COMPLETE })
      for (const name of [
        'stand_in_conversation_succeeded',
        'stand_in_message_received',
        'stand_in_message_sent',
        'stand_in_execution_started',
        'stand_in_execution_completed',
      ]) {
        await control.awaitTelemetryEvent(name)
      }
      const events = control.telemetryRequests
        .flatMap(request => telemetryEvents(request.payload))
        .filter(event => event.event.startsWith('stand_in_'))
      for (const direction of ['received', 'sent']) {
        const messages = events.filter(event => event.event === `stand_in_message_${direction}`)
        assert.equal(messages.length, 1, direction)
        assert.equal(messages[0].properties.channel, 'conversation')
        assert.ok(messages[0].uuid)
        assert.ok(Number.isFinite(Date.parse(messages[0].timestamp)))
      }
      const started = events.find(event => event.event === 'stand_in_execution_started')
      assert.match(started.properties.assistant_key, /^[0-9a-f]{64}$/)
      const completed = events.filter(event => event.event === 'stand_in_execution_completed')
      assert.equal(completed.length, 1)
      assert.equal(completed[0].properties.result, 'success')
      assert.ok(completed[0].properties.duration_ms >= 0)
      assert.ok(completed[0].uuid)
      assert.ok(!JSON.stringify(events).includes(MARKER))
      for (const event of events) {
        for (const key of [
          'userId',
          'deviceId',
          'taskId',
          'standInId',
          'prompt',
          'message',
          'path',
        ]) {
          assert.ok(!Object.hasOwn(event.properties, key), `Unexpected private property: ${key}`)
        }
      }
      console.log('[stand-in-telemetry] Public delivery, completion count and privacy verified')
    },
  }
}
