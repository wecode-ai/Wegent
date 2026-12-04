import assert from 'node:assert/strict'
import { createCloudProjectFixture } from '../modules/cloud-checkpoint-flows.mjs'
import { withCloudRuntimeRequest } from '../modules/cloud-runtime-request.mjs'
import { currentExecutorPid } from '../modules/executor-restart-readiness.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  handleModelMaintenanceRequest,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectedToolCall,
  selectTool,
} from '../modules/response-protocol.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_DEVICE_ID,
  SELECTED_DESKTOP_SEGMENT,
  createSingleRootLocalProject,
  processIsAlive,
  selectE2EModel,
} from '../modules/shared.mjs'
import { waitForValue } from '../modules/wait.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'

const objective = 'Verify that the active Goal survives desktop restart'
const initialText = 'Active Goal work started'
const completionText = 'The restarted desktop rejoined the completed Goal'
const completeCall = 'goal-active-restart-complete'

function activeGoalPane(snapshot, completion = false) {
  if (completion) {
    return (
      snapshot.workbench?.activeLifecycle?.task?.goalStatus === 'complete' &&
      snapshot.pane?.goal === null
    )
  }
  return (
    snapshot.workbench?.lifecycleCurrentTaskRunning === true &&
    snapshot.workbench?.activeLifecycle?.goalStatus === 'active' &&
    snapshot.pane?.goal?.status === 'active'
  )
}

