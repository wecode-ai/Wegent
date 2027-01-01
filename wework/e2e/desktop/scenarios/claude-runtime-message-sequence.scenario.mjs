import assert from 'node:assert/strict'
import { openMessageSequence } from '../modules/message-sequence.mjs'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { readPersistedRuntimeWorkTask } from '../modules/runtime-task-evidence.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { readRequestBody } from '../modules/response-protocol.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_DEVICE_ID,
  CLOUD_ONLY,
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_PUBLIC_MODEL_OPTIONS,
} from '../modules/shared.mjs'
import { chooseTaskHarness } from '../modules/composer-picker.mjs'
import { mixedRuntimeTasks } from '../modules/mixed-runtime-tasks.mjs'
import { waitForValue, withTimeout } from '../modules/wait.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import { CLAUDE_BINARY, writeText } from './claude-runtime.scenario.mjs'

const TIMEOUT_MS = 25_000
const marker = (location, name) => `WEWORK_CLAUDE_SEQUENCE_${location}_${name}`

export async function createDesktopScenario(context) {
  const { workspacePath, uiTimeoutMs } = context
  const mixed = CLOUD_ONLY ? null : mixedRuntimeTasks(context)
  const claudeBinary = process.env.CLAUDE_BINARY_PATH || CLAUDE_BINARY
  await access(claudeBinary, constants.X_OK)
  const location = CLOUD_ONLY ? 'CLOUD' : 'LOCAL'
  const state = {
    firstStarted: Promise.withResolvers(),
    releaseFirst: Promise.withResolvers(),
    observed: [],
  }
  let cloud
  let responseCount = 0

  return {
    claudeBinary,
    requiresCloudEnvironment: CLOUD_ONLY,
    requiresNativeCloudAuthorization: CLOUD_ONLY,
    appEnvironment: { CLAUDE_BINARY_PATH: claudeBinary, ...mixed?.appEnvironment },

    setCloudEnvironment(value) {
      cloud = value
    },

    async handleHttp(request, response, url) {
      if (await mixed?.handleHttp(request, response, url, writeText)) return true
      if (request.method !== 'POST' || !['/v1/responses', '/responses'].includes(url.pathname)) {
        return false
      }
      const body = await readRequestBody(request)
      const input = JSON.stringify(body.input)
      const responseId = `claude-message-sequence-${++responseCount}`
      if (!input.includes(marker(location, 'FIRST'))) {
        writeText(response, responseId, '')
        return true
      }
      const last = input.includes(marker(location, 'LAST'))
      assert.ok(!input.includes(marker(location, 'ORIGINAL_LAST')), 'The old draft was sent')
      if (last) {
        assert.ok(input.includes(marker(location, 'FIRST_DONE')), 'The next message lost context')
      }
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
      if (CLOUD_ONLY) return verifyCloudQueue()
      await verifyLocalQueue(control)
      await control.command(
        'clickWhenEnabled',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="permission-mode-menu-button"]`
      )
      for (const mode of ['read-only', 'workspace-write']) {
        const option = `[data-testid="permission-mode-${mode}"]`
        await control.command('waitFor', option, { visible: true })
        assert.equal(
          await control.command('getAttribute', option, { value: 'aria-disabled' }),
          'true',
          `The bound Claude composer offered unsupported ${mode} access`
        )
      }
      assert.equal(
        Number(await control.command('getElementCount', '[data-testid="command-approval-ai"]')),
        0,
        'Claude Code cannot provide AI command review'
      )
      await control.command('clickWhenEnabled', '[data-testid="command-approval-manual"]')
      await mixed.verify(control)
    },
  }

  async function verifyLocalQueue(control) {
    await ensureExperimentalFeaturesEnabled(control)
    await control.command('setLocalHarnessExecutablePaths', 'body', {
      value: JSON.stringify({ claude_code: claudeBinary }),
    })
    await control.command('clickWhenEnabled', '[data-testid="new-chat-button"]')
    await chooseTaskHarness(control, ACTIVE_WORKBENCH_SELECTOR, 'claude_code', uiTimeoutMs)
    await control.command(
      'clickDescendantInElementWithText',
      '[data-testid^="workbench-harness-model-option-claude_code-"]',
      { text: 'Desktop E2E DeepSeek Pro Vision Main', target: 'span', timeoutMs: uiTimeoutMs }
    )
    return verifyEditableQueue(location, state, {
      async start() {
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
          value: marker(location, 'FIRST'),
        })
        await openMessageSequence(control)
        await control.command('clickWhenEnabled', '[data-testid="sequence-add"]')
        await control.command('fill', '[data-testid="sequence-content-2"]', {
          value: marker(location, 'ORIGINAL_LAST'),
        })
        await control.command('clickWhenEnabled', '[data-testid="sequence-submit"]')
        const active = await waitForWorkbenchDebugState(
          control,
          snapshot => snapshot.workbench?.currentRuntimeTask && snapshot.pane?.status?.isBusy,
          'The local Claude message group did not expose its active task'
        )
        const address = active.workbench.currentRuntimeTask
        return {
          verifyFirstTurn() {
            const task = readPersistedRuntimeWorkTask(context.executorHome, address.taskId)
            assert.equal(task?.runtime, 'claude_code')
            assert.equal(task.runtime_handle.executionRequest.runtime_command_approval, 'manual')
          },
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
          text: marker(location, 'LAST_DONE'),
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
  }

  function verifyCloudQueue() {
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
    const first = { id: randomUUID(), mode: 'normal', content: marker(location, 'FIRST') }
    const last = { id: randomUUID(), mode: 'normal', content: marker(location, 'ORIGINAL_LAST') }
    const batch = { id: randomUUID(), steps: [first, last] }
    return verifyEditableQueue(location, state, {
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
    queue.verifyFirstTurn?.()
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
