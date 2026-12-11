import assert from 'node:assert/strict'
import { acknowledgedPluginGeneration, latestPluginSyncRequest } from './plugin-sync-observer.mjs'
import { materializedPlugin, until } from './plugin-regression-fixture.mjs'

export const RECONCILE_ENV = {
  LOCAL_PLUGIN_RECONCILE_INTERVAL: '90',
  LOCAL_PLUGIN_RECONCILE_JITTER: '18',
  LOCAL_HEARTBEAT_INTERVAL: '1',
}
export const MIN_RECONCILE_DELAY_MS = Number(RECONCILE_ENV.LOCAL_PLUGIN_RECONCILE_INTERVAL) * 1_000
export const MAX_RECONCILE_DELAY_MS =
  MIN_RECONCILE_DELAY_MS + Number(RECONCILE_ENV.LOCAL_PLUGIN_RECONCILE_JITTER) * 1_000
const STEP_TIMEOUT_MS = 10_000
const SETUP_RECONCILE_MARGIN_MS = 30_000
const SEQUENCE_HTTP_BUDGET_MS = 30_000 + 130_000

export function reconcilePeriodMs(runtimeInstanceId) {
  assert.ok(runtimeInstanceId, 'The reconcile schedule requires its registered Runtime identity')
  let hash = 0xcbf29ce484222325n
  for (const byte of Buffer.from(runtimeInstanceId))
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  return (
    MIN_RECONCILE_DELAY_MS +
    Number(hash % BigInt(RECONCILE_ENV.LOCAL_PLUGIN_RECONCILE_JITTER)) * 1_000
  )
}

export async function bindReconcileRuntime(target, registration, timeoutMs) {
  const schedule = await until(
    async () => {
      await target.runtime.refresh()
      assert.equal(
        target.observation.registrations.length,
        target.baseline.registrationCount,
        'A reconnect replaced the selected registration before binding its Runtime schedule'
      )
      return target.runtime.forRegistration(registration)
    },
    Boolean,
    `${target.kind} did not publish its real Runtime reconciliation schedule`,
    timeoutMs
  )
  assert.equal(schedule.period_ms, reconcilePeriodMs(registration.runtimeInstanceId))
  target.baseline.scheduleId = schedule.schedule_id
  target.baseline.connectionId = schedule.connection_id
  target.baseline.periodMs = schedule.period_ms
}

function scheduleFor(target) {
  const schedule = target.runtime.schedules.get(target.baseline.scheduleId)
  assert.ok(schedule, `${target.kind} has no observed Runtime timer schedule`)
  assert.equal(schedule.connection_id, target.baseline.connectionId)
  assert.equal(schedule.period_ms, target.baseline.periodMs)
  return schedule
}

function latestTick(schedule) {
  return schedule.ticks.get(schedule.ticks.size)
}

export function scheduledReconcileAt(target) {
  const schedule = scheduleFor(target)
  return (latestTick(schedule)?.next_due_ms ?? schedule.next_due_ms) - schedule.period_ms
}

function activeWorker(target) {
  const connection = target.runtime.connections.get(target.baseline.connectionId)
  const worker = target.runtime.workers.get(connection?.workerId)
  return worker?.released ? null : worker
}

function currentPhase(target) {
  const connection = target.runtime.connections.get(target.baseline.connectionId)
  const sequence = target.runtime.sequences.get(connection?.sequenceId)
  const worker = activeWorker(target)
  if (!worker || sequence?.started.worker_id !== worker.admitted?.worker_id) return null
  return sequence.phases.get('account') ?? sequence.phases.get('builtin')
}

function remainingWorkerMs(target, now) {
  const worker = activeWorker(target)
  if (!worker) return 0
  const phase = currentPhase(target)
  if (!phase) return SEQUENCE_HTTP_BUDGET_MS
  const remaining = Math.max(0, phase.started.at_ms + phase.started.timeout_ms - now)
  return remaining + (phase.started.phase === 'builtin' ? 130_000 : 0)
}

