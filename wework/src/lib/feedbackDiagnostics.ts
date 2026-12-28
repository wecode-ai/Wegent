const MAX_NETWORK_EVENTS = 150
const MAX_RUNTIME_ERROR_EVENTS = 100
const MAX_MESSAGE_CHARS = 1024
const MAX_STACK_LINES = 8

export interface NetworkDiagnosticEvent {
  sequence: number
  timestampUnixMs: number
  kind: 'http_error' | 'http_network_error' | 'http_slow' | 'rpc_error'
  method: string
  path: string
  requestId?: string | null
  backendRequestId?: string | null
  status?: number | null
  errorCode?: string | number | null
  elapsedMs?: number | null
  message?: string | null
}

export interface NetworkDiagnosticsSnapshot {
  schemaVersion: 1
  capturedAtUnixMs: number
  droppedEventCount: number
  events: NetworkDiagnosticEvent[]
}

export interface RuntimeErrorDiagnosticEvent {
  sequence: number
  timestampUnixMs: number
  source: 'window.error' | 'unhandledrejection' | 'console.error' | 'error-boundary'
  name?: string | null
  message: string
  stack?: string | null
  route?: string | null
}

export interface RuntimeErrorDiagnosticsSnapshot {
  schemaVersion: 1
  capturedAtUnixMs: number
  droppedEventCount: number
  events: RuntimeErrorDiagnosticEvent[]
}

class BoundedDiagnosticsRing<T> {
  private readonly capacity: number
  private readonly buffer: Array<T | undefined>
  private head = 0
  private count = 0
  private sequence = 0
  private dropped = 0

  constructor(capacity: number) {
    this.capacity = capacity
    this.buffer = new Array<T | undefined>(capacity)
  }

  push(create: (sequence: number) => T): void {
    this.sequence += 1
    const item = create(this.sequence)
    if (this.count < this.capacity) {
      const index = (this.head + this.count) % this.capacity
      this.buffer[index] = item
      this.count += 1
      return
    }
    this.buffer[this.head] = item
    this.head = (this.head + 1) % this.capacity
    this.dropped += 1
  }

  snapshot(): { droppedEventCount: number; events: T[] } | null {
    if (this.count === 0) return null
    const events: T[] = []
    for (let offset = 0; offset < this.count; offset += 1) {
      const item = this.buffer[(this.head + offset) % this.capacity]
      if (item !== undefined) events.push(item)
    }
    return { droppedEventCount: this.dropped, events }
  }

  reset(): void {
    this.buffer.fill(undefined)
    this.head = 0
    this.count = 0
    this.sequence = 0
    this.dropped = 0
  }
}

const networkRing = new BoundedDiagnosticsRing<NetworkDiagnosticEvent>(MAX_NETWORK_EVENTS)
const runtimeErrorRing = new BoundedDiagnosticsRing<RuntimeErrorDiagnosticEvent>(
  MAX_RUNTIME_ERROR_EVENTS
)

let runtimeErrorCaptureInstalled = false
let originalConsoleError: typeof console.error | null = null
let lastConsoleSignature = ''
let lastConsoleAt = 0

export function sanitizeDiagnosticPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return '/'
  try {
    const parsed = new URL(trimmed, 'http://localhost')
    return parsed.pathname || '/'
  } catch {
    const queryStart = trimmed.indexOf('?')
    const hashStart = trimmed.indexOf('#')
    let end = trimmed.length
    if (queryStart >= 0) end = Math.min(end, queryStart)
    if (hashStart >= 0) end = Math.min(end, hashStart)
    return trimmed.slice(0, end) || '/'
  }
}

const MAX_LEADING_WHITESPACE_SCAN = 4096

