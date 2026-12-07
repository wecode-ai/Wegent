import {
  OVERLOAD_FIRST_RETRY_DELAY_MS,
  assertOverloadRetryTiming,
} from '../modules/overload-retry-timing.mjs'
import assert from 'node:assert/strict'
import { fetchLocalRuntime } from '../modules/runtime-request.mjs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDesktopScenario as createOverloadRecovery } from './model-overload-recovery.scenario.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import { createGoalAdmissionRecovery } from '../modules/goal-admission-recovery.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'

const GOAL = 'WEWORK_OVERLOADED_GOAL'
const RECOVERED = 'WEWORK_OVERLOADED_GOAL_RECOVERED'

async function readGoalPauseFailure(control, action, address) {
  const options = { timeoutMs: 2_000 }
  const read = (command, selector) =>
    control
      .command(command, selector, options)
      .then(JSON.parse)
      .catch(() => null)
  const [debug, pane, surface] = await Promise.all([
    read('getWorkbenchDebugSnapshot', 'body'),
    read('snapshot', ACTIVE_WORKBENCH_SELECTOR),
    read('snapshot', 'body'),
  ])
  const goalControls = snapshot =>
    snapshot?.testIds?.filter(id =>
      ['goal-status-bar', 'pause-goal-button', 'resume-goal-button'].includes(id)
    ) ?? null
  const lifecycle = debug?.workbench?.activeLifecycle
  const execution = lifecycle?.execution ?? debug?.pane?.status?.taskExecution
  return {
    action,
    activeTaskMatches: debug
      ? debug.workbench?.currentRuntimeTask?.taskId === address.taskId
      : null,
    goalStatus: debug?.pane?.goal?.status ?? null,
    lifecycleGoalStatus: lifecycle?.goalStatus ?? null,
    executionStatus:
      typeof execution === 'string' ? execution : (execution?.status ?? execution?.phase ?? null),
    busy: debug?.pane?.status?.isBusy ?? null,
    paneControls: goalControls(pane),
    surfaceControls: goalControls(surface),
  }
}

