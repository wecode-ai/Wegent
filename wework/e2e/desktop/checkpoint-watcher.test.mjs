import assert from 'node:assert/strict'
import test from 'node:test'

import {
  consumeCheckpointProgress,
  createCheckpointWatchdog,
  validateCheckpointWatchdog,
} from './checkpoint-watcher.mjs'

function manualClock(startAtMs = 0) {
  let currentMs = startAtMs
  return {
    now: () => currentMs,
    advance: value => {
      currentMs += value
    },
  }
}

function intervalCallbacks() {
  const callbacks = []
  return {
    callbacks,
    install: callback => callbacks.push(callback),
  }
}

test('consumes each checkpoint progress marker only once across chunks', () => {
  const first = consumeCheckpointProgress('', '[desktop-e2e] checkpoint pro')
  assert.deepEqual(first, {
    tail: '[desktop-e2e] checkpoint pro',
    progress: false,
  })

  const second = consumeCheckpointProgress(first.tail, 'gress: source phase=components\n')
  assert.deepEqual(second, {
    tail: '',
    progress: true,
  })

  const repeated = consumeCheckpointProgress(second.tail, '.\n')
  assert.deepEqual(repeated, {
    tail: '.\n',
    progress: false,
  })
})

test('rejects invalid watchdog budgets before starting a checkpoint', () => {
  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() =>
      validateCheckpointWatchdog({ totalTimeoutMs: 100, outputSilenceTimeoutMs: value })
    )
    assert.throws(() =>
      validateCheckpointWatchdog({ totalTimeoutMs: value, outputSilenceTimeoutMs: 100 })
    )
  }
  assert.throws(
    () => validateCheckpointWatchdog({ totalTimeoutMs: 100, outputSilenceTimeoutMs: 200 }),
    /must not exceed/
  )
})

test('expires a silent checkpoint without waiting for the total deadline', () => {
  const clock = manualClock()
  const timers = intervalCallbacks()
  const expired = []
  const watchdog = createCheckpointWatchdog({
    label: 'silent-checkpoint',
    startedAt: 0,
    now: clock.now,
    totalTimeoutMs: 60_000,
    outputSilenceTimeoutMs: 10_000,
    intervalMs: 250,
    onExpired: reason => expired.push(reason),
    installInterval: timers.install,
  })

  clock.advance(250)
  timers.callbacks.forEach(callback => callback())
  assert.deepEqual(expired, [])

  clock.advance(10_000)
  timers.callbacks.forEach(callback => callback())
  assert.deepEqual(expired, [
    {
      label: 'silent-checkpoint',
      kind: 'output-silence',
      elapsedMs: 10_250,
      silentMs: 10_250,
    },
  ])
  watchdog.stop()
})

test('uses the total deadline when output remains active', () => {
  const clock = manualClock()
  const timers = intervalCallbacks()
  const expired = []
  const watchdog = createCheckpointWatchdog({
    label: 'active-checkpoint',
    startedAt: 0,
    now: clock.now,
    totalTimeoutMs: 60_000,
    outputSilenceTimeoutMs: 10_000,
    intervalMs: 250,
    onExpired: reason => expired.push(reason),
    installInterval: timers.install,
  })

  for (let elapsedMs = 250; elapsedMs <= 60_000; elapsedMs += 250) {
    clock.advance(250)
    timers.callbacks.forEach(callback => callback())
    if (elapsedMs % 5_000 === 0) watchdog.observeOutput(elapsedMs)
  }

  assert.deepEqual(expired, [
    {
      label: 'active-checkpoint',
      kind: 'total-timeout',
      elapsedMs: 60_000,
      silentMs: 5_000,
    },
  ])
  watchdog.stop()
})

test('checkpoint progress resets the total deadline without weakening silence', () => {
  const clock = manualClock()
  const timers = intervalCallbacks()
  const expired = []
  const watchdog = createCheckpointWatchdog({
    label: 'progress-checkpoint',
    startedAt: 0,
    now: clock.now,
    totalTimeoutMs: 60_000,
    outputSilenceTimeoutMs: 10_000,
    intervalMs: 250,
    onExpired: reason => expired.push(reason),
    installInterval: timers.install,
  })

  clock.advance(9_750)
  timers.callbacks.forEach(callback => callback())
  watchdog.observeProgress(9_750)
  clock.advance(10_250)
  timers.callbacks.forEach(callback => callback())

  assert.deepEqual(expired, [
    {
      label: 'progress-checkpoint',
      kind: 'output-silence',
      elapsedMs: 10_250,
      silentMs: 10_250,
    },
  ])
  watchdog.stop()
})

test('progress resets the total deadline without resetting output activity', () => {
  const clock = manualClock()
  const timers = intervalCallbacks()
  const expired = []
  const watchdog = createCheckpointWatchdog({
    label: 'renewed-progress',
    startedAt: 0,
    now: clock.now,
    totalTimeoutMs: 60_000,
    outputSilenceTimeoutMs: 10_000,
    intervalMs: 250,
    onExpired: reason => expired.push(reason),
    installInterval: timers.install,
  })

  clock.advance(9_750)
  timers.callbacks.forEach(callback => callback())
  watchdog.observeProgress(9_750)
  clock.advance(9_750)
  timers.callbacks.forEach(callback => callback())

  assert.deepEqual(expired, [])

  clock.advance(50_250)
  timers.callbacks.forEach(callback => callback())
  assert.deepEqual(expired, [
    {
      label: 'renewed-progress',
      kind: 'output-silence',
      elapsedMs: 60_000,
      silentMs: 60_000,
    },
  ])
  watchdog.stop()
})

test('output alone does not reset the total deadline', () => {
  const clock = manualClock()
  const timers = intervalCallbacks()
  const expired = []
  const watchdog = createCheckpointWatchdog({
    label: 'active-without-progress',
    startedAt: 0,
    now: clock.now,
    totalTimeoutMs: 60_000,
    outputSilenceTimeoutMs: 10_000,
    intervalMs: 250,
    onExpired: reason => expired.push(reason),
    installInterval: timers.install,
  })

  for (let elapsedMs = 250; elapsedMs <= 60_000; elapsedMs += 250) {
    clock.advance(250)
    timers.callbacks.forEach(callback => callback())
    if (elapsedMs % 5_000 === 0) watchdog.observeOutput(elapsedMs)
  }

  assert.deepEqual(expired, [
    {
      label: 'active-without-progress',
      kind: 'total-timeout',
      elapsedMs: 60_000,
      silentMs: 5_000,
    },
  ])
  watchdog.stop()
})

test('ignores ticks and progress after expiry', () => {
  const clock = manualClock()
  const timers = intervalCallbacks()
  const expired = []
  const watchdog = createCheckpointWatchdog({
    label: 'one-shot',
    startedAt: 0,
    now: clock.now,
    totalTimeoutMs: 60_000,
    outputSilenceTimeoutMs: 10_000,
    intervalMs: 250,
    onExpired: reason => expired.push(reason),
    installInterval: timers.install,
  })

  clock.advance(10_250)
  timers.callbacks.forEach(callback => callback())
  watchdog.observeOutput(10_250)
  watchdog.observeProgress(10_250)
  clock.advance(60_000)
  timers.callbacks.forEach(callback => callback())
  watchdog.stop()

  assert.equal(expired.length, 1)
})
