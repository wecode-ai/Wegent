import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { chmod, mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MAX_REPORT_BYTES = 4 * 1024 * 1024
const SAFE_ERROR_CODES = new Set([
  'EACCES',
  'EPERM',
  'ENOENT',
  'ENOTDIR',
  'EIO',
  'EMFILE',
  'ENFILE',
  'ENOMEM',
  'ENOSPC',
  'EBUSY',
  'ELOOP',
  'ABORT_ERR',
  'ETIMEDOUT',
  'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
])
const SAFE_SIGNALS = new Set([
  'SIGHUP',
  'SIGINT',
  'SIGTERM',
  'SIGKILL',
  'SIGABRT',
  'SIGSEGV',
  'SIGBUS',
])

function recordError(progress, error, field = 'errorCode') {
  if (error === null || error === undefined || progress[field] !== undefined) return
  progress[field] = SAFE_ERROR_CODES.has(error.code) ? error.code : 'UNKNOWN'
}

async function runCleanup(progress, operation) {
  try {
    await operation()
  } catch (error) {
    progress.cleanupFailure = true
    recordError(progress, error, 'cleanupErrorCode')
    throw error
  }
}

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
    const thread = /^\s*(\d+)\s+Thread_\d+(?::|\s|$)/.exec(line)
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

async function sampleProcess(pid, path, signal, progress) {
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
        recordError(progress, error)
      }
    )
    child.on('error', error => {
      failed = true
      recordError(progress, error)
    })
    // Abort errors may precede close; keep cleanup behind actual process termination.
    child.once('close', (code, childSignal) => {
      progress.childExitCode = Number.isSafeInteger(code) ? code : null
      progress.childSignal = SAFE_SIGNALS.has(childSignal) ? childSignal : null
      resolve(code)
    })
  })
  signal.throwIfAborted()
  if (failed || exitCode !== 0) throw new Error('Executor sampling unavailable')
}

async function collectSample(pid, signal, progress) {
  let directory
  try {
    signal.throwIfAborted()
    directory = await mkdtemp(join(tmpdir(), 'wework-executor-sample-'))
    await chmod(directory, 0o700)
    signal.throwIfAborted()
    const path = join(directory, 'threads.sample.txt')
    progress.stage = 'sample'
    await sampleProcess(pid, path, signal, progress)
    progress.stage = 'open'
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      progress.stage = 'size'
      const stat = await file.stat()
      if (Number.isSafeInteger(stat.size) && stat.size >= 0) progress.fileBytes = stat.size
      if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size > MAX_REPORT_BYTES)
        throw new Error('Invalid executor sample report')
      progress.stage = 'read'
      const report = await file.readFile({ encoding: 'utf8', signal })
      progress.stage = 'parse'
      const summary = summarizeExecutorSample(report)
      progress.pipelineSucceeded = true
      return summary
    } catch (error) {
      recordError(progress, error)
      throw error
    } finally {
      await runCleanup(progress, () => file.close())
    }
  } catch (error) {
    if (!progress.cleanupFailure) recordError(progress, error)
    throw error
  } finally {
    if (directory) await runCleanup(progress, () => rm(directory, { recursive: true, force: true }))
    progress.cleanupCompleted = true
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
  const progress = {
    stage: 'prepare',
    pipelineSucceeded: false,
    cleanupFailure: false,
    cleanupCompleted: false,
  }
  let result
  const unavailable = reason => ({
    status: 'unavailable',
    reason,
    ...metadata,
    ...progress,
    finishedAtUnixMs: Date.now(),
  })
  if (process.platform !== 'darwin' || !validPid) result = unavailable('unsupported_sample_target')
  else {
    void collectSample(pid, controller.signal, progress).then(
      summary => {
        if (!result)
          result = {
            status: 'available',
            ...metadata,
            ...progress,
            finishedAtUnixMs: Date.now(),
            ...summary,
          }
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
