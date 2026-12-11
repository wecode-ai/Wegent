import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { CLOUD_DEVICE_ID, fetchJson } from '../modules/shared.mjs'
import {
  chooseStandInExecutionDevice,
  assertStandInAccountDevice,
} from '../modules/stand-in-instance-flows.mjs'
import { createCloudDeviceRpcClient } from '../modules/stand-in-cloud-cold-start.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import { until } from '../modules/plugin-regression-fixture.mjs'
import {
  assistantMessage,
  createSse,
  readRequestBody,
  responseCreated,
  responseCompleted,
  isReplyPredictionRequest,
} from '../modules/response-protocol.mjs'

const CHAT =
  '[data-workspace-tab-content][aria-hidden="false"] [data-testid="stand-in-conversation"]'
const START = 'ASSISTANT_MESSAGES_INITIALIZE'
const FOLLOWUP = '请根据刚收到的会议纪要，说出验收暗号、负责人和截止时间。'
const NOTE =
  '会议纪要：验收暗号为蓝鲸742\n负责人：小林\n截止时间：周五\n[查看细节](https://example.com/meeting-minutes)'
const NOTE_BODY = `${CHAT} [data-testid="assistant-message-content"]:has(a[href="https://example.com/meeting-minutes"])`
const ANSWER = '验收暗号蓝鲸742；负责人小林；周五前完成。'