export function createDesktopScenario(options) {
  const existing = createOverloadRecovery(options)
  const admission = createGoalAdmissionRecovery(options)
  let active = false
  let requests = 0
  let releaseRecovered
  let releaseContinuation
  let recoveredHeld
  let continuationHeld
  let goalPauseFailure
  const reset = () => {
    requests = 0
    recoveredHeld = new Promise(resolve => {
      releaseRecovered = resolve
    })
    continuationHeld = new Promise(resolve => {
      releaseContinuation = resolve
    })
  }
  const scenario = {
    ...existing,
    get goalOverloadActive() {
      return active
    },
    async prepareRemoteEnvironment({ appEnvironment }) {
      const codex = { CODEX_BINARY_PATH: appEnvironment.CODEX_BIN }
      await existing.prepareApp({ appEnvironment: codex })
      appEnvironment.CODEX_BINARY_PATH = codex.CODEX_BINARY_PATH
      appEnvironment.CODEX_BIN = codex.CODEX_BIN
    },
    async handleHttp(request, response, url) {
      if (admission.active) return admission.handleHttp(request, response, url)
      if (!active) return existing.handleHttp(request, response, url)
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      assert.ok(JSON.stringify(body).includes(GOAL), 'Recovery lost the Goal objective')
      const current = ++requests
      assert.ok(current <= 3, 'Goal recovery started a duplicate turn')
      const id = `goal-overload-${Date.now()}`
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(createSse([responseCreated(id)]))
      if (current === 1) {
        response.end(
          createSse([
            {
              type: 'response.failed',
              response: {
                id,
                status: 'failed',
                error: {
                  code: 'server_is_overloaded',
                  message: 'Selected model is at capacity. Please try a different model.',
                },
              },
            },
          ])
        )
        return true
      }
      await Promise.race([
        current === 2 ? recoveredHeld : continuationHeld,
        new Promise(resolve => response.once('close', resolve)),
      ])
      if (!response.destroyed)
        response.end(createSse([assistantMessage(RECOVERED), responseCompleted(id)]))
      return true
    },
    async verify(control) {
      await existing.verify(control)
      const origin = await control.command('getLocationOrigin', 'body')
      const rpc = async (method, params) => {
        const response = await fetchLocalRuntime(control, `${origin}/wework/executor/v1/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: `goal-overload-${method}`, method, params }),
          timeoutMs: options.uiTimeoutMs,
        })
        const payload = await response.json()
        assert.equal(response.ok, true)
        assert.equal(payload.ok, true, payload.error?.message)
        return payload.result
      }
      await scenario.verifyGoalOverload(control, {
        request: rpc,
        async prepareConversation(action) {
          await control.command('click', '[data-testid="new-chat-button"]')
          const workspace = join(options.workspacePath, `goal-overload-${action}`)
          await mkdir(workspace, { recursive: true })
          await createSingleRootLocalProject(control, workspace, `goal-overload-${action}`)
          await selectE2EModel(control, undefined, 'GPT-5.6 Luna', ACTIVE_WORKBENCH_SELECTOR)
        },
      })
      await admission.verify(control)
      await writeFile(
        join(options.resultDir, 'core-goal-admission-recovery.json'),
        JSON.stringify(admission.diagnostics(), null, 2)
      )
    },
    async verifyGoalOverload(
      control,
      { request, prepareConversation, executorLogPath, verifyTaskOwner }
    ) {
      active = true
      const rpc = async (method, params) => {
        const result = await request(method, params)
        assert.equal(result.accepted, true, result.error)
        return result
      }
      let address
      try {
        for (const action of ['continue', 'resume', 'paused', 'clear']) {
          const continuing = action === 'continue' || action === 'resume'
          reset()
          await prepareConversation(action)
          await control.command(
            'setExpanded',
            `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="add-context-button"]`,
            { value: 'true', visible: true, timeoutMs: options.uiTimeoutMs }
          )
          await control.command(
            'clickWhenEnabled',
            '[data-testid="add-context-menu"] [data-testid="set-goal-button"]',
            { visible: true, timeoutMs: options.uiTimeoutMs }
          )
          await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: `${GOAL}_${action}` })
          // Hold the real failed frame until both UI and RPC observe the stopped Goal.
          // Neither the baseline read nor a user mutation may race native recovery.
          await existing.overloadTerminalGate.arm()
          await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
          await waitForValue(
            () => requests,
            count => count > 0,
            `The overloaded Goal did not reach its first model request for ${action}`,
            options.modelResponseTimeoutMs
          )
          await existing.overloadTerminalGate.wait()
          const stopped = await waitForWorkbenchDebugState(
            control,
            snapshot =>
              snapshot.pane?.goal?.status === 'blocked' &&
              snapshot.pane.goal.threadId !== 'pending' &&
              snapshot.workbench?.activeLifecycle?.goalStatus === 'blocked',
            'The overloaded turn did not stop its Goal'
          )
          address = stopped.workbench.currentRuntimeTask
          await verifyTaskOwner?.(address)
          const before = (await rpc('runtime.tasks.goal.get', { address })).goal
          assert.equal(before.status, 'blocked')
          assert.equal(before.threadId, stopped.pane.goal.threadId)
          if (continuing) {
            await existing.overloadTerminalGate.release()
            if (action === 'resume') {
              const resumed = await rpc('runtime.tasks.goal.set', { address, status: 'active' })
              assert.equal(resumed.goal.status, 'active', 'Explicit Goal resume did not activate')
            }
            await waitForWorkbenchDebugState(
              control,
              snapshot =>
                requests === 2 &&
                snapshot.pane?.goal?.status === 'active' &&
                snapshot.workbench?.activeLifecycle?.goalStatus === 'active' &&
                snapshot.pane?.status?.isBusy,
              'Overload recovery did not restore the Goal lifecycle',
              options.modelResponseTimeoutMs
            )
            const after = (await rpc('runtime.tasks.goal.get', { address })).goal
            assert.equal(after.objective, before.objective)
            assert.equal(after.createdAt, before.createdAt)
            assert.equal(after.tokenBudget, before.tokenBudget)
            assert.ok(after.tokensUsed >= before.tokensUsed)
            assert.ok(after.timeUsedSeconds >= before.timeUsedSeconds)
            try {
              await control.command(
                'waitFor',
                `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="pause-goal-button"]`
              )
            } catch (error) {
              // Capture Goal state before cleanup clears it and releases the model stream.
              goalPauseFailure = await readGoalPauseFailure(control, action, address).catch(
                () => null
              )
              // The cloud checkpoint invokes this scenario as a nested helper.
              console.error('[desktop-e2e] Goal Pause state:', JSON.stringify(goalPauseFailure))
              throw error
            }
            releaseRecovered()
            await waitForWorkbenchDebugState(
              control,
              snapshot =>
                requests === 3 &&
                snapshot.pane?.goal?.status === 'active' &&
                snapshot.pane?.status?.isBusy,
              'The restored Goal stopped after one ordinary turn instead of continuing'
            )
            await rpc('runtime.tasks.goal.set', { address, status: 'complete' })
            releaseContinuation()
          } else {
            if (action === 'clear') await rpc('runtime.tasks.goal.clear', { address })
            else await rpc('runtime.tasks.goal.set', { address, status: action })
            await existing.overloadTerminalGate.release()
          }
          await waitForWorkbenchDebugState(
            control,
            snapshot => snapshot.pane?.status?.isBusy === false,
            'The recovered or stopped Goal did not settle'
          )
          if (!continuing) {
            // Observe beyond the native first retry delay in turn_recovery.rs to
            // prove a user mutation cannot be undone by the pending recovery.
            await new Promise(resolve => setTimeout(resolve, OVERLOAD_FIRST_RETRY_DELAY_MS + 500))
            assert.equal(requests, 1, 'Recovery continued a Goal changed by the user')
            const goal = (await rpc('runtime.tasks.goal.get', { address })).goal
            assert.equal(goal?.status ?? null, action === 'clear' ? null : action)
          }
          if (continuing) {
            const readyCount = control.readyCount
            await control.command('reloadMainWindow', 'body')
            await control.awaitReadyAfter(readyCount)
            await control.command('waitFor', ACTIVE_WORKBENCH_SELECTOR, { text: RECOVERED })
            const log = await readFile(
              executorLogPath ?? join(options.resultDir, 'executor.log'),
              'utf8'
            )
            const threadLog = log
              .split('\n')
              .filter(line => line.includes(` thread_id=${before.threadId} `))
              .join('\n')
            // Explicit activation can win admission before the failed turn
            // schedules its native retry. Only unattended continuation must
            // prove the automatic backoff was used.
            if (action === 'continue' || threadLog.includes('codex overloaded turn recovery')) {
              assertOverloadRetryTiming(threadLog)
            }
            assert.equal((await rpc('runtime.tasks.goal.get', { address })).goal.status, 'complete')
          }
          await rpc('runtime.tasks.goal.clear', { address })
          address = null
        }
      } finally {
        await existing.overloadTerminalGate.release()
        try {
          if (address) await rpc('runtime.tasks.goal.clear', { address })
        } finally {
          releaseRecovered?.()
          releaseContinuation?.()
          active = false
        }
      }
    },
    diagnostics() {
      return {
        ...existing.diagnostics(),
        goalRequests: requests,
        goalActive: active,
        ...(goalPauseFailure && { goalPauseFailure }),
      }
    },
  }
  return scenario
}
