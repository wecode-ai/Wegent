import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { chmod, mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MAX_REPORT_BYTES = 4 * 1024 * 1024

function staticExecutorSymbol(symbol) {
  if (symbol.length > 4096 || !/^[A-Za-z0-9_:<>.,&* (){}[\]$#!?=+\-]+$/.test(symbol)) return false
  return (
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(symbol) || (symbol.includes('::') && /[A-Za-z_]/.test(symbol))
  )
}

/** Sample counts describe observed stacks, including sleeping threads, not CPU percentages. */
export function summarizeExecutorSample(report) {
  if (typeof report !== 'string' || Buffer.byteLength(report) > MAX_REPORT_BYTES)
    throw new Error('Invalid executor sample report')
  let inCallGraph = false
  let threadCount = 0
  let threadSampleCount = 0
  const threads = []
  const callTree = []
  const symbols = []
  const symbolIndices = new Map()
  for (const line of report.split('\n')) {
    if (line === 'Call graph:') {
      inCallGraph = true
      continue
    }
    if (!inCallGraph) continue
    if (/^(?:Total number in stack|Sort by top of stack|Binary Images:)/.test(line)) break
    const thread = /^\s*(\d+)\s+Thread_\d+(?:\s|$)/.exec(line)
    if (thread) {
      const count = Number(thread[1])
      if (!Number.isSafeInteger(count)) throw new Error('Invalid executor sample count')
      threads.push({ ordinal: threadCount++, samples: count })
      threadSampleCount += count
    }
    const moduleMarker = ' (in wegent-executor)'
    const moduleOffset = line.indexOf(moduleMarker)
    if (moduleOffset < 0) continue
    const suffix = line.slice(moduleOffset + moduleMarker.length)
    if (!/^\s+\+\s+\d+(?:\s|$)/.test(suffix)) continue
    const frame = /^([ |+!:]*)(\d+)\s+(.+)$/.exec(line.slice(0, moduleOffset).trimEnd())
    if (!frame || !staticExecutorSymbol(frame[3])) continue
    if (!threadCount) throw new Error('Missing executor sample thread')
    const count = Number(frame[2])
    if (!Number.isSafeInteger(count)) throw new Error('Invalid executor sample count')
    let symbol = symbolIndices.get(frame[3])
    if (symbol === undefined) {
      symbol = symbols.length
      symbolIndices.set(frame[3], symbol)
      symbols.push(frame[3])
    }
    callTree.push({
      thread: threadCount - 1,
      depth: Math.max(0, Math.floor((frame[1].length - 6) / 2)),
      count,
      symbol,
    })
  }
  if (!threadCount || !threadSampleCount) throw new Error('Missing executor sample stacks')
  if (!Number.isSafeInteger(threadSampleCount)) throw new Error('Invalid executor sample count')
  return {
    threadCount,
    threadSampleCount,
    executorFrameCount: callTree.length,
    threads,
    symbols,
    callTree,
  }
}

async function sampleProcess(pid, path, signal) {
  let failed = false
  const exitCode = await new Promise(resolve => {
    const child = execFile(
      '/usr/bin/sample',
      [String(pid), '5', '1', '-file', path],
      {
        signal,
        timeout: 12_000,
        killSignal: 'SIGKILL',
        maxBuffer: MAX_REPORT_BYTES,
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      },
      error => {
        failed ||= Boolean(error)
      }
    )
    child.on('error', () => {
      failed = true
    })
    // Abort errors may precede close; keep cleanup behind actual process termination.
    child.once('close', resolve)
  })
  signal.throwIfAborted()
  if (failed || exitCode !== 0) throw new Error('Executor sampling unavailable')
}

async function collectSample(pid, signal) {
  let directory
  try {
    signal.throwIfAborted()
    directory = await mkdtemp(join(tmpdir(), 'wework-executor-sample-'))
    await chmod(directory, 0o700)
    signal.throwIfAborted()
    const path = join(directory, 'threads.sample.txt')
    await sampleProcess(pid, path, signal)
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > MAX_REPORT_BYTES)
        throw new Error('Invalid executor sample report')
      return summarizeExecutorSample(await file.readFile({ encoding: 'utf8', signal }))
    } finally {
      await file.close()
    }
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true })
  }
}

/** Start only in failure replay. Neither finish nor cancel waits for the sampler. */
export function startExecutorSample(pid) {
  const startedAtUnixMs = Date.now()
  const validPid = Number.isSafeInteger(pid) && pid > 0
  const metadata = {
    ...(validPid ? { pid } : {}),
    startedAtUnixMs,
    requestedDurationMs: 5000,
    samplingIntervalMs: 1,
  }
  const controller = new AbortController()
  let result
  const unavailable = reason => ({
    status: 'unavailable',
    reason,
    ...metadata,
    finishedAtUnixMs: Date.now(),
  })
  if (process.platform !== 'darwin' || !validPid) result = unavailable('unsupported_sample_target')
  else {
    void collectSample(pid, controller.signal).then(
      summary => {
        if (!result)
          result = { status: 'available', ...metadata, finishedAtUnixMs: Date.now(), ...summary }
      },
      () => {
        if (!result) result = unavailable('sample_failed')
      }
    )
  }
  const stop = reason => {
    if (!result) {
      result = unavailable(reason)
      controller.abort()
    }
    return result
  }
  return { finish: () => stop('sample_incomplete'), cancel: () => stop('sample_cancelled') }
}