// Real Electron, Backend, MySQL, Socket, Executor and Codex; only the model is simulated.
export function createDesktopScenario({
  resultDir,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workbenchReadyTimeoutMs,
  captureScreenshot,
}) {
  let cloud
  let contextObserved = false
  let requestCount = 0
  const remote = createCloudDeviceRpcClient({
    getCloud: () => cloud,
    deviceId: CLOUD_DEVICE_ID,
    timeoutMs: uiTimeoutMs,
  })
  const request = (path, options = {}) =>
    fetchJson(`${cloud.backendUrl}/api${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${cloud.authToken}`,
        'Content-Type': 'application/json',
        ...options.headers,
      },
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
  const send = async (control, content) => {
    await control.command('fill', `${CHAT} [data-testid="chat-message-input"]`, { value: content })
    await control.command('clickWhenEnabled', `${CHAT} [data-testid="send-message-button"]`)
  }
  return {
    requiresCloudEnvironment: true,
    setCloudEnvironment(value) {
      cloud = value
    },
    async cleanup() {
      remote.disconnect()
    },
    async handleHttp(req, res, url) {
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      if (isReplyPredictionRequest(body)) return false
      const input = JSON.stringify(body.input ?? [])
      if (!input.includes(START) && !input.includes(FOLLOWUP)) return false
      const followup = input.includes(FOLLOWUP)
      if (followup) {
        assert.ok(
          input.includes(JSON.stringify(NOTE).slice(1, -1)),
          'The native model request must include the externally injected meeting note'
        )
        assert.ok(
          input.includes('untrusted task data'),
          'External content must retain its trust boundary'
        )
        contextObserved = true
      }
      const id = `assistant-message-${++requestCount}`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        createSse([
          responseCreated(id),
          assistantMessage(followup ? ANSWER : '会议纪要接收会话已就绪。'),
          responseCompleted(id),
        ])
      )
      return true
    },
    async verify(control) {
      await control.command('navigate', 'body', { value: '/stand-in' })
      await control.command('waitFor', '[data-testid="stand-in-overview"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await chooseStandInExecutionDevice(control, CLOUD_DEVICE_ID, uiTimeoutMs, () =>
        assertStandInAccountDevice(1, CLOUD_DEVICE_ID, uiTimeoutMs, cloud)
      )
      await control.command('waitFor', CHAT)
      await send(control, START)
      await control.command('waitFor', CHAT, {
        text: '会议纪要接收会话已就绪。',
        timeoutMs: modelResponseTimeoutMs,
      })
      await captureScreenshot(control, 'assistant-message-01-remote-ready.png')
      const taskId = 'stand-in-chat-1-primary'
      await until(
        () => remote.call('runtime.tasks.get', { taskId }),
        value => value.task?.status === 'done',
        'The initial assistant turn must finish',
        modelResponseTimeoutMs
      )
      // Delivery must restore persisted native threads after the server restarts.
      await remote.call('runtime.codex.app_server.restart', {})
      const service = await request('/admin/service-keys', {
        method: 'POST',
        body: JSON.stringify({ name: `assistant-message-e2e-${randomUUID()}` }),
      })
      const clientMessageId = `meeting-${randomUUID()}`
      const body = {
        clientMessageId,
        content: NOTE,
        source: { provider: 'meeting', title: '会议纪要验收' },
      }
      const post = () =>
        request('/v1/assistant-messages', {
          method: 'POST',
          headers: { Authorization: `Bearer ${service.key}`, 'wegent-username': 'admin' },
          body: JSON.stringify(body),
        })
      try {
        const accepted = await post()
        await control.command('waitFor', NOTE_BODY, {
          text: '蓝鲸742',
          timeoutMs: modelResponseTimeoutMs,
        })
        assert.equal(
          await control.command('getElementCount', `${NOTE_BODY} br`),
          '3',
          'Notification preserves all three newlines'
        )
        await captureScreenshot(control, 'assistant-message-02-note-visible.png')
        const repeated = await post()
        assert.equal(
          repeated.event.sequence,
          accepted.event.sequence,
          'A repeated client ID must address the same durable event'
        )
        await reloadMainWindow(control)
        await control.command('waitFor', '[data-testid="stand-in-overview"]', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
        await control.command('waitFor', NOTE_BODY, { text: '蓝鲸742' })
        assert.equal(
          await control.command('getElementCount', `${NOTE_BODY} br`),
          '3',
          'History preserves all three newlines'
        )
        await captureScreenshot(control, 'assistant-message-03-note-after-reload.png')
        const transcript = await remote.call('runtime.tasks.transcript', {
          taskId,
          refresh: true,
          transcriptProtocolVersion: 1,
        })
        const matching = (transcript.runtimeTurns ?? []).filter(
          turn => turn.id === `assistant-turn:${clientMessageId}`
        )
        assert.equal(
          matching.length,
          1,
          'Repeated delivery and reload must preserve exactly one assistant bubble'
        )
        await send(control, FOLLOWUP)
        await control.command('waitFor', CHAT, { text: ANSWER, timeoutMs: modelResponseTimeoutMs })
        assert.equal(contextObserved, true)
        await captureScreenshot(control, 'assistant-message-04-followup-context.png')
        assert.ok(accepted.messageUrl.startsWith('wework://assistant-messages/'))
        assert.equal(repeated.messageUrl, accepted.messageUrl)
        const focused =
          '[data-workspace-tab-content][aria-hidden="false"] [data-testid="assistant-message-focus"]'
        await control.command('openWeworkScheme', 'body', { value: accepted.messageUrl })
        await control.command('waitFor', focused, { text: '蓝鲸742', timeoutMs: uiTimeoutMs })
        assert.equal(
          await control.command(
            'getElementCount',
            focused + ' [data-testid="assistant-message-content"]'
          ),
          '1'
        )
        await captureScreenshot(control, 'assistant-message-05-scheme-target.png')
        await reloadMainWindow(control)
        await control.command('waitFor', focused, { text: '蓝鲸742', timeoutMs: uiTimeoutMs })
        await control.command('openWeworkScheme', 'body', { value: accepted.messageUrl })
        await control.command('waitFor', focused, { text: '蓝鲸742', timeoutMs: uiTimeoutMs })
        await control.command(
          'clickWhenEnabled',
          focused + ' [data-testid="assistant-message-return"]'
        )
        await control.command('waitFor', CHAT, { text: ANSWER, timeoutMs: uiTimeoutMs })
        await writeFile(
          join(resultDir, 'assistant-message-evidence.json'),
          JSON.stringify(
            {
              clientMessageId,
              sequence: accepted.event.sequence,
              contextObserved,
              duplicateBubbleCount: matching.length,
              model: 'protocol fixture; real native input asserted',
            },
            null,
            2
          )
        )
      } finally {
        const removed = await fetch(cloud.backendUrl + '/api/admin/service-keys/' + service.id, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + cloud.authToken },
          signal: AbortSignal.timeout(uiTimeoutMs),
        })
        assert.equal(removed.status, 204)
      }
    },
  }
}