export function createDesktopScenario({ workspacePath, uiTimeoutMs, modelResponseTimeoutMs }) {
  let cloudEnvironment
  let restartDesktop
  let requests = 0
  let originalExecutorPid
  let originalContinuationClosed = false
  let started = false
  let observed
  let release
  const completionGate = new Promise(resolve => {
    release = resolve
  })
  const strategies = {
    'goal-active-restart-local': {
      completionRequest: 4,
      async openProject(control) {
        await createSingleRootLocalProject(control, workspacePath, 'active-goal-restart')
        await selectE2EModel(control)
      },
      readGoal: (control, address) =>
        requestExecutor(control, 'runtime.tasks.goal.get', { address }, uiTimeoutMs),
      async restart(control) {
        const before = await waitForValue(
          () => currentExecutorPid(control),
          pid => pid !== null,
          'The original local Executor PID was unavailable',
          modelResponseTimeoutMs
        )
        originalExecutorPid = before
        await restartDesktop()
        const after = await waitForValue(
          () => currentExecutorPid(control),
          pid => pid !== null && pid !== before,
          'The local Executor did not return with a new PID',
          modelResponseTimeoutMs
        )
        assert.equal(processIsAlive(before), false, 'The previous local Executor survived shutdown')
        await waitForValue(
          async () => requests,
          count => count === 3,
          'The new local Executor did not resume the original automatic Goal',
          modelResponseTimeoutMs
        )
        return { before, after, originalContinuationClosed }
      },
      verifyResumedRequest() {
        assert.equal(originalContinuationClosed, true, 'The original Goal stream is still open')
        assert.ok(originalExecutorPid, 'Goal work was submitted before the Executor restart')
        assert.equal(
          processIsAlive(originalExecutorPid),
          false,
          'The previous Executor submitted another Goal request before exiting'
        )
      },
    },
    'goal-active-restart-cloud': {
      completionRequest: 3,
      requiresCloudEnvironment: true,
      openProject: control => createCloudProjectFixture(control, workspacePath),
      readGoal: (_control, address) =>
        withCloudRuntimeRequest(cloudEnvironment, rpc =>
          rpc('runtime.tasks.goal.get', { address }, CLOUD_DEVICE_ID)
        ),
      async restart() {
        const before = cloudEnvironment.remoteExecutor.pid
        assert.equal(processIsAlive(before), true, 'The remote Executor must be running')
        await restartDesktop({ forceStop: true })
        const after = cloudEnvironment.remoteExecutor.pid
        assert.equal(after, before, 'The independent cloud Executor changed during desktop restart')
        assert.equal(processIsAlive(after), true, 'The cloud Executor stopped with the desktop')
        assert.equal(requests, 2, 'Reconnecting must not submit duplicate Goal work')
        return { before, after }
      },
    },
  }
  const strategy = strategies[SELECTED_DESKTOP_SEGMENT]
  assert.ok(strategy, 'The Goal restart checkpoint requires an Executor strategy')

  return {
    requiresCloudEnvironment: strategy.requiresCloudEnvironment === true,
    setCloudEnvironment(environment) {
      cloudEnvironment = environment
    },
    setRestartDesktopApp(restart) {
      restartDesktop = restart
    },
    async handleHttp(request, response, url) {
      if (
        !started ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      ) {
        return false
      }
      const body = await readRequestBody(request)
      if (
        handleEmptyReplyPrediction(body, response) ||
        handleModelMaintenanceRequest(body, response)
      )
        return true
      const count = ++requests
      const responseId = `goal-active-restart-${count}`
      if (count === 1) {
        assert.ok(JSON.stringify(body.input).includes(objective), 'The initial turn lost the Goal')
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            responseCreated(responseId),
            assistantMessage(initialText),
            responseCompleted(responseId),
          ])
        )
        return true
      }
      if (count === strategy.completionRequest) {
        assert.ok(
          requestContainsToolOutput(body, completeCall),
          'The Goal did not return its completion output'
        )
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            responseCreated(responseId),
            assistantMessage(completionText),
            responseCompleted(responseId),
          ])
        )
        return true
      }
      assert.ok(count < strategy.completionRequest, 'Goal recovery submitted extra model work')
      if (count === 3) strategy.verifyResumedRequest()
      const completion = selectTool(body, 'update_goal', { status: 'complete' })
      if (count === 2) {
        response.once('close', () => {
          originalContinuationClosed = true
        })
      }
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.write(createSse([responseCreated(responseId)]))
      await completionGate
      if (response.destroyed || response.closed) return true
      response.end(
        createSse([...selectedToolCall(completeCall, completion), responseCompleted(responseId)])
      )
      return true
    },
    async verify(control) {
      try {
        await strategy.openProject(control)
        started = true
        await control.command(
          'click',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="add-context-button"]`
        )
        await control.command('click', '[data-testid="set-goal-button"]')
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="goal-draft-pill"]`,
          {
            timeoutMs: uiTimeoutMs,
          }
        )
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: objective })
        await control.command(
          'clickWhenEnabled',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
        )
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: initialText,
          timeoutMs: modelResponseTimeoutMs,
        })
        const running = await waitForWorkbenchDebugState(
          control,
          snapshot => requests === 2 && activeGoalPane(snapshot),
          'The owning Executor did not start automatic Goal continuation',
          modelResponseTimeoutMs
        )
        const address = running.workbench.currentRuntimeTask
        assert.ok(address?.taskId)
        const { goal: before } = await strategy.readGoal(control, address)
        assert.equal(before.status, 'active')
        assert.equal(before.objective, objective)
        assert.ok(before.threadId)
        assert.ok(Number.isFinite(before.createdAt))
        const executor = await strategy.restart(control)
        await control.command(
          'clickWhenEnabled',
          `[data-testid="runtime-local-task-row-${address.taskId}"]`,
          {
            timeoutMs: modelResponseTimeoutMs,
          }
        )
        await waitForWorkbenchDebugState(
          control,
          snapshot =>
            snapshot.workbench?.currentRuntimeTask?.taskId === address.taskId &&
            snapshot.workbench?.currentRuntimeTask?.deviceId === address.deviceId &&
            activeGoalPane(snapshot),
          'The desktop did not reopen the active Goal on its owning Executor',
          modelResponseTimeoutMs
        )
        release()
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: completionText,
          timeoutMs: modelResponseTimeoutMs,
        })
        await waitForWorkbenchDebugState(
          control,
          snapshot => activeGoalPane(snapshot, true),
          'The restarted Goal did not complete',
          modelResponseTimeoutMs
        )
        const { goal: after } = await strategy.readGoal(control, address)
        assert.equal(after.status, 'complete')
        for (const key of ['threadId', 'objective', 'createdAt']) {
          assert.equal(after[key], before[key], `Restart replaced the Goal's ${key}`)
        }
        assert.equal(
          requests,
          strategy.completionRequest,
          'Goal recovery submitted extra model work'
        )
        observed = {
          executor,
          deviceId: address.deviceId,
          taskId: address.taskId,
          threadId: after.threadId,
          requests,
        }
      } finally {
        release()
        started = false
      }
    },
    passDiagnostics: () => ({ activeGoalRestart: observed }),
  }
}
