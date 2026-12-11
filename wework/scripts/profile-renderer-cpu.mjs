import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export function parseCpuCounters(stdout, rendererPids, executorPid) {
  const remaining = new Set([...rendererPids, executorPid])
  assert.equal(remaining.size, rendererPids.length + 1, 'Measured PIDs must be distinct')
  const renderer = { seconds: 0, userSeconds: 0, systemSeconds: 0 }
  let executorSeconds
  let executorUserSeconds
  let executorSystemSeconds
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
      executorUserSeconds = userSeconds
      executorSystemSeconds = systemSeconds
    } else {
      renderer.seconds += seconds
      renderer.userSeconds += userSeconds
      renderer.systemSeconds += systemSeconds
    }
  }
  assert.equal(remaining.size, 0, `Missing CPU sample for PID(s): ${[...remaining].join(', ')}`)
  return { ...renderer, executorSeconds, executorUserSeconds, executorSystemSeconds }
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

export function cpuPercent(before, after, counter = 'seconds') {
  assert.ok(after[counter] >= before[counter], 'CPU counter moved backwards')
  return ((after[counter] - before[counter]) * 100_000) / (after.time - before.time)
}

export function peakTenSecondCpu(samples, counter = 'seconds') {
  return peakTenSecondCpuWindow(samples, counter).percent
}

export function peakTenSecondCpuWindow(samples, counter = 'seconds') {
  let peak
  let window
  let end = 1
  for (const start of samples) {
    while (end < samples.length && samples[end].time - start.time < 10_000) end++
    if (end === samples.length) break
    const candidate = cpuPercent(start, samples[end], counter)
    if (!window || candidate > peak) window = { start, end: samples[end] }
    peak = Math.max(peak ?? 0, candidate)
  }
  assert.notEqual(peak, undefined, 'Concurrent phase did not yield a ten-second CPU window')
  return Number.isFinite(peak)
    ? { percent: peak, ...window }
    : { percent: peak, unavailable: true, reason: 'non-finite-peak' }
}

export function concurrentPercent({ foreground, pending }, counter = 'seconds') {
  return {
    foregroundConversation: cpuPercent(foreground[0], foreground.at(-1), counter),
    foregroundPeakTenSecondCpu: peakTenSecondCpu(foreground, counter),
    pendingIssues: cpuPercent(pending[0], pending.at(-1), counter),
    pendingPeakTenSecondCpu: peakTenSecondCpu(pending, counter),
  }
}