function truncateDiagnosticText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars)}…`
}

function boundedTrim(value: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  let start = 0
  const scanLimit = Math.min(value.length, MAX_LEADING_WHITESPACE_SCAN)
  while (start < scanLimit && /\s/.test(value[start] ?? '')) {
    start += 1
  }
  const remainingLength = value.length - start
  if (remainingLength <= maxChars) {
    return value.slice(start).trimEnd()
  }
  const candidate = value.slice(start, start + maxChars + 1)
  const trimmedEnd = candidate.trimEnd()
  if (trimmedEnd.length > maxChars) {
    return `${trimmedEnd.slice(0, maxChars)}…`
  }
  const tailScanEnd = Math.min(value.length, start + maxChars + 1 + MAX_LEADING_WHITESPACE_SCAN)
  for (let idx = start + maxChars + 1; idx < tailScanEnd; idx += 1) {
    if (!/\s/.test(value[idx] ?? '')) {
      return `${trimmedEnd}…`
    }
  }
  if (tailScanEnd < value.length) {
    return `${trimmedEnd}…`
  }
  return trimmedEnd
}

function formatDiagnosticStack(stack: unknown): string | null {
  if (typeof stack !== 'string' || !stack.trim()) return null
  const lines = stack
    .split(/\r?\n/)
    .map(line => line.trimEnd())
    .filter(Boolean)
    .slice(0, MAX_STACK_LINES)
  return lines.length > 0 ? truncateDiagnosticText(lines.join('\n'), MAX_MESSAGE_CHARS) : null
}

function currentRoutePath(): string | null {
  if (typeof window === 'undefined' || !window.location) return null
  return sanitizeDiagnosticPath(window.location.pathname || '/')
}

export function recordNetworkDiagnostic(
  input: Omit<NetworkDiagnosticEvent, 'sequence' | 'timestampUnixMs'>
): void {
  networkRing.push(sequence => ({
    sequence,
    timestampUnixMs: Date.now(),
    kind: input.kind,
    method: input.method,
    path: sanitizeDiagnosticPath(input.path),
    ...(input.requestId ? { requestId: input.requestId } : {}),
    ...(input.backendRequestId ? { backendRequestId: input.backendRequestId } : {}),
    ...(input.status != null ? { status: input.status } : {}),
    ...(input.errorCode != null ? { errorCode: input.errorCode } : {}),
    ...(input.elapsedMs != null ? { elapsedMs: Math.round(input.elapsedMs) } : {}),
    ...(input.message ? { message: truncateDiagnosticText(input.message, 256) } : {}),
  }))
}

export function recordRuntimeErrorDiagnostic(
  source: RuntimeErrorDiagnosticEvent['source'],
  errorOrMessage: unknown
): void {
  let name: string | null = null
  let message: string
  let stack: string | null = null
  if (errorOrMessage instanceof Error) {
    name = errorOrMessage.name || 'Error'
    message = errorOrMessage.message || name
    stack = formatDiagnosticStack(errorOrMessage.stack)
  } else if (typeof errorOrMessage === 'string') {
    message = errorOrMessage
  } else if (errorOrMessage && typeof errorOrMessage === 'object') {
    const record = errorOrMessage as Record<string, unknown>
    name = typeof record.name === 'string' ? record.name : null
    message =
      typeof record.message === 'string'
        ? record.message
        : safeSerializeDiagnosticValue(errorOrMessage)
    stack = formatDiagnosticStack(record.stack)
  } else {
    message = String(errorOrMessage)
  }
  const normalizedName = name ? boundedTrim(name, 128) || null : null
  const normalized = boundedTrim(message, MAX_MESSAGE_CHARS) || 'Unknown runtime error'
  runtimeErrorRing.push(sequence => ({
    sequence,
    timestampUnixMs: Date.now(),
    source,
    ...(normalizedName ? { name: normalizedName } : {}),
    message: normalized,
    ...(stack ? { stack } : {}),
    route: currentRoutePath(),
  }))
}

const MAX_SERIALIZE_DEPTH = 3
const MAX_SERIALIZE_KEYS = 32

function safeSerializeDiagnosticValue(value: unknown, maxChars = MAX_MESSAGE_CHARS): string {
  const seen = new WeakSet<object>()
  const parts: string[] = []
  let charBudget = Math.max(0, maxChars)

  const append = (chunk: string): boolean => {
    if (charBudget <= 0) return false
    if (chunk.length > charBudget) {
      parts.push(chunk.slice(0, charBudget), '…')
      charBudget = 0
      return false
    }
    parts.push(chunk)
    charBudget -= chunk.length
    return true
  }

  const walk = (item: unknown, depth: number): boolean => {
    if (charBudget <= 0) return false
    if (item === null) return append('null')
    if (typeof item === 'string') return append(JSON.stringify(truncateDiagnosticText(item, 256)))
    if (typeof item === 'number' || typeof item === 'boolean') return append(String(item))
    if (typeof item === 'undefined') return append('undefined')
    if (typeof item !== 'object') return append(String(item))
    if (seen.has(item)) return append('[Circular]')
    if (depth >= MAX_SERIALIZE_DEPTH) return append(Array.isArray(item) ? '[Array]' : '[Object]')
    seen.add(item)
    if (Array.isArray(item)) {
      if (!append('[')) return false
      const limit = Math.min(item.length, MAX_SERIALIZE_KEYS)
      for (let i = 0; i < limit; i += 1) {
        if (i > 0 && !append(',')) return false
        if (!walk(item[i], depth + 1)) return false
      }
      if (item.length > limit && !append(',…')) return false
      return append(']')
    }
    if (!append('{')) return false
    let count = 0
    for (const key in item) {
      if (!Object.prototype.hasOwnProperty.call(item, key)) continue
      if (count >= MAX_SERIALIZE_KEYS) {
        if (!append(',…')) return false
        break
      }
      if (count > 0 && !append(',')) return false
      if (!append(`${JSON.stringify(key)}:`)) return false
      if (!walk((item as Record<string, unknown>)[key], depth + 1)) return false
      count += 1
    }
    return append('}')
  }

  try {
    walk(value, 0)
    return parts.join('')
  } catch {
    return Object.prototype.toString.call(value)
  }
}

function formatConsoleArgs(args: unknown[]): string {
  const parts: string[] = []
  let remaining = MAX_MESSAGE_CHARS
  for (const arg of args) {
    if (remaining <= 0) break
    const separator = parts.length > 0 ? 1 : 0
    const sliceBudget = remaining - separator
    if (sliceBudget <= 0) break
    let chunk: string
    if (typeof arg === 'string') {
      chunk = arg.length > sliceBudget ? truncateDiagnosticText(arg, sliceBudget) : arg
    } else if (arg instanceof Error) {
      const boundedName = boundedTrim(arg.name || 'Error', Math.min(128, sliceBudget))
      const prefix = `${boundedName}: `
      const messageBudget = Math.max(0, sliceBudget - prefix.length)
      const message = messageBudget > 0 ? boundedTrim(arg.message, messageBudget) : ''
      chunk = message ? `${prefix}${message}` : boundedName
    } else if (arg && typeof arg === 'object') {
      chunk = safeSerializeDiagnosticValue(arg, sliceBudget)
    } else {
      const text = String(arg)
      chunk = text.length > sliceBudget ? truncateDiagnosticText(text, sliceBudget) : text
    }
    parts.push(chunk)
    remaining -= separator + chunk.length
  }
  return truncateDiagnosticText(parts.join(' '), MAX_MESSAGE_CHARS)
}

export function installRuntimeErrorDiagnosticsCapture(): void {
  if (runtimeErrorCaptureInstalled || typeof window === 'undefined') return
  runtimeErrorCaptureInstalled = true

  window.addEventListener('error', event => {
    recordRuntimeErrorDiagnostic('window.error', event.error ?? event.message)
  })

  window.addEventListener('unhandledrejection', event => {
    recordRuntimeErrorDiagnostic('unhandledrejection', event.reason)
  })

  if (!originalConsoleError) {
    originalConsoleError = console.error.bind(console)
    console.error = (...args: unknown[]) => {
      try {
        const summary = formatConsoleArgs(args)
        const now = Date.now()
        if (summary && (summary !== lastConsoleSignature || now - lastConsoleAt > 2000)) {
          lastConsoleSignature = summary
          lastConsoleAt = now
          const firstError = args.find(arg => arg instanceof Error)
          if (firstError instanceof Error) {
            recordRuntimeErrorDiagnostic('console.error', {
              name: firstError.name,
              message: summary,
              stack: firstError.stack,
            })
          } else {
            recordRuntimeErrorDiagnostic('console.error', summary)
          }
        }
      } catch {
        // Never interfere with normal console logging.
      }
      originalConsoleError?.(...args)
    }
  }
}

export function getNetworkDiagnosticsSnapshot(): NetworkDiagnosticsSnapshot | null {
  const result = networkRing.snapshot()
  if (!result) return null
  return {
    schemaVersion: 1,
    capturedAtUnixMs: Date.now(),
    droppedEventCount: result.droppedEventCount,
    events: result.events,
  }
}

export function getRuntimeErrorDiagnosticsSnapshot(): RuntimeErrorDiagnosticsSnapshot | null {
  const result = runtimeErrorRing.snapshot()
  if (!result) return null
  return {
    schemaVersion: 1,
    capturedAtUnixMs: Date.now(),
    droppedEventCount: result.droppedEventCount,
    events: result.events,
  }
}

export function resetFeedbackDiagnosticsForTests(): void {
  networkRing.reset()
  runtimeErrorRing.reset()
  lastConsoleSignature = ''
  lastConsoleAt = 0
}
