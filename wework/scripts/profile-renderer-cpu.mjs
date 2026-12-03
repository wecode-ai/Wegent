import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export function parseCpuCounters(stdout, rendererPids, executorPid) {
  const remaining = new Set([...rendererPids, executorPid])
  assert.equal(remaining.size, rendererPids.length + 1, 'Measured PIDs must be distinct')
  const renderer = { seconds: 0, userSeconds: 0, systemSeconds: 0 }
  let executorSeconds
  for (const row of stdout.trim().split('\n')) {
    const [pidText, ...counters] = row.trim().split(/\s+/)
    const pid = Number(pidText)
    assert.ok(remaining.delete(pid), `Unexpected or repeated CPU sample PID: ${pidText}`)
    assert.ok(
      counters.length === 3 && counters.every(value => /^\d+(?::\d+)+\.\d+$/.test(value)),
      `Invalid macOS CPU counters for PID ${pid}`
    )
    const [seconds, userSeconds, systemSeconds] = counters.map(value =>
      value.split(':').reduce((sum, part) => sum * 60 + Number(part), 0)
    )
    if (pid === executorPid) {
      executorSeconds = seconds
    } else {
      renderer.seconds += seconds
      renderer.userSeconds += userSeconds
      renderer.systemSeconds += systemSeconds
    }
  }
  assert.equal(remaining.size, 0, `Missing CPU sample for PID(s): ${[...remaining].join(', ')}`)
  return { ...renderer, executorSeconds }
}

export async function cpuSnapshot(rendererPids, executorPid) {
  const pids = [...rendererPids, executorPid]
  const { stdout } = await run('ps', ['-p', pids.join(','), '-o', 'pid=,time=,utime=,stime='])
  return {
    ...parseCpuCounters(stdout, rendererPids, executorPid),
    time: performance.now(),
    atUnixMs: Date.now(),
  }
}

export function parseThreadCpuCounters(stdout, rendererPids) {
  const threads = new Map(rendererPids.map(pid => [pid, []]))
  assert.ok(
    threads.size > 0 &&
      threads.size === rendererPids.length &&
      rendererPids.every(pid => Number.isSafeInteger(pid) && pid > 0),
    'Invalid renderer PIDs for thread CPU sample'
  )
  let userCentiseconds = 0
  let systemCentiseconds = 0
  let threadCount = 0
  for (const row of stdout.trim().split('\n')) {
    // macOS -M adds its default columns even with -o. Never retain that prefix.
    if (/^\s*USER\s+PID\s+TT\s+%CPU\s+STAT\s+PRI\s+STIME\s+UTIME\s+COMMAND\s*$/.test(row)) continue
    const match = /(?:^|\s)(\d+)\s+(\d+:[0-5]\d\.\d{2})\s+(\d+:[0-5]\d\.\d{2})\s*$/.exec(row)
    assert.ok(match, 'Invalid macOS thread CPU sample')
    const processThreads = threads.get(Number(match[1]))
    assert.ok(processThreads, 'Unexpected renderer PID in thread CPU sample')
    const [user, system] = match.slice(2).map(value => {
      const [minutes, seconds, fraction] = value.split(/[:.]/).map(Number)
      const counter = minutes * 6000 + seconds * 100 + fraction
      assert.ok(Number.isSafeInteger(counter), 'Invalid macOS thread CPU counter')
      return counter
    })
    userCentiseconds += user
    systemCentiseconds += system
    threadCount++
    processThreads.push({ userSeconds: user / 100, systemSeconds: system / 100 })
  }
  assert.ok(
    [...threads.values()].every(rows => rows.length > 0),
    'Missing renderer PID in thread CPU sample'
  )
  return {
    // ps exposes live threads without stable IDs or a documented main-thread marker.
    threadIdentity: 'unknown',
    threadCount,
    userSeconds: userCentiseconds / 100,
    systemSeconds: systemCentiseconds / 100,
    processes: [...threads].map(([pid, counters]) => ({ pid, threads: counters })),
  }
}

export async function threadCpuSnapshot(rendererPids) {
  const startedAtUnixMs = Date.now()
  const startedAt = performance.now()
  try {
    const { stdout } = await run(
      'ps',
      ['-M', '-p', rendererPids.join(','), '-o', 'pid=,utime=,stime='],
      {
        env: { ...process.env, LC_ALL: 'C' },
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      }
    )
    return {
      status: 'available',
      ...parseThreadCpuCounters(stdout, rendererPids),
      startedAtUnixMs,
      atUnixMs: Date.now(),
      durationMs: performance.now() - startedAt,
    }
  } catch {
    // exec errors can contain the default COMMAND column; expose only a fixed status.
    return {
      status: 'unavailable',
      startedAtUnixMs,
      atUnixMs: Date.now(),
      durationMs: performance.now() - startedAt,
    }
  }
}

export function cpuPercent(before, after, counter = 'seconds') {
  assert.ok(after[counter] >= before[counter], 'CPU counter moved backwards')
  return ((after[counter] - before[counter]) * 100_000) / (after.time - before.time)
}

export function peakTenSecondCpu(samples, counter = 'seconds') {
  let peak
  let end = 1
  for (const start of samples) {
    while (end < samples.length && samples[end].time - start.time < 10_000) end++
    if (end === samples.length) break
    peak = Math.max(peak ?? 0, cpuPercent(start, samples[end], counter))
  }
  assert.notEqual(peak, undefined, 'Concurrent phase did not yield a ten-second CPU window')
  return peak
}

export function concurrentPercent({ foreground, pending }, counter = 'seconds') {
  return {
    foregroundConversation: cpuPercent(foreground[0], foreground.at(-1), counter),
    foregroundPeakTenSecondCpu: peakTenSecondCpu(foreground, counter),
    pendingIssues: cpuPercent(pending[0], pending.at(-1), counter),
    pendingPeakTenSecondCpu: peakTenSecondCpu(pending, counter),
  }
}
