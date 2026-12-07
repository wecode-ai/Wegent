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
const REGISTRATION_ACK_TIMEOUT_MS = 10_000
const SETUP_RECONCILE_MARGIN_MS = 30_000
const MAX_RECONCILE_INFLIGHT_MS = 160_000
const BUILTIN_REQUEST_TIMEOUT_MS = 30_000
const ACCOUNT_REQUEST_TIMEOUT_MS = 130_000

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

function reconciliationStarts(observation, registeredAt, deviceId) {
  const builtins = (observation.writes ?? []).filter(
    value =>
      value.path === '/api/plugins/builtin/reconcile' &&
      ['registration', 'periodic'].includes(value.trigger) &&
      value.at >= registeredAt
  )
  const starts = new Map()
  let index = 0
  let previousAt = registeredAt
  for (const request of observation.reconciliations) {
    if (
      request.at < registeredAt ||
      request.deviceId !== deviceId ||
      request.path !== '/api/plugins/installed/sync-device' ||
      !request.reconcile ||
      !['registration', 'periodic'].includes(request.trigger)
    )
      continue
    let builtin
    while (index < builtins.length && builtins[index].at <= request.at) {
      const candidate = builtins[index++]
      if (
        candidate.at >= previousAt &&
        candidate.trigger === request.trigger &&
        (candidate.completedAt ?? candidate.closedAt) <= request.at
      )
        builtin = candidate
    }
    starts.set(request, builtin?.at ?? request.at)
    previousAt = request.at
  }
  return starts
}

export function latestReconcileAt(observation, beforeAt, afterAt) {
  const request = observation.reconciliations.findLast(
    value => value.trigger === 'periodic' && value.at >= afterAt && value.at < beforeAt
  )
  const builtin = observation.writes?.findLast(
    value =>
      value.path === '/api/plugins/builtin/reconcile' &&
      value.trigger === 'periodic' &&
      value.at >= afterAt &&
      value.at < beforeAt
  )
  return builtin?.at ?? request?.at
}

function skippedTicks(previous, anchor, currentAt, periodMs) {
  const completedAt = previous?.request.completedAt ?? previous?.request.closedAt
  if (completedAt === undefined) return 0
  const duration = completedAt - previous.startedAt
  assert.ok(
    duration >= 0 && duration <= MAX_RECONCILE_INFLIGHT_MS + REGISTRATION_ACK_TIMEOUT_MS,
    'A reconcile sequence exceeded its existing bounded HTTP timeouts'
  )
  assert.ok(completedAt <= currentAt, 'Periodic reconciliation overlapped an admitted sequence')
  // The previous sequence must actually span this timer's earliest next tick.
  // A manual request or an unrelated earlier long request cannot supply credit.
  return previous.startedAt <= anchor + periodMs
    ? Math.max(0, Math.floor((completedAt - anchor) / periodMs))
    : 0
}

function ticksBetween(elapsedMs, skipped, periodMs) {
  const ticks = Math.round(elapsedMs / periodMs)
  assert.ok(
    ticks >= 1 &&
      ticks <= 1 + skipped &&
      Math.abs(elapsedMs - ticks * periodMs) <= REGISTRATION_ACK_TIMEOUT_MS,
    'Periodic request gap did not use the configured reconcile schedule'
  )
  return ticks
}

export function assertReconcileSchedule(observation, registeredAt, request, periodMs) {
  assert.ok(
    periodMs >= MIN_RECONCILE_DELAY_MS && periodMs < MAX_RECONCILE_DELAY_MS,
    'The Runtime has no verified reconcile period'
  )
  const starts = reconciliationStarts(observation, registeredAt, request.deviceId)
  const startedAt = starts.get(request)
  assert.ok(Number.isFinite(startedAt), 'Recovery has no observed automatic reconcile sequence')
  let previous
  let anchor = registeredAt
  let ticks = 0
  for (const [sequence, at] of starts) {
    if (sequence.at > request.at) break
    if (sequence.trigger === 'periodic') {
      ticks += ticksBetween(at - anchor, skippedTicks(previous, anchor, at, periodMs), periodMs)
      anchor = at
    }
    previous = { request: sequence, startedAt: at }
  }
  assert.ok(ticks > 0, 'Recovery must have an observed periodic reconcile request')
  const elapsedMs = startedAt - registeredAt
  assert.ok(
    elapsedMs >= ticks * periodMs && elapsedMs <= ticks * periodMs + REGISTRATION_ACK_TIMEOUT_MS,
    `Periodic request ${ticks} did not use the configured ${periodMs}ms schedule: ${elapsedMs}ms since registration`
  )
  return { ticks, elapsedMs }
}

function currentReconciliation(target) {
  const { observation, baseline } = target
  const account = observation.reconciliations.findLast(
    value =>
      value.at >= baseline.registeredAt && ['registration', 'periodic'].includes(value.trigger)
  )
  const builtin = observation.writes?.findLast(
    value =>
      value.at >= baseline.registeredAt &&
      value.path === '/api/plugins/builtin/reconcile' &&
      ['registration', 'periodic'].includes(value.trigger)
  )
  return { account, builtin }
}

const finished = request => request?.completedAt !== undefined || request?.closedAt !== undefined