async function waitForWorker(target, deadline) {
  while (true) {
    await target.runtime.refresh()
    const worker = activeWorker(target)
    if (!worker) return
    const phase = currentPhase(target)
    const pending = phase && !phase.finished
    const boundary = Math.min(
      deadline,
      phase && !phase.finished
        ? phase.started.at_ms + phase.started.timeout_ms + STEP_TIMEOUT_MS
        : Date.now() + STEP_TIMEOUT_MS
    )
    await until(
      async () => {
        await target.runtime.refresh()
        return (
          !activeWorker(target) ||
          (pending && currentPhase(target)?.finished) ||
          currentPhase(target) !== phase
        )
      },
      Boolean,
      `${target.kind} Runtime reconciliation did not reach its next phase or release its admission guard`,
      Math.max(1, boundary - Date.now())
    )
    assert.ok(
      Date.now() <= boundary,
      `${target.kind} Runtime reconciliation exceeded its observed phase bound`
    )
  }
}

async function waitForSafeReconcileWindow(target, deadline) {
  while (true) {
    await waitForWorker(target, deadline)
    await target.runtime.refresh()
    const schedule = scheduleFor(target)
    const tick = latestTick(schedule)
    const due = tick?.next_due_ms ?? schedule.next_due_ms
    if (due - Date.now() > SETUP_RECONCILE_MARGIN_MS) return due - schedule.period_ms
    const count = schedule.ticks.size
    const boundary = Math.min(deadline, due + STEP_TIMEOUT_MS)
    await until(
      async () => {
        await target.runtime.refresh()
        return schedule.ticks.size > count
      },
      Boolean,
      `${target.kind} did not emit its next real reconciliation timer tick`,
      Math.max(1, boundary - Date.now())
    )
    assert.ok(
      Date.now() <= boundary,
      `${target.kind} Runtime timer tick arrived beyond its scheduled bound`
    )
  }
}

export function assertReconcileSchedule(target, request) {
  const schedule = scheduleFor(target)
  const phase = target.runtime.phases.get(request.requestIdFingerprint)
  assert.ok(
    phase?.started.phase === 'account',
    'Recovery has no matching actual Runtime account phase'
  )
  const sequence = target.runtime.sequences.get(phase.started.sequence_id)
  assert.equal(sequence?.started.trigger, 'periodic')
  assert.equal(sequence.started.connection_id, schedule.connection_id)
  const admitted = [...schedule.ticks.values()].find(
    tick => tick.worker_id === sequence.started.worker_id
  )
  assert.ok(admitted, 'Recovery HTTP request has no matching admitted Runtime timer tick')
  const workers = [...target.runtime.workers.values()]
    .filter(
      worker =>
        worker.admitted?.connection_id === schedule.connection_id &&
        worker.admitted.elapsed_ms <= admitted.admission_elapsed_ms
    )
    .sort((left, right) => left.admitted.elapsed_ms - right.admitted.elapsed_ms)
  const automatic = new Set(
    [...target.runtime.sequences.values()]
      .filter(
        value =>
          value.started.connection_id === schedule.connection_id &&
          ['registration', 'periodic'].includes(value.started.trigger)
      )
      .map(value => value.started.worker_id)
  )
  for (let position = 1; position < workers.length; position += 1) {
    assert.ok(workers[position - 1].released, 'Runtime admission guard release evidence is missing')
    assert.ok(
      workers[position - 1].released.elapsed_ms <= workers[position].admitted.elapsed_ms,
      'Runtime reconciliation admission guards overlapped'
    )
  }
  let index = -1
  let due = schedule.next_due_elapsed_ms
  for (let number = 1; number <= admitted.tick; number += 1) {
    const tick = schedule.ticks.get(number)
    assert.ok(tick, `The Runtime omitted reconciliation tick ${number}`)
    assert.equal(tick.due_elapsed_ms, due)
    assert.equal(tick.period_ms, schedule.period_ms)
    assert.ok(
      tick.elapsed_ms + 2 >= due && tick.elapsed_ms <= due + STEP_TIMEOUT_MS,
      'A Runtime timer tick did not run at its observed due time'
    )
    assert.ok(
      tick.next_due_elapsed_ms + 2 >= tick.elapsed_ms + schedule.period_ms &&
        tick.next_due_elapsed_ms <= tick.elapsed_ms + schedule.period_ms + STEP_TIMEOUT_MS,
      'The Runtime rescheduled reconciliation outside its configured period'
    )
    due = tick.next_due_elapsed_ms
    while (
      index + 1 < workers.length &&
      workers[index + 1].admitted.elapsed_ms <= tick.admission_elapsed_ms
    )
      index += 1
    const worker = workers[index]
    assert.ok(
      automatic.has(worker?.admitted.worker_id),
      'A Runtime tick has no automatic admitted worker'
    )
    if (tick.outcome === 'busy') {
      assert.ok(
        worker?.released && worker.released.elapsed_ms >= tick.admission_elapsed_ms,
        'A skipped Runtime tick had no observed admission guard spanning that actual tick'
      )
    } else {
      assert.equal(tick.outcome, 'admitted', 'The Runtime became ineligible instead of reconciling')
      assert.equal(tick.worker_id, worker?.admitted.worker_id)
      if (tick.admission_at_ms >= target.recoveryStartedAt)
        assert.equal(
          tick.worker_id,
          admitted.worker_id,
          'Recovery did not come from the first admitted Runtime tick after the lost change'
        )
    }
  }
  if (target.recoveryStartedAt !== undefined)
    assert.ok(
      admitted.admission_at_ms >= target.recoveryStartedAt,
      'Recovery used a Runtime tick admitted before the lost change'
    )
  return {
    ticks: admitted.tick,
    elapsedMs: admitted.elapsed_ms - schedule.elapsed_ms,
    admission: admitted,
  }
}

