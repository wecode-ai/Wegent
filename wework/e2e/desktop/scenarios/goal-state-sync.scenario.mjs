import { fetchLocalRuntime } from '../modules/runtime-request.mjs'
import assert from 'node:assert/strict'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  MODEL_REQUEST_TIMEOUT_MS,
  createSingleRootLocalProject,
  withTimeout,
} from '../modules/shared.mjs'
import { createSse, readRequestBody, streamingTextEvents } from '../modules/response-protocol.mjs'
import { waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import { runtimeTransportGates } from '../modules/runtime-transport-gates.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'

const MARKER = 'WEWORK_GOAL_STATE_SYNC'

export function createDesktopScenario({
  workspacePath,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
  cloudProject,
}) {
  let active = false
  let requests = 0
  const firstDelta = Promise.withResolvers()
  const held = Promise.withResolvers()

  return {
    async handleHttp(request, response, url) {
      if (
        !active ||
        request.method !== 'POST' ||
        !['/v1/responses', '/responses'].includes(url.pathname)
      ) {
        return false
      }
      const body = await readRequestBody(request)
      assert.ok(JSON.stringify(body).includes(MARKER), 'The real model request lost the fixture')
      const stream = streamingTextEvents(`goal-state-sync-${++requests}`, `${MARKER} running`)
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      response.write(createSse(stream.start))
      response.write(
        createSse([
          {
            type: 'response.output_text.delta',
            item_id: stream.itemId,
            output_index: 0,
            content_index: 0,
            delta: `${MARKER} running`,
          },
        ])
      )
      firstDelta.resolve()
      await held.promise
      response.end(createSse(stream.finish))
      return true
    },

    async verify(control) {
      if (!cloudProject) {
        await waitForValue(
          async () => JSON.parse(await control.command('getBundledPluginUpdates', 'body')),
          snapshot =>
            snapshot.marketplace?.defaultPluginNames?.length > 0 &&
            snapshot.marketplace.defaultPluginNames.every(
              name => snapshot.states[name]?.status === 'ready'
            ),
          'The initial model fixture requires the bundled plugins to finish preparing',
          workbenchReadyTimeoutMs
        )
      }
      active = true
      let address
      const gates = cloudProject ? null : runtimeTransportGates(control)
      const origin = cloudProject ? null : await control.command('getLocationOrigin', 'body')
      const rpc = async (method, params) => {
        if (cloudProject) {
          const result = await cloudProject.rpc(method, params)
          assert.equal(result.accepted, true, result.error)
          return result
        }
        const response = await fetchLocalRuntime(control, `${origin}/wework/executor/v1/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: `goal-state-sync-${method}`, method, params }),
          timeoutMs: uiTimeoutMs,
        })
        const payload = await response.json()
        assert.equal(response.ok, true)
        assert.equal(payload.ok, true, payload.error?.message)
        assert.equal(payload.result.accepted, true, payload.result.error)
        return payload.result
      }
      try {
        if (cloudProject) await cloudProject.openProject()
        else await createSingleRootLocalProject(control, workspacePath, 'goal-state-sync')
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: MARKER })
        await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
        await withTimeout(
          firstDelta.promise,
          MODEL_REQUEST_TIMEOUT_MS,
          'Goal state sync did not reach the first model delta'
        )
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
          {
            text: `${MARKER} running`,
          }
        )
        address = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body')).workbench
          .currentRuntimeTask
        assert.ok(address?.taskId)
        if (cloudProject) {
          const owner = await cloudProject.readTask()
          assert.equal(owner.deviceId, address.deviceId)
          assert.equal(owner.taskId, address.taskId)
        }

        let update = 0
        for (const status of ['active', 'paused', 'active', 'blocked', 'active']) {
          const lookup = `goal-point-snapshot-${++update}`
          await gates?.arm({
            id: lookup,
            kind: 'response',
            name: 'runtime.tasks.get',
            where: [{ path: 'params.taskId', equals: address.taskId }],
            hold: false,
          })
          const result = await rpc('runtime.tasks.goal.set', { address, objective: MARKER, status })
          assert.equal(result.goal.status, status)
          await waitForWorkbenchDebugState(
            control,
            snapshot =>
              snapshot.pane?.goal?.status === status &&
              snapshot.workbench?.activeLifecycle?.goalStatus === status,
            `The Goal bar and lifecycle did not agree on ${status}`
          )
          if (gates) {
            const snapshot = await gates.wait(lookup)
            assert.equal(snapshot.value.result.success, true)
            assert.equal(snapshot.value.result.task.taskId, address.taskId)
          }
          await control.command(
            'waitFor',
            `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="${status === 'active' ? 'pause-goal-button' : 'resume-goal-button'}"]`
          )
          if (status === 'active') {
            await control.command(
              'waitFor',
              `[data-testid="runtime-local-task-goal-dot-${address.taskId}"]`
            )
          } else {
            assert.equal(
              Number(
                await control.command(
                  'getElementCount',
                  `[data-testid="runtime-local-task-goal-dot-${address.taskId}"]`
                )
              ),
              0
            )
          }
        }

        await rpc('runtime.tasks.goal.clear', { address })
        await waitForWorkbenchDebugState(
          control,
          snapshot =>
            snapshot.pane?.goal === null &&
            snapshot.workbench?.activeLifecycle?.goalStatus === null,
          'Clearing the Goal did not clear both views'
        )
        await control.command('waitFor', '[data-testid="goal-status-bar"]', { visible: false })
      } finally {
        await gates?.reset()
        held.resolve()
        if (address) await rpc('runtime.tasks.goal.clear', { address })
      }
    },
  }
}
