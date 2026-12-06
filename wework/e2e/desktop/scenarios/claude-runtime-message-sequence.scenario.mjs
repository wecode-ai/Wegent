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
  const remoteFirst = Promise.withResolvers()
  const releaseRemoteFirst = Promise.withResolvers()
  const observed = { LOCAL: [], CLOUD: [] }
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
      observed[location].push(last ? 'LAST' : 'FIRST')
      if (location === 'CLOUD' && !last) {
        remoteFirst.resolve()
        await Promise.race([
          releaseRemoteFirst.promise,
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
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: marker('LOCAL', 'FIRST') })
      await control.command('clickWhenEnabled', pane('composer-message-sequence'))
      await control.command('clickWhenEnabled', '[data-testid="sequence-add"]')
      await control.command('fill', '[data-testid="sequence-content-2"]', {
        value: marker('LOCAL', 'LAST'),
      })
      await control.command('clickWhenEnabled', '[data-testid="sequence-submit"]')
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: marker('LOCAL', 'LAST_DONE'),
        timeoutMs: TIMEOUT_MS,
      })
      const idle = await waitForWorkbenchDebugState(
        control,
        snapshot =>
          snapshot.workbench?.currentRuntimeTask && snapshot.pane?.status?.isBusy === false,
        'The local Claude message group did not settle'
      )
      await waitForValue(
        () =>
          requestExecutor(
            control,
            'runtime.tasks.sequence.get',
            { address: idle.workbench.currentRuntimeTask },
            6_000
          ),
        value => value.steps.length === 0 && value.stopReason === null,
        'The local Claude queue did not commit the last turn',
        6_000
      )
      assert.deepEqual(observed.LOCAL, ['FIRST', 'LAST'])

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
      let controlQueue
      try {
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
        controlQueue = operation => request('sequence', { address, ...operation })
        await withTimeout(remoteFirst.promise, TIMEOUT_MS, 'The cloud Claude turn did not start')
        const pending = await controlQueue({ action: 'get' })
        assert.equal(pending.started, true)
        assert.deepEqual(
          pending.steps.map(step => step.id),
          [first.id, last.id]
        )
        assert.deepEqual(observed.CLOUD, ['FIRST'])
        const change = {
          action: 'edit',
          step: { ...last, content: marker('CLOUD', 'LAST') },
        }
        const edited = await controlQueue({ action: 'change', revision: pending.revision, change })
        assert.equal(edited.accepted, true)
        const stale = await controlQueue({ action: 'change', revision: pending.revision, change })
        assert.equal(stale.code, 'message_sequence_stale')
      } finally {
        releaseRemoteFirst.resolve()
      }
      await waitForValue(
        () => controlQueue({ action: 'get' }),
        value => value.steps.length === 0 && value.stopReason === null,
        'The cloud Claude queue did not advance the edited message',
        TIMEOUT_MS
      )
      assert.deepEqual(observed.CLOUD, ['FIRST', 'LAST'])
    },
  }
}
