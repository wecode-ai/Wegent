import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  CLOUD_DEVICE_ID,
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_PUBLIC_MODEL_OPTIONS,
  fetchJson,
} from './shared.mjs'
import { createSse, streamingTextEvents } from './response-protocol.mjs'
import { withTimeout } from './wait.mjs'

const ARRANGEMENT = 'WEWORK_E2E_ACCOUNT_OWNED_ARRANGEMENT'

export function createCloudArrangementVerification(options) {
  let observeModel
  let modelCalls = 0
  return {
    respond(body, response) {
      if (!observeModel || !JSON.stringify(body).includes(ARRANGEMENT)) return false
      modelCalls++
      const stream = streamingTextEvents('scheduled-arrangement', 'Done', 'final_answer')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(createSse([...stream.start, ...stream.finish]))
      observeModel()
      return true
    },
    async verify(cloud, control) {
      const endpoint = '/api/v1/wework-automations'
      const api = (path, method = 'GET', body) =>
        fetchJson(`${cloud.backendUrl}${path}`, {
          method,
          ...(body ? { body: JSON.stringify(body) } : {}),
          headers: {
            Authorization: `Bearer ${cloud.authToken}`,
            'Content-Type': 'application/json',
          },
        })
      const { automation } = await api(endpoint, 'POST', {
        name: ARRANGEMENT,
        prompt: ARRANGEMENT,
        schedule: { type: 'interval', value: 1, unit: 'days' },
        timezone: 'Asia/Shanghai',
        enabled: true,
        notificationPolicy: 'never',
        execution: {
          mode: 'independent',
          target: {
            deviceId: CLOUD_DEVICE_ID,
            model: {
              name: CLOUD_PUBLIC_MODEL_NAME,
              modelType: 'public',
              namespace: CLOUD_PUBLIC_MODEL_OPTIONS.weworkCloudModelNamespace,
              resourceUserId: Number(CLOUD_PUBLIC_MODEL_OPTIONS.weworkCloudModelResourceUserId),
            },
          },
        },
      })
      const item = `${endpoint}/${automation.id}`
      const modelStarted = Promise.withResolvers()
      observeModel = modelStarted.resolve
      modelCalls = 0
      try {
        const rows = await cloud.queryDatabase(
          "SELECT id, kind FROM kinds WHERE namespace='wework-arrangements' AND name=%s",
          [automation.id]
        )
        assert.equal(rows.length, 1)
        assert.equal(rows[0].kind, 'Subscription')
        assert.ok(
          Number.isFinite(Date.parse(automation.nextRunAt)),
          'The new interval arrangement must expose its next scheduled time'
        )
        const { automation: stored } = await api(item)
        assert.equal(stored.nextRunAt, automation.nextRunAt)
        const requestId = randomUUID()
        const [first, retry] = await Promise.all([
          api(`${item}/runs`, 'POST', { requestId }),
          api(`${item}/runs`, 'POST', { requestId }),
        ])
        assert.equal(
          retry.run.id,
          first.run.id,
          'The same manual request must reuse its occurrence'
        )
        await control.command('navigate', 'body', { value: '/automations' })
        await control.command('waitFor', `[data-testid="automation-open-${automation.id}"]`, {
          timeoutMs: options.uiTimeoutMs,
        })
        await withTimeout(
          modelStarted.promise,
          options.modelResponseTimeoutMs,
          'The cloud arrangement did not reach the model'
        )
        assert.equal(modelCalls, 1, 'The cloud arrangement must start exactly one model turn')
        const history = await api(`${item}/runs`)
        assert.deepEqual(
          history.items.map(run => run.id),
          [first.run.id]
        )
        const ledger = await cloud.queryDatabase(
          "SELECT id FROM background_executions WHERE subscription_id=%s AND trigger_type='wework'",
          [rows[0].id]
        )
        assert.deepEqual(
          ledger.map(run => String(run.id)),
          [first.run.id]
        )
      } finally {
        observeModel = undefined
        await api(`${item}?version=${automation.version}`, 'DELETE')
      }
    },
  }
}