function remainingRequestMs(request, timeoutMs, now) {
  return finished(request)
    ? 0
    : Math.max(0, request.at + timeoutMs + REGISTRATION_ACK_TIMEOUT_MS - now)
}

function remainingReconcileMs(target, now) {
  const { account, builtin } = currentReconciliation(target)
  if (builtin && (!account || builtin.at > account.at))
    return (
      remainingRequestMs(builtin, BUILTIN_REQUEST_TIMEOUT_MS, now) +
      REGISTRATION_ACK_TIMEOUT_MS +
      ACCOUNT_REQUEST_TIMEOUT_MS
    )
  return account ? remainingRequestMs(account, ACCOUNT_REQUEST_TIMEOUT_MS, now) : 0
}

async function waitForReconcileCompletion(target, deadline) {
  let { account, builtin } = currentReconciliation(target)
  const wait = async (read, accept, message, remainingMs) => {
    assert.ok(Date.now() < deadline, message)
    await until(read, accept, message, Math.max(1, Math.min(remainingMs, deadline - Date.now())))
    assert.ok(Date.now() <= deadline, message)
  }
  if (builtin && (!account || builtin.at > account.at)) {
    await wait(
      () => finished(builtin),
      Boolean,
      `${target.kind} builtin reconciliation did not finish within its HTTP request bound`,
      remainingRequestMs(builtin, BUILTIN_REQUEST_TIMEOUT_MS, Date.now())
    )
    await wait(
      () => {
        account = currentReconciliation(target).account
        return account && account.at >= builtin.at
      },
      Boolean,
      `${target.kind} did not dispatch account reconciliation after its builtin request`,
      REGISTRATION_ACK_TIMEOUT_MS
    )
  }
  if (account)
    await wait(
      () => finished(account),
      Boolean,
      `${target.kind} account reconciliation did not finish within its HTTP request bound`,
      remainingRequestMs(account, ACCOUNT_REQUEST_TIMEOUT_MS, Date.now())
    )
}

export function scheduledReconcileAt(target, now) {
  const { baseline } = target
  const admission =
    latestReconcileAt(target.observation, now, baseline.registeredAt) ?? baseline.registeredAt
  return admission + Math.floor((now - admission) / baseline.periodMs) * baseline.periodMs
}

// Fixture setup can cross a production timer tick on a loaded runner. Align the
// fault injection before the next tick instead of changing the timer interval.
async function waitForSafeReconcileWindow(target, deadline) {
  const { observation, baseline } = target
  while (true) {
    await waitForReconcileCompletion(target, deadline)
    const previous = latestReconcileAt(observation, Date.now(), baseline.registeredAt)
    const scheduledAt = scheduledReconcileAt(target, Date.now())
    if (scheduledAt + baseline.periodMs - Date.now() > SETUP_RECONCILE_MARGIN_MS) {
      return scheduledAt
    }
    const nextAdmissionDeadline = Math.min(
      deadline,
      scheduledAt + baseline.periodMs + REGISTRATION_ACK_TIMEOUT_MS
    )
    await until(
      () => latestReconcileAt(observation, Date.now(), baseline.registeredAt) !== previous,
      Boolean,
      `${target.kind} did not reach the next production reconcile window`,
      Math.max(1, nextAdmissionDeadline - Date.now())
    )
    assert.ok(Date.now() <= nextAdmissionDeadline, 'The next reconcile admission arrived too late')
  }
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
export async function settleRetainedPluginBaseline(target, retained, timeoutMs) {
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
    value =>
      // A timer request may already be in flight before its capability arrives.
      baselineSyncComplete(target, value.request) &&
      value.acknowledgement?.success === true &&
      value.plugin.plugin_sync_generation === value.request.pluginSync.generation,
    `${target.kind} retained plugin baseline did not settle after window alignment`,
    timeoutMs
  )
}

export async function settleReconcileBaselines(targets, retained, timeoutMs) {
  const now = Date.now()
  const budgetMs =
    Math.max(
      ...targets.map(target => remainingReconcileMs(target, now) + target.baseline.periodMs)
    ) + timeoutMs
  const deadline = now + budgetMs
  return until(
    async () => {
      await Promise.all(targets.map(target => waitForSafeReconcileWindow(target, deadline)))
      const settled = await Promise.all(
        targets.map(target => settleRetainedPluginBaseline(target, retained, timeoutMs))
      )
      // Filesystem reads and ACK settlement can outlive an earlier safe window.
      // All targets must still be safe at the same fault-injection boundary.
      const now = Date.now()
      assert.ok(now <= deadline, 'Runtime baseline reads exceeded the bounded alignment window')
      const scheduled = targets.map(target => scheduledReconcileAt(target, now))
      if (
        scheduled.some(
          (at, index) =>
            at + targets[index].baseline.periodMs - now <= SETUP_RECONCILE_MARGIN_MS ||
            !baselineSyncComplete(targets[index], settled[index].request)
        )
      )
        return null
      for (const [index, target] of targets.entries()) {
        target.baseline.scheduledAt = scheduled[index]
      }
      return settled
    },
    Boolean,
    'Runtime baselines did not settle inside a shared safe reconcile window',
    budgetMs
  )
}
