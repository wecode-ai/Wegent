import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'

import { verifyRepairCodexProcess } from '../e2e/desktop/modules/repair-wework.mjs'

const ORIGIN = 'http://127.0.0.1:4100'
const METHOD = 'runtime.tasks.inspect_live_diagnostics'
const TASK_ID = 'repair-task'
const THREAD_ID = 'repair-thread'
const unavailable = { available: false }
const running = { available: true, processRunning: true, processGeneration: 7 }
const stopped = { available: true, processRunning: false }

const live = (codex, fields = {}) => ({
  taskId: TASK_ID,
  threadId: THREAD_ID,
  runtime: 'codex',
  execution: { available: true, active: null },
  codex,
  ...fields,
})

function runtimeControl(respond) {
  const timeouts = []
  return {
    timeouts,
    async command(action, selector, options) {
      assert.equal(selector, 'body')
      if (action === 'getLocationOrigin') return ORIGIN
      assert.equal(action, 'fetchLocalRuntime')
      const request = JSON.parse(options.value)
      assert.equal(request.url, ORIGIN + '/wework/executor/v1/rpc')
      assert.equal(request.method, 'POST')
      const rpc = JSON.parse(request.body)
      assert.equal(rpc.method, METHOD)
      assert.deepEqual(rpc.params, { taskId: TASK_ID })
      assert.equal(request.timeoutMs, options.timeoutMs)
      timeouts.push(request.timeoutMs)
      const { status = 200, ...body } = await respond(timeouts.length)
      return JSON.stringify({
        status,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    },
  }
}

test('recovers the same repair task after a temporarily unavailable Codex status', async () => {
  const control = runtimeControl(attempt => ({
    ok: true,
    result: live(attempt === 1 ? unavailable : running),
  }))
  const result = await verifyRepairCodexProcess(control, TASK_ID)
  assert.deepEqual(result, live(running))
  assert.equal(control.timeouts.length, 2)
})

test('fails immediately when Codex reports that the process is stopped', async () => {
  const control = runtimeControl(attempt => ({
    ok: true,
    result: live(attempt === 1 ? stopped : running),
  }))
  await assert.rejects(verifyRepairCodexProcess(control, TASK_ID), {
    actual: false,
    expected: true,
  })
  assert.equal(control.timeouts.length, 1)
})

test('bounds persistent unavailability by one deadline including the RPC durations', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const control = runtimeControl(attempt => {
    t.mock.timers.tick(attempt === 1 ? 80 : 60)
    return { ok: true, result: live(unavailable) }
  })
  const failure = assert.rejects(
    verifyRepairCodexProcess(control, TASK_ID, 300),
    /Timed out reading Codex process status for repair task repair-task/
  )
  await setImmediate()
  t.mock.timers.tick(100)
  await setImmediate()
  assert.deepEqual(control.timeouts, [300, 120])
  t.mock.timers.tick(60)
  await failure
  assert.equal(Date.now(), 1300)
  assert.deepEqual(control.timeouts, [300, 120])
})

test('does not accept a sound response delivered after the original deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  let deliver
  const control = runtimeControl(
    () =>
      new Promise(resolve => {
        deliver = () => resolve({ ok: true, result: live(running) })
      })
  )
  const failure = assert.rejects(
    verifyRepairCodexProcess(control, TASK_ID, 300),
    /Timed out reading Codex process status/
  )
  await setImmediate()
  t.mock.timers.tick(300)
  await failure
  deliver()
  await setImmediate()
  assert.deepEqual(control.timeouts, [300])
})

for (const [description, result] of [
  ['wrong task identity', live(unavailable, { taskId: 'different-task' })],
  ['missing thread identity', live(unavailable, { threadId: null })],
  ['wrong runtime', live(unavailable, { runtime: 'claude' })],
  ['malformed execution', live(unavailable, { execution: null })],
  ['malformed process status', live({ available: false, processRunning: null })],
  ['missing process status when available', live({ available: true })],
]) {
  test(`rejects ${description} without polling`, async () => {
    const control = runtimeControl(attempt => ({
      ok: true,
      result: attempt === 1 ? result : live(running),
    }))
    await assert.rejects(verifyRepairCodexProcess(control, TASK_ID), assert.AssertionError)
    assert.equal(control.timeouts.length, 1)
  })
}

test('rejects a different Codex thread on a retry of the same task', async () => {
  const control = runtimeControl(attempt => ({
    ok: true,
    result: attempt === 1 ? live(unavailable) : live(running, { threadId: 'different-thread' }),
  }))
  await assert.rejects(
    verifyRepairCodexProcess(control, TASK_ID),
    /Repair task changed Codex threads/
  )
  assert.equal(control.timeouts.length, 2)
})

test('does not retry a failed diagnostics RPC', async () => {
  const control = runtimeControl(attempt =>
    attempt === 1
      ? { status: 500, ok: false, error: { message: 'Local diagnostics failed' } }
      : { ok: true, result: live(running) }
  )
  await assert.rejects(
    verifyRepairCodexProcess(control, TASK_ID),
    /returned HTTP 500: Local diagnostics failed/
  )
  assert.equal(control.timeouts.length, 1)
})