// HTTP, manifest publication and diagnostic log writes are independently
// observed. Await missing records, then compare their actual recorded times.
export async function waitForReconcileSchedule(target, readRequest, deadline) {
  let missing = 'periodic HTTP request'
  const request = await until(
    async () => {
      const request = readRequest()
      await target.runtime.refresh()
      const phase = target.runtime.phases.get(request?.requestIdFingerprint)
      const sequence = target.runtime.sequences.get(phase?.started.sequence_id)
      const schedule = scheduleFor(target)
      const tick = [...schedule.ticks.values()].find(
        value => value.worker_id && value.worker_id === sequence?.started.worker_id
      )
      missing = !request
        ? 'periodic HTTP request'
        : !phase
          ? 'matching Runtime account phase'
          : !sequence
            ? 'matching Runtime sequence'
            : !tick
              ? 'matching admitted Runtime timer tick'
              : null
      if (missing) return null
      const workers = [...target.runtime.workers.values()].filter(
        worker =>
          worker.admitted?.connection_id === schedule.connection_id &&
          worker.admitted.elapsed_ms <= tick.admission_elapsed_ms
      )
      if (
        workers.some(worker => worker.admitted.worker_id !== tick.worker_id && !worker.released)
      ) {
        missing = 'earlier Runtime admission guard release'
        return null
      }
      if (!request.completedAt) {
        missing = 'matching periodic HTTP response completion'
        return null
      }
      return request
    },
    Boolean,
    `${target.kind} recovery did not publish its matching Runtime diagnostics before the recovery deadline`,
    Math.max(1, deadline - Date.now())
  ).catch(error => {
    throw new Error(`${error.message}; missing ${missing}`, { cause: error })
  })
  assert.ok(Date.now() <= deadline, 'Matching Runtime recovery evidence exceeded its deadline')
  assert.equal(request.statusCode, 200, 'The first periodic account reconciliation failed')
  return { request, ...assertReconcileSchedule(target, request) }
}

