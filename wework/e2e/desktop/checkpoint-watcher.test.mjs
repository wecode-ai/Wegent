import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { stopProcessGroup } from './process-lifecycle.mjs'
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

async function waitFor(predicate, message) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(predicate(), message)
}

function processGroupAlive(processGroupId) {
  try {
    process.kill(-processGroupId, 0)
    return true
  } catch {
    return false
  }
}

function createTermResistantProcessGroup() {
  const shellCommand =
    'trap \'printf "sigterm\\n"\' TERM; printf "ready\\n"; while :; do sleep 60 & wait $!; done'
  const leaderScript = [
    "const { spawn } = require('node:child_process')",
    'const child = spawn("sh", ["-c", ' +
      JSON.stringify(shellCommand) +
      '], { stdio: ["ignore", "inherit", "ignore"] })',
    'child.unref()',
  ].join('\n')
  const child = spawn(process.execPath, ['-e', leaderScript], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    output += chunk
  })
  return {
    child,
    // The descendant keeps stdout open after its leader exits.
    hasExited: () => child.exitCode !== null || child.signalCode !== null,
    isReady: () => output.includes('ready\n'),
    receivedSigterm: () => output.includes('sigterm\n'),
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

test('consumes every complete checkpoint progress marker in one chunk', () => {
  const consumed = consumeCheckpointProgress(
    '',
    '[desktop-e2e] checkpoint progress: source phase=components\n[desktop-e2e] checkpoint progress: source phase=runtimes\n'
  )
  assert.deepEqual(consumed, {
    tail: '',
    progress: true,
  })
})

test(
  'terminates a stalled POSIX process group and its descendant',
  { skip: process.platform === 'win32' },
  async () => {
    const child = spawn('sh', ['-c', 'sleep 60 & wait'], {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    assert.ok(Number.isInteger(child.pid), 'The checkpoint test process must own a process group')

    try {
      await waitFor(() => processGroupAlive(child.pid), 'The stalled process group did not start')
      process.kill(-child.pid, 'SIGTERM')
      await new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('close', resolve)
      })
      await waitFor(() => !processGroupAlive(child.pid), 'The stalled process group did not exit')
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  }
)

test(
  'keeps the kill fallback until the whole POSIX process group exits',
  { skip: process.platform === 'win32' },
  async () => {
    const fixture = createTermResistantProcessGroup()
    const { child } = fixture
    assert.ok(Number.isInteger(child.pid), 'The checkpoint test process must own a process group')

    try {
      await waitFor(fixture.isReady, 'The descendant did not install its SIGTERM handler')
      await waitFor(fixture.hasExited, 'The process group leader did not exit')
      assert.equal(child.exitCode, 0, 'The process group leader must exit normally')
      assert.ok(processGroupAlive(child.pid), 'The descendant must outlive its leader')
      process.kill(-child.pid, 'SIGTERM')
      await waitFor(fixture.receivedSigterm, 'The descendant did not acknowledge SIGTERM')
      assert.ok(
        processGroupAlive(child.pid),
        'The descendant must survive SIGTERM to exercise SIGKILL'
      )
      process.kill(-child.pid, 'SIGKILL')
      await waitFor(
        () => !processGroupAlive(child.pid),
        'The SIGKILL fallback did not clear the process group'
      )
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      if (processGroupAlive(child.pid)) process.kill(-child.pid, 'SIGKILL')
      child.stdout.destroy()
    }
  }
)

test(
  'stopProcessGroup waits for a SIGTERM-resistant descendant',
  { skip: process.platform === 'win32' },
  async () => {
    const fixture = createTermResistantProcessGroup()
    const { child } = fixture
    assert.ok(Number.isInteger(child.pid), 'The checkpoint test process must own a process group')

    try {
      await waitFor(fixture.isReady, 'The descendant did not install its SIGTERM handler')
      await waitFor(fixture.hasExited, 'The process group leader did not exit')
      assert.equal(child.exitCode, 0, 'The process group leader must exit normally')
      await stopProcessGroup(child)
      await waitFor(fixture.receivedSigterm, 'The descendant did not acknowledge SIGTERM')
      await waitFor(
        () => !processGroupAlive(child.pid),
        'The group cleanup did not stop the descendant'
      )
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      if (processGroupAlive(child.pid)) process.kill(-child.pid, 'SIGKILL')
      child.stdout.destroy()
    }
  }
)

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
