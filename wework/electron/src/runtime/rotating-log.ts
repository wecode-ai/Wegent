import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { redactSecrets } from './log-redaction.js'

export interface RotatingLogOptions {
  path: string
  maxBytes?: number
  maxEntryBytes?: number
  retainedFiles?: number
  flushIntervalMs?: number
  maxBatchBytes?: number
}

export const HIGH_VOLUME_LOG_FLUSH_INTERVAL_MS = 10_000

export function runtimeLogFlushIntervalMs(environment: NodeJS.ProcessEnv = process.env): number {
  return environment.WEWORK_LIVE_LOGS === '1' ? 0 : HIGH_VOLUME_LOG_FLUSH_INTERVAL_MS
}

const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024
const DEFAULT_MAX_BATCH_BYTES = 64 * 1024
const TRUNCATION_MARKER = '… [truncated]'

interface LogBatch {
  lines: string[]
  bytes: number
  done: Promise<void>
  release: () => void
}

export class RotatingLog {
  private static readonly active = new Set<RotatingLog>()

  // Snapshot active writers only. A failed log must not block collection of the others.
  static async flushForDiagnostics(): Promise<void> {
    await Promise.allSettled(Array.from(this.active, log => log.flush()))
  }

  private readonly maxBytes: number
  private readonly maxEntryBytes: number
  private readonly retainedFiles: number
  private readonly flushIntervalMs: number
  private readonly maxBatchBytes: number
  private size = 0
  private initialized = false
  private pending: LogBatch | null = null
  private flushTimer: NodeJS.Timeout | null = null
  private queue = Promise.resolve()

  constructor(private readonly options: RotatingLogOptions) {
    this.maxBytes = options.maxBytes ?? 5 * 1024 * 1024
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
    this.retainedFiles = options.retainedFiles ?? 3
    this.flushIntervalMs = options.flushIntervalMs ?? 0
    this.maxBatchBytes = Math.max(
      1,
      Math.min(
        options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES,
        Math.max(1, Math.floor(this.maxBytes / 2))
      )
    )
    if (this.maxEntryBytes < 64) {
      throw new Error('maxEntryBytes must be at least 64 bytes')
    }
  }

  write(
    source: 'stdout' | 'stderr' | 'supervisor',
    value: string,
    options: { immediate?: boolean } = {}
  ): Promise<void> {
    const line = formatLogLine(source, value, this.maxEntryBytes)
    const batch = (this.pending ??= this.startBatch())
    batch.lines.push(line)
    batch.bytes += Buffer.byteLength(line)
    if (options.immediate || this.flushIntervalMs <= 0 || batch.bytes >= this.maxBatchBytes) {
      this.releaseBatch()
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.releaseBatch(), this.flushIntervalMs)
    }
    return batch.done
  }

  writeBackground(source: 'stdout' | 'stderr' | 'supervisor', value: string): void {
    const first = !this.pending
    const done = this.write(source, value, { immediate: source === 'supervisor' })
    if (first) {
      void done.catch(error => {
        console.error('[runtime] Failed to write log', {
          file: basename(this.options.path),
          errorCode: (error as NodeJS.ErrnoException)?.code,
        })
      })
    }
  }

  flush(): Promise<void> {
    this.releaseBatch()
    return this.queue
  }

  private releaseBatch(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    this.pending?.release()
    this.pending = null
  }

  private startBatch(): LogBatch {
    let release!: () => void
    const ready = new Promise<void>(resolve => {
      release = resolve
    })
    // A failed batch rejects its own writers without blocking subsequent batches.
    const done = this.queue
      .catch(() => {
        this.initialized = false
      })
      .then(async () => {
        await ready
        await this.initialize()
        if (this.size > 0 && this.size + batch.bytes > this.maxBytes) await this.rotate()
        await appendFile(this.options.path, batch.lines.join(''), { encoding: 'utf8', mode: 0o600 })
        this.size += batch.bytes
      })
    const batch: LogBatch = { lines: [], bytes: 0, done, release }
    if (this.flushIntervalMs > 0) {
      RotatingLog.active.add(this)
      const retire = () => {
        if (this.queue === done) RotatingLog.active.delete(this)
      }
      void done.then(retire, retire)
    }
    this.queue = done
    return batch
  }

  private async initialize(): Promise<void> {
    if (this.initialized) return
    await mkdir(dirname(this.options.path), { recursive: true, mode: 0o700 })
    try {
      this.size = (await stat(this.options.path)).size
    } catch {
      this.size = 0
    }
    this.initialized = true
  }

  private async rotate(): Promise<void> {
    for (let index = this.retainedFiles; index >= 1; index -= 1) {
      const source = index === 1 ? this.options.path : `${this.options.path}.${index - 1}`
      const destination = `${this.options.path}.${index}`
      if (index === this.retainedFiles) {
        await unlink(destination).catch(ignoreMissing)
      }
      await rename(source, destination).catch(ignoreMissing)
    }
    this.size = 0
  }
}

function formatLogLine(
  source: 'stdout' | 'stderr' | 'supervisor',
  value: string,
  maxEntryBytes: number
): string {
  const prefix = `${new Date().toISOString()} [${source}] `
  // Redact full entries first when reasonably sized; for multi-MB bursts, slice on a
  // newline boundary when possible and rely on redactSecrets' unclosed-quote matching so
  // partial credentials can never leak through pre-truncation.
  const preTruncateLimit = Math.max(maxEntryBytes * 2, 512 * 1024)
  let preTruncated = false
  let boundedInput = value
  if (value.length > preTruncateLimit) {
    preTruncated = true
    const windowSlice = value.slice(0, preTruncateLimit)
    const lastNewline = windowSlice.lastIndexOf('\n')
    boundedInput = lastNewline >= maxEntryBytes ? windowSlice.slice(0, lastNewline) : windowSlice
  }
  const content = redactSecrets(boundedInput).trimEnd()
  const line = `${prefix}${content}\n`
  if (!preTruncated && Buffer.byteLength(line) <= maxEntryBytes) return line

  const suffix = `${TRUNCATION_MARKER}\n`
  const contentBudget = maxEntryBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix)
  return `${prefix}${truncateUtf8(content, Math.max(0, contentBudget))}${suffix}`
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes === 0) return ''
  const bytes = Buffer.from(value)
  if (bytes.length <= maxBytes) return value
  let end = maxBytes
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

export { redactSecrets as redactLog } from './log-redaction.js'

function ignoreMissing(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}