// A complete reconciliation advances ordering metadata for all managed plugins.
// Compare the unrelated plugin's actual identity, content, state and runtime.
export function pluginRuntime(plugin) {
  return Object.fromEntries(
    [
      'managed',
      'name',
      'key',
      'marketplace',
      'installed_plugin_id',
      'cloud_plugin_id',
      'version',
      'checksum',
      'enabled',
      'component_states',
      'store_path',
      'runtime',
      'previous',
    ].map(key => [key, plugin[key]])
  )
}

function baselineSyncComplete(target, request) {
  const reconciliation = target.observation.reconciliations?.at(-1)
  const builtin = target.observation.writes?.findLast(
    value =>
      value.path === '/api/plugins/builtin/reconcile' &&
      ['registration', 'periodic'].includes(value.trigger)
  )
  if (builtin && (!reconciliation || builtin.at > reconciliation.at)) return false
  return (
    !reconciliation ||
    (reconciliation.completedAt !== undefined && request?.at >= reconciliation.at)
  )
}

// Waiting for another Runtime's safe window can cross this Runtime's timer.
// Refresh ordering metadata only after its observed generation is acknowledged.
export async function settleRetainedPluginBaseline(target, retained, timeoutMs, onPoll) {
  return until(
    async () => {
      const plugin = await materializedPlugin(target.home, retained.installedId)
      assert.deepEqual(
        pluginRuntime(plugin),
        pluginRuntime(target.retainedBefore),
        'Reconcile window alignment altered the retained plugin runtime'
      )
      const request = latestPluginSyncRequest(
        target.observation.capabilities.filter(value =>
          value.pluginIds.includes(String(retained.installedId))
        )
      )
      return {
        plugin,
        request,
        acknowledgement: request
          ? acknowledgedPluginGeneration(target.observation, plugin, retained.installedId, request)
          : null,
      }
    },
    value => {
      // A timer request may already be in flight before its capability arrives.
      const complete = baselineSyncComplete(target, value.request)
      const accepted =
        complete &&
        value.acknowledgement?.success === true &&
        value.plugin.plugin_sync_generation === value.request.pluginSync.generation
      onPoll?.({
        generation: value.plugin.plugin_sync_generation,
        acknowledgement: value.acknowledgement,
        complete,
        accepted,
      })
      return accepted
    },
    `${target.kind} retained plugin baseline did not settle after window alignment`,
    timeoutMs
  )
}

export async function settleReconcileBaselines(targets, retained, timeoutMs) {
  const now = Date.now()
  await Promise.all(targets.map(target => target.runtime.refresh()))
  // Account for both the currently admitted worker and one sequence admitted
  // while crossing the next real tick. Each phase retains its own HTTP bound.
  const budgetMs =
    Math.max(
      ...targets.map(
        target =>
          remainingWorkerMs(target, now) + target.baseline.periodMs + SEQUENCE_HTTP_BUDGET_MS
      )
    ) + timeoutMs
  const deadline = now + budgetMs
  return until(
    async () => {
      await Promise.all(targets.map(target => waitForSafeReconcileWindow(target, deadline)))
      const settled = await Promise.all(
        targets.map(target => settleRetainedPluginBaseline(target, retained, timeoutMs))
      )
      await Promise.all(targets.map(target => target.runtime.refresh()))
      assert.ok(
        Date.now() <= deadline,
        'Runtime baseline reads exceeded the bounded alignment window'
      )
      const scheduled = targets.map(target => scheduledReconcileAt(target))
      if (
        targets.some(
          (target, index) =>
            activeWorker(target) ||
            scheduled[index] + target.baseline.periodMs - Date.now() <= SETUP_RECONCILE_MARGIN_MS ||
            !baselineSyncComplete(target, settled[index].request)
        )
      )
        return null
      for (const [index, target] of targets.entries())
        target.baseline.scheduledAt = scheduled[index]
      return settled
    },
    Boolean,
    'Runtime baselines did not settle inside a shared safe reconcile window',
    budgetMs
  )
}
