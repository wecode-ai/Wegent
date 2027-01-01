import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)

export async function buildCpuSampler() {
  const dir = mkdtempSync(join(tmpdir(), 'wework-profile-'))
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  const sampler = join(dir, 'cpu')
  const source = fileURLToPath(new URL('./profile-renderer-cpu.c', import.meta.url))
  await run('xcrun', ['clang', source, '-o', sampler])
  return sampler
}

function hostCpuTime() {
  const cores = cpus()
  let busy = 0
  let idle = 0
  for (const { times } of cores) {
    busy += times.user + times.nice + times.sys + times.irq
    idle += times.idle
  }
  return { cores: cores.length, busy, idle }
}

// Let transient host work drain before submitting the one measured turn. Aim for
// a core each for the renderer and executor, capped at half the host. A busy host
// still runs the full check once, with the same wall-clock and CPU limits.
export async function waitForInputCpuHeadroom(read = hostCpuTime) {
  const start = performance.now()
  let previous = read()
  while (true) {
    await new Promise(resolve => setTimeout(resolve, 250))
    const current = read()
    const idle = current.idle - previous.idle
    const busy = current.busy - previous.busy
    const elapsedMs = Math.round(performance.now() - start)
    const { cores } = current
    if (!cores || previous.cores !== cores || idle < 0 || busy < 0 || idle + busy <= 0) {
      return { elapsedMs, unavailable: true }
    }
    const idleCores = (cores * idle) / (idle + busy)
    const ready = idleCores >= Math.min(2, cores / 2)
    if (ready || elapsedMs >= 10_000) return { elapsedMs, cores, idleCores, ready }
    previous = current
  }
}

// The idle marker identifies the actual renderer thread without probing the page
// during input. Do not use another window if this one was replaced.
export function sampleInputThread(pid, idleTrace) {
  const tid = idleTrace?.traceEvents?.find(
    event => event.pid === pid && event.name === 'wework-profile:idle-end'
  )?.tid
  if (![pid, tid].every(id => Number.isSafeInteger(id) && id > 0)) {
    return { completed: { unavailable: true, reason: 'missing-idle-thread' } }
  }
  const request = run(
    process.env.WEWORK_PROFILE_CPU_SAMPLER,
    ['--input', String(pid), String(tid)],
    {
      timeout: 6000,
    }
  )
  const completed = request
    .then(({ stdout }) => ({
      pid,
      tid,
      columns: [
        'startUs',
        'endUs',
        'machRunState',
        'priority',
        'processFaults',
        'processPageins',
        'threadCpuNs',
        'processCpuNs',
        'processRunnableThreads',
        'processContextSwitches',
        'processPriority',
        'hostBusyTicks',
        'hostIdleTicks',
      ],
      samples: stdout
        .trim()
        .split('\n')
        .map(row => JSON.parse(row)),
    }))
    .catch(error => ({
      unavailable: true,
      reason: 'input-sampling',
      code: error.code ?? error.name,
    }))
  return { completed, stop: () => request.child.stdin?.destroy() }
}

// Only use samples wholly inside this task on the measured renderer thread.
// Runnable snapshots do not prove continuous execution between observations.
export function summarizeInputScheduling(input, task) {
  if (!input?.samples || input.pid !== task.pid || input.tid !== task.tid) return null
  const index = Object.fromEntries(input.columns.map((name, i) => [name, i]))
  const rows = input.samples.filter(
    row => row[index.startUs] >= task.ts && row[index.endUs] <= task.ts + task.dur
  )
  if (rows.length < 2) return null
  const first = rows[0]
  const last = rows.at(-1)
  const delta = column => last[column] - first[column]
  const busy = delta(index.hostBusyTicks)
  const idle = delta(index.hostIdleTicks)
  const validTicks =
    first[index.hostBusyTicks] >= 0 && first[index.hostIdleTicks] >= 0 && busy >= 0 && idle >= 0
  const runnable = rows.map(row => row[index.processRunnableThreads])
  return {
    samples: rows.length,
    spanMs: delta(index.startUs) / 1000,
    runnableSamples: rows.filter(row => row[index.machRunState] === 1).length,
    processRunnableRange: [Math.min(...runnable), Math.max(...runnable)],
    processContextSwitches: delta(index.processContextSwitches),
    threadCpuMs: delta(index.threadCpuNs) / 1e6,
    processCpuMs: delta(index.processCpuNs) / 1e6,
    hostBusyPercent: validTicks && busy + idle > 0 ? (100 * busy) / (busy + idle) : null,
  }
}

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
      counters.length === 2 && counters.every(value => /^\d+$/.test(value)),
      `Invalid macOS CPU counters for PID ${pid}`
    )
    const [userSeconds, systemSeconds] = counters.map(value => Number(value) / 1e9)
    const seconds = userSeconds + systemSeconds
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
  const { stdout } = await run(process.env.WEWORK_PROFILE_CPU_SAMPLER, pids.map(String))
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
