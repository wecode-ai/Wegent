import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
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

/**
 * E2E scenarios read Executor logs directly and must observe individual entries
 * without waiting for the production batch window.
 */
export function runtimeLogFlushIntervalMs(environment: NodeJS.ProcessEnv = process.env): number {
  return environment.WEWORK_E2E_CONTROL_URL?.trim() ? 0 : HIGH_VOLUME_LOG_FLUSH_INTERVAL_MS
}

const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024
const DEFAULT_MAX_BATCH_BYTES = 64 * 1024
const TRUNCATION_MARKER = '… [truncated]'

interface PendingWrite {
  resolve: () => void
  reject: (error: unknown) => void
}

export class RotatingLog {
  private readonly maxBytes: number
  private readonly maxEntryBytes: number
  private readonly retainedFiles: number
  private readonly flushIntervalMs: number
  private readonly maxBatchBytes: number
  private size = 0
  private initialized = false
  private pendingLines: string[] = []
  private pendingBytes = 0
  private pendingWrites: PendingWrite[] = []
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
    const bytes = Buffer.byteLength(line)
    return new Promise<void>((resolve, reject) => {
      this.pendingLines.push(line)
      this.pendingBytes += bytes
      this.pendingWrites.push({ resolve, reject })
      if (
        options.immediate === true ||
        this.flushIntervalMs <= 0 ||
        this.pendingBytes >= this.maxBatchBytes
      ) {
        this.flushPending()
      } else if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null
          this.flushPending()
        }, this.flushIntervalMs)
      }
    })
  }

  flush(): Promise<void> {
    this.flushPending()
    return this.queue
  }

  private flushPending(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.pendingLines.length === 0) return
    const data = this.pendingLines.join('')
    const bytes = this.pendingBytes
    const writes = this.pendingWrites
    this.pendingLines = []
    this.pendingBytes = 0
    this.pendingWrites = []
    const operation = this.queue.then(async () => {
      await this.initialize()
      if (this.size > 0 && this.size + bytes > this.maxBytes) await this.rotate()
      await appendFile(this.options.path, data, { encoding: 'utf8', mode: 0o600 })
      this.size += bytes
    })
    this.queue = operation
    void operation.then(
      () => writes.forEach(write => write.resolve()),
      error => writes.forEach(write => write.reject(error))
    )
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
