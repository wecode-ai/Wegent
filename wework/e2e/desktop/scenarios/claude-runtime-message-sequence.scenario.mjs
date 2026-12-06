import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { readRequestBody } from '../modules/response-protocol.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_DEVICE_ID,
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_PUBLIC_MODEL_OPTIONS,
} from '../modules/shared.mjs'
import { waitForValue, withTimeout } from '../modules/wait.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import { CLAUDE_BINARY, writeText } from './claude-runtime.scenario.mjs'

const TIMEOUT_MS = 25_000
const marker = (location, name) => `WEWORK_CLAUDE_SEQUENCE_${location}_${name}`

export async function createDesktopScenario({ workspacePath }) {
  const claudeBinary = process.env.CLAUDE_BINARY_PATH || CLAUDE_BINARY
  await access(claudeBinary, constants.X_OK)
  const locationState = () => ({
    firstStarted: Promise.withResolvers(),
    releaseFirst: Promise.withResolvers(),
    observed: [],
  })
  const states = { LOCAL: locationState(), CLOUD: locationState() }
  let cloud
  let responseCount = 0

  return {
    claudeBinary,
    requiresCloudEnvironment: true,
    requiresNativeCloudAuthorization: true,
    appEnvironment: { CLAUDE_BINARY_PATH: claudeBinary },

    setCloudEnvironment(value) {
      cloud = value
    },

    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/v1/responses', '/responses'].includes(url.pathname)) {
        return false
      }
      const body = await readRequestBody(request)
      const input = JSON.stringify(body.input)
      const location = ['LOCAL', 'CLOUD'].find(value => input.includes(marker(value, 'FIRST')))
      const responseId = `claude-message-sequence-${++responseCount}`
      if (!location) {
        writeText(response, responseId, '')
        return true
      }
      const last = input.includes(marker(location, 'LAST'))
      assert.ok(!input.includes(marker(location, 'ORIGINAL_LAST')), 'The old draft was sent')
      if (last) {
        assert.ok(input.includes(marker(location, 'FIRST_DONE')), 'The next message lost context')
      }
      const state = states[location]
      state.observed.push(last ? 'LAST' : 'FIRST')
      if (!last) {
        state.firstStarted.resolve()
        await Promise.race([
          state.releaseFirst.promise,
          new Promise(resolve => response.once('close', resolve)),
        ])
        if (response.destroyed) return true
      }
      writeText(response, responseId, marker(location, last ? 'LAST_DONE' : 'FIRST_DONE'))
      return true
    },

    async verify(control) {
      await ensureExperimentalFeaturesEnabled(control)
      await control.command('setLocalHarnessExecutablePaths', 'body', {
        value: JSON.stringify({ claude_code: claudeBinary }),
      })
      await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]')
      const pane = selector => `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="${selector}"]`
      await control.command('clickWhenEnabled', pane('workbench-harness-selector'))
      await control.command(
        'clickWhenEnabled',
        '[data-testid="workbench-harness-option-claude_code"]'
      )
      await control.command('clickWhenEnabled', pane('workbench-harness-model-selector'))
      await control.command(
        'clickDescendantInElementWithText',
        '[data-testid^="workbench-harness-model-option-claude_code-"]',
        { text: 'Desktop E2E DeepSeek Pro Vision Main', target: 'span', timeoutMs: TIMEOUT_MS }
      )
      await verifyEditableQueue('LOCAL', states.LOCAL, {
        async start() {
          await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
            value: marker('LOCAL', 'FIRST'),
          })
          await control.command('clickWhenEnabled', pane('composer-message-sequence'))
          await control.command('clickWhenEnabled', '[data-testid="sequence-add"]')
          await control.command('fill', '[data-testid="sequence-content-2"]', {
            value: marker('LOCAL', 'ORIGINAL_LAST'),
          })
          await control.command('clickWhenEnabled', '[data-testid="sequence-submit"]')
          const active = await waitForWorkbenchDebugState(
            control,
            snapshot => snapshot.workbench?.currentRuntimeTask && snapshot.pane?.status?.isBusy,
            'The local Claude message group did not expose its active task'
          )
          const address = active.workbench.currentRuntimeTask
          return {
            controlQueue: ({ action, ...payload }) =>
              requestExecutor(
                control,
                `runtime.tasks.sequence.${action}`,
                { address, ...payload },
                6_000
              ),
          }
        },
        async verifyRenderedCompletion() {
          await control.command('waitFor', '[data-testid="message-assistant"]', {
            text: marker('LOCAL', 'LAST_DONE'),
            timeoutMs: TIMEOUT_MS,
          })
          await waitForWorkbenchDebugState(
            control,
            snapshot =>
              snapshot.workbench?.currentRuntimeTask && snapshot.pane?.status?.isBusy === false,
            'The local Claude message group did not settle'
          )
        },
        settlementTimeoutMs: 6_000,
      })

      const request = async (path, body) => {
        const response = await fetch(`${cloud.backendUrl}/api/runtime-work/${path}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cloud.authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(12_000),
        })
        const result = await response.json()
        assert.ok(response.ok, `Cloud runtime ${path}: ${JSON.stringify(result)}`)
        return result
      }
      const first = { id: randomUUID(), mode: 'normal', content: marker('CLOUD', 'FIRST') }
      const last = { id: randomUUID(), mode: 'normal', content: marker('CLOUD', 'ORIGINAL_LAST') }
      const batch = { id: randomUUID(), steps: [first, last] }
      await verifyEditableQueue('CLOUD', states.CLOUD, {
        async start() {
          const created = await request('create', {
            schemaVersion: 3,
            deviceId: CLOUD_DEVICE_ID,
            workspacePath,
            runtime: 'claude_code',
            taskId: `claude-sequence-${randomUUID()}`,
            clientUserMessageId: first.id,
            message: first.content,
            modelId: CLOUD_PUBLIC_MODEL_NAME,
            modelType: 'public',
            modelOptions: CLOUD_PUBLIC_MODEL_OPTIONS,
            initialMessageSequence: batch,
          })
          assert.equal(created.accepted, true, created.error)
          const address = {
            deviceId: created.deviceId,
            taskId: created.taskId,
            workspacePath: created.workspacePath,
          }
          assert.equal(address.deviceId, CLOUD_DEVICE_ID)
          return {
            controlQueue: operation => request('sequence', { address, ...operation }),
            expectedIds: [first.id, last.id],
          }
        },
      })
    },
  }
}

async function verifyEditableQueue(
  location,
  state,
  { start, verifyRenderedCompletion, settlementTimeoutMs = TIMEOUT_MS }
) {
  let controlQueue
  try {
    const queue = await start()
    controlQueue = queue.controlQueue
    await withTimeout(
      state.firstStarted.promise,
      TIMEOUT_MS,
      `The ${location} Claude turn did not start`
    )
    const pending = await controlQueue({ action: 'get' })
    assert.equal(pending.started, true)
    assert.deepEqual(
      pending.steps.map(step => step.content),
      [marker(location, 'FIRST'), marker(location, 'ORIGINAL_LAST')]
    )
    const ids = pending.steps.map(step => step.id)
    if (queue.expectedIds) assert.deepEqual(ids, queue.expectedIds)
    assert.equal(new Set(ids).size, 2)
    assert.deepEqual(state.observed, ['FIRST'])
    const change = {
      action: 'edit',
      step: { ...pending.steps[1], content: marker(location, 'LAST') },
    }
    const edited = await controlQueue({ action: 'change', revision: pending.revision, change })
    assert.equal(edited.accepted, true)
    const stale = await controlQueue({ action: 'change', revision: pending.revision, change })
    assert.equal(stale.code, 'message_sequence_stale')
  } finally {
    state.releaseFirst.resolve()
  }
  await verifyRenderedCompletion?.()
  await waitForValue(
    () => controlQueue({ action: 'get' }),
    value => value.steps.length === 0 && value.stopReason === null,
    `The ${location} Claude queue did not advance the edited message`,
    settlementTimeoutMs
  )
  assert.deepEqual(state.observed, ['FIRST', 'LAST'])
}
