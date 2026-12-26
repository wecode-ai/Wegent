export const TRANSCRIPT_CHUNK_BYTES = 360 * 1024
export const TRANSCRIPT_BASE64_CHARS = 4 * Math.ceil(TRANSCRIPT_CHUNK_BYTES / 3)
export const TRANSCRIPT_TIMEOUT_MS = 15_000
// Socket.IO cannot report partial ACKs. Budget one full base64 frame at 128 kbps
// in addition to the executor's processing deadline.
export const TRANSCRIPT_FRAME_MS = Math.ceil((TRANSCRIPT_BASE64_CHARS * 8) / 128_000) * 1000
export const TRANSCRIPT_ACK_TIMEOUT_MS = TRANSCRIPT_TIMEOUT_MS + TRANSCRIPT_FRAME_MS

/** One decoder per snapshot. Each push returns the compressed byte count.
 * The decoder must verify gzip before exposing the complete packed JSON. */
export interface RuntimeTranscriptDecoder {
  push(payload: string, final: boolean): number | Promise<number>
  finish(): unknown
  release(): void
}

type RequestChunk = (
  query: Record<string, unknown>,
  signal?: AbortSignal,
  concurrent?: boolean
) => Promise<unknown>
interface ReadOptions {
  createDecoder?: () => RuntimeTranscriptDecoder
  signal?: AbortSignal
  readAhead?: boolean
}

interface Packet {
  snapshotId: string
  totalBytes: number
  offset: number
  end: number
  payload: string
}

/** Version 2 is opt-in. Old runtimes ignore the request field and return their
 * original transcript; old clients never receive a transfer envelope. */
export async function readRuntimeTranscript<T>(
  params: Record<string, unknown>,
  request: RequestChunk,
  { createDecoder, signal, readAhead = true }: ReadOptions = {}
): Promise<T> {
  signal?.throwIfAborted()
  const query = { ...params, transcriptProtocolVersion: 2 }
  const response = await (signal ? request(query, signal) : request(query))
  signal?.throwIfAborted()
  checkFailure(response)
  if (!isRecord(response)) throw invalidTransfer()
  if (response.transcriptProtocolVersion === undefined) return response as T
  if (response.transcriptProtocolVersion !== 2) throw new Error('Unsupported transcript protocol')

  const first = parsePacket(response, 0)
  const decoder = createDecoder ? createDecoder() : createBrowserDecoder(signal)
  try {
    await pushPacket(first, decoder)
    if (first.end < first.totalBytes) {
      await readRemaining(first, decoder, request, query, readAhead, signal)
    }
    signal?.throwIfAborted()
    const packed = await decoder.finish()
    signal?.throwIfAborted()
    return unpackTranscript(packed) as T
  } finally {
    decoder.release()
  }
}

export async function readRuntimeTaskList<T>(
  params: Record<string, unknown>,
  request: (params: Record<string, unknown>) => Promise<unknown>,
  signal?: AbortSignal,
  release?: (page: unknown) => void
): Promise<T> {
  signal?.throwIfAborted()
  const query = { ...params, taskListProtocolVersion: 1 }
  const response = await request(query)
  try {
    signal?.throwIfAborted()
    if (!isRecord(response) || response.taskListProtocolVersion === undefined) return response as T
    // Task lists have a sequential cursor. Only transcript snapshots support read-ahead.
    const decoder = createBrowserDecoder(signal, 64 * 1024 * 1024)
    try {
      const first = parsePacket(response, 0, undefined, 'taskList')
      let packet = first
      for (;;) {
        await pushPacket(packet, decoder)
        signal?.throwIfAborted()
        if (packet.end === first.totalBytes) break
        const taskListTransfer = { snapshotId: first.snapshotId, offset: packet.end }
        const page = await request({ ...query, taskListTransfer })
        signal?.throwIfAborted()
        packet = parsePacket(page, packet.end, first, 'taskList')
      }
      const result = await decoder.finish()
      if (!isRecord(result) || result.success !== true || !Array.isArray(result.workspaces))
        throw invalidTaskList()
      return result as T
    } finally {
      decoder.release()
    }
  } catch (error) {
    release?.(response)
    throw error
  }
}

function invalidTaskList(): Error {
  return new Error('Invalid or incomplete cloud task list transfer')
}

function parsePacket(
  response: unknown,
  offset: number,
  snapshot?: Packet,
  kind: 'transcript' | 'taskList' = 'transcript'
): Packet {
  const list = kind === 'taskList'
  const invalid = list ? invalidTaskList : invalidTransfer
  checkFailure(response)
  if (!isRecord(response) ||
    (list ? response.taskListProtocolVersion !== 1 : response.transcriptProtocolVersion !== 2))
    throw invalid()
  const transfer = response.transfer
  if (!isRecord(transfer) || transfer.encoding !== 'gzip+base64+json') throw invalid()
  const { snapshotId, totalBytes, nextOffset, payload } = transfer
  if (
    typeof snapshotId !== 'string' ||
    !(list ? /^[a-f0-9]{32}$/ : /^[a-f0-9]{64}$/).test(snapshotId) ||
    typeof totalBytes !== 'number' ||
    !Number.isSafeInteger(totalBytes) ||
    (list && totalBytes > 32 * 1024 * 1024) ||
    (snapshot && (snapshotId !== snapshot.snapshotId || totalBytes !== snapshot.totalBytes)) ||
    transfer.offset !== offset ||
    typeof payload !== 'string' ||
    !payload.length ||
    payload.length > TRANSCRIPT_BASE64_CHARS
  )
    throw invalid()
  const end = nextOffset === null ? totalBytes : nextOffset
  if (
    typeof end !== 'number' ||
    !Number.isSafeInteger(end) ||
    end <= offset ||
    end - offset > TRANSCRIPT_CHUNK_BYTES ||
    (list && nextOffset !== null && end - offset !== TRANSCRIPT_CHUNK_BYTES) ||
    (nextOffset !== null && end >= totalBytes)
  )
    throw invalid()
  return { snapshotId, totalBytes, offset, end, payload }
}

async function pushPacket(packet: Packet, decoder: RuntimeTranscriptDecoder) {
  const count = await decoder.push(packet.payload, packet.end === packet.totalBytes)
  if (packet.end - packet.offset !== count) throw invalidTransfer()
}

// Only the fixed-size v2 snapshot protocol supports predicting the next offset.
// Keep one successor in flight, and never feed out-of-order bytes to gzip.
async function readRemaining(
  first: Packet,
  decoder: RuntimeTranscriptDecoder,
  request: RequestChunk,
  query: Record<string, unknown>,
  readAhead: boolean,
  caller?: AbortSignal
) {
  const { snapshotId, totalBytes } = first
  const parallel =
    readAhead && first.end === TRANSCRIPT_CHUNK_BYTES && totalBytes > 2 * TRANSCRIPT_CHUNK_BYTES
  const stop = parallel ? new AbortController() : undefined
  const signal = stop && caller ? AbortSignal.any([stop.signal, caller]) : (stop?.signal ?? caller)
  async function load(offset: number) {
    try {
      signal?.throwIfAborted()
      const params = { ...query, transcriptTransfer: { snapshotId, offset } }
      const response = await (signal ? request(params, signal, parallel) : request(params))
      const packet = parsePacket(response, offset, first)
      if (parallel && packet.end !== Math.min(offset + TRANSCRIPT_CHUNK_BYTES, totalBytes))
        throw invalidTransfer()
      return packet
    } catch (error) {
      // A later response may fail first. Cancel its sibling and observe both rejections.
      if (!stop) throw error
      stop.abort(error)
      return null
    }
  }
  let offset = first.end
  let ahead: ReturnType<typeof load> | undefined
  try {
    while (offset < totalBytes) {
      signal?.throwIfAborted()
      const current = ahead ?? load(offset)
      const next = offset + TRANSCRIPT_CHUNK_BYTES
      ahead = parallel && next < totalBytes ? load(next) : undefined
      const packet = await current
      signal?.throwIfAborted()
      if (!packet) throw invalidTransfer()
      await pushPacket(packet, decoder)
      offset = packet.end
    }
  } finally {
    if (ahead) stop?.abort()
  }
}

export function decodeBase64Chunk(
  value: string,
  target?: Uint8Array<ArrayBuffer>
): Uint8Array<ArrayBuffer> {
  if (target && 'setFromBase64' in target && typeof target.setFromBase64 === 'function') {
    const { read, written } = target.setFromBase64(value)
    if (read !== value.length) throw invalidTransfer()
    return target.subarray(0, written)
  }
  if ('fromBase64' in Uint8Array && typeof Uint8Array.fromBase64 === 'function')
    return Uint8Array.fromBase64(value)
  const decoded = atob(value)
  const bytes = new Uint8Array(decoded.length)
  for (let index = 0; index < decoded.length; index += 1) {
    bytes[index] = decoded.charCodeAt(index)
  }
  return bytes
}

// Highly compressible transcripts can inflate to hundreds of MiB from one
// packet. Limit the output queued by any single synchronous gzip write.
const GZIP_WRITE_BYTES = 16 * 1024
const DECODE_SLICE_MS = 12

function createBrowserDecoder(signal?: AbortSignal, maxBytes?: number): RuntimeTranscriptDecoder {
  const gzip = new DecompressionStream('gzip')
  const writer = gzip.writable.getWriter()
  // Observe failures even if a cancelled transfer never calls finish().
  const result = readJson(gzip.readable, signal, maxBytes).then(
    value => ({ value }),
    (error: unknown) => ({ error })
  )
  let scratch: Uint8Array<ArrayBuffer> | undefined
  let closed = false
  return {
    async push(payload, final) {
      signal?.throwIfAborted()
      // Reuse one destination across packets. Each write completes before
      // the next packet can overwrite it. Single-packet reads need no pool.
      if (!final && !scratch && 'setFromBase64' in Uint8Array.prototype) {
        scratch = new Uint8Array(TRANSCRIPT_CHUNK_BYTES)
      }
      const bytes = decodeBase64Chunk(payload, scratch)
      let started = performance.now()
      for (let offset = 0; offset < bytes.length; offset += GZIP_WRITE_BYTES) {
        if (offset && performance.now() - started >= DECODE_SLICE_MS) {
          await yieldToRenderer()
          started = performance.now()
        }
        signal?.throwIfAborted()
        await writer.write(bytes.subarray(offset, offset + GZIP_WRITE_BYTES))
      }
      return bytes.byteLength
    },
    async finish() {
      await writer.close()
      closed = true
      const decoded = await result
      signal?.throwIfAborted()
      if ('error' in decoded) throw decoded.error
      return decoded.value
    },
    release() {
      if (!closed) void writer.abort().catch(() => undefined)
    },
  }
}

function yieldToRenderer() {
  const { scheduler } = globalThis as typeof globalThis & {
    scheduler?: { yield?: () => Promise<void> }
  }
  return scheduler?.yield?.()
}

// The legacy RPC envelope may also contain a single large history page.
export async function decodeBrowserGzipJson(
  payload: string,
  signal?: AbortSignal
): Promise<unknown> {
  const decoder = createBrowserDecoder(signal)
  try {
    await decoder.push(payload, true)
    return await decoder.finish()
  } finally {
    decoder.release()
  }
}

async function readJson(stream: ReadableStream<Uint8Array>, signal?: AbortSignal, maxBytes?: number) {
  let decodedBytes = 0
  const reader = stream.getReader()
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  const prefix: Uint8Array[] = []
  let json: PackedTranscriptJson | undefined
  try {
    for (;;) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      decodedBytes += value.byteLength
      if (maxBytes !== undefined && decodedBytes > maxBytes) throw invalidTaskList()
      if (!json) {
        if (!hasLongLiteral(value)) {
          prefix.push(value)
          continue
        }
        // V8 retains concatenations as segments. An eager join would widen
        // an entire ASCII output for a single non-ASCII character at its end.
        json = new PackedTranscriptJson(parts => parts.reduce((text, part) => text + part, ''))
        for (const block of prefix) json.push(utf8.decode(block, { stream: true }))
        prefix.length = 0
      }
      const text = utf8.decode(value, { stream: true })
      json.push(text, !/["\\\x00-\x1f]/.test(text))
    }
    if (!json) return parseDenseJson(prefix, utf8)
    json.push(utf8.decode())
    return json.finish()
  } catch (error) {
    // A malformed literal can fail before gzip finishes. Unblock the writer.
    void reader.cancel(error).catch(() => undefined)
    throw error
  } finally {
    reader.releaseLock()
  }
}

// Keep compact records in the native parser. Use the same strict UTF-8
// decoder for both shapes so corrupt bytes cannot become replacement text.
function parseDenseJson(blocks: Uint8Array[], utf8: TextDecoder): unknown {
  if (blocks.length === 1) return JSON.parse(utf8.decode(blocks[0]))
  const bytes = new Uint8Array(blocks.reduce((size, block) => size + block.byteLength, 0))
  let offset = 0
  for (const block of blocks) {
    bytes.set(block, offset)
    offset += block.byteLength
  }
  blocks.length = 0
  const text = utf8.decode(bytes)
  // Only this temporary contiguous copy is ours. Release it before the
  // native parser allocates the object tree, without detaching stream buffers.
  if ('transfer' in bytes.buffer && typeof bytes.buffer.transfer === 'function') {
    bytes.buffer.transfer(0)
  }
  return JSON.parse(text)
}

// Half the executor's 1 KiB interning threshold. A window without an
// unescaped quote is a hint, never an assumption about JSON boundaries.
const LITERAL_WINDOW = 512
function hasLongLiteral(bytes: Uint8Array): boolean {
  const quote = 0x22
  for (let start = 0; start + LITERAL_WINDOW <= bytes.length; start += LITERAL_WINDOW) {
    let end = bytes.indexOf(quote, start)
    while (end >= 0 && end < start + LITERAL_WINDOW && isByteEscaped(bytes, end)) {
      end = bytes.indexOf(quote, end + 1)
    }
    if (end === -1 || end >= start + LITERAL_WINDOW) return true
  }
  return false
}

// Extract only long string values. Keep object keys and short fields
// in the original JSON. An input starting with the reserved NUL escape is also
// extracted, so even a literal marker in tool output round-trips unchanged.
const INDEX_PREFIX = '\\u0000'

export class PackedTranscriptJson {
  private readonly structure: string[] = []
  private readonly strings: string[] = []
  private readonly literal: string[] = []
  private readonly joinLiteral: (parts: string[]) => string
  private readonly containers: string[] = []
  private valueExpected = true
  private inString = false
  private shortPrefix = ''
  private pendingEscape = ''
  private firstBlock?: string

  constructor(joinLiteral: (parts: string[]) => string = parts => parts.join('')) {
    this.joinLiteral = joinLiteral
  }

  push(block: string, plain = false): void {
    if (!block) return
    if (this.firstBlock === undefined) {
      this.firstBlock = block
      return
    }
    if (this.firstBlock) {
      this.consume(this.firstBlock)
      this.firstBlock = ''
    }
    // Once extraction has started, plain blocks need no further scanning.
    if (plain && this.literal.length && !this.pendingEscape) {
      this.literal.push(block)
    } else this.consume(block)
  }

  private consume(block: string): void {
    // Keep at most five characters for an incomplete escape such as \u123.
    let text = this.pendingEscape + block
    this.pendingEscape = ''
    const tail = /\\(?:u[\da-fA-F]{0,3})?$/.exec(text.slice(-5))?.[0]
    if (tail && !isEscaped(text, text.length - tail.length)) {
      this.pendingEscape = tail
      text = text.slice(0, -tail.length)
    }
    if (
      this.inString &&
      this.valueExpected &&
      !this.shortPrefix &&
      this.consumeEscapedBlock(text)
    ) {
      return
    }
    let start = 0
    let position = 0
    while (position < text.length) {
      if (!this.inString) {
        const token = text[position++]
        if (token !== '"') {
          this.delimiter(token)
          continue
        }
      }
      const end = stringEnd(text, position)
      const complete = end < text.length
      if (
        this.valueExpected &&
        (this.inString ||
          !complete ||
          end - position >= LITERAL_WINDOW ||
          text.startsWith(INDEX_PREFIX, position))
      ) {
        if (!this.inString) this.structure.push(text.slice(start, position))
        this.appendLiteral(text.slice(position, end), complete)
        start = end
      }
      this.inString = !complete
      position = end + 1
    }
    if (start < text.length) this.structure.push(text.slice(start))
  }

  // A successful parse proves that every quote in the block was escaped.
  // At a real boundary the scanner must locate the end of the value and
  // process the following fields. Invalid escapes still fail there.
  private consumeEscapedBlock(text: string): boolean {
    // Only speculate when both ends show frequent escaping. Sparse quotes
    // and obvious field boundaries are cheaper to scan directly.
    if (text.length < 2 * LITERAL_WINDOW) return false
    const first = text.indexOf('"')
    if (first < 0 || first >= LITERAL_WINDOW || !isEscaped(text, first)) return false
    const tail = text.slice(-LITERAL_WINDOW)
    const last = tail.lastIndexOf('"')
    if (last < 0 || !isEscaped(tail, last)) return false
    try {
      this.literal.push(JSON.parse('"' + text + '"'))
      return true
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      return false
    }
  }

  private appendLiteral(part: string, complete: boolean): void {
    // A block boundary alone should not turn a short field into a reference.
    // Keep its raw spelling until it closes or reaches the extraction threshold.
    const prefix = this.shortPrefix
    this.shortPrefix = ''
    if (!this.literal.length && prefix.length + part.length < LITERAL_WINDOW) {
      const raw = prefix + part
      if (!complete) {
        this.shortPrefix = raw
        return
      }
      if (!raw.startsWith(INDEX_PREFIX)) {
        this.structure.push(raw)
        return
      }
    }
    if (prefix) this.literal.push(decodeLiteral(prefix))
    if (part) this.literal.push(decodeLiteral(part))
    if (!complete) return
    this.structure.push(INDEX_PREFIX + this.strings.length)
    this.strings.push(this.literal.length === 1 ? this.literal[0] : this.joinLiteral(this.literal))
    this.literal.length = 0
  }

  private delimiter(token: string): void {
    if (token === '{' || token === '[') this.containers.push(token)
    else if (token === '}' || token === ']') this.containers.pop()
    else if (token !== ':' && token !== ',') return
    this.valueExpected =
      token === ':' || token === '[' || (token === ',' && this.containers.at(-1) === '[')
  }

  finish(): unknown {
    if (this.firstBlock) return JSON.parse(this.firstBlock)
    if (this.pendingEscape || this.inString) throw new Error('Incomplete transcript string')
    const parsed: unknown = JSON.parse(this.structure.join(''))
    if (!this.strings.length) return parsed
    // A JSON.parse reviver retains source context for every property on V8.
    // Walk the already validated containers instead, without recursive calls.
    const root: Record<string, unknown> = { parsed }
    let remaining = this.strings.length
    const pending = [root]
    while (pending.length) {
      const current = pending.pop()!
      for (const key in current) {
        if (!Object.prototype.hasOwnProperty.call(current, key)) continue
        const value = current[key]
        if (typeof value === 'string' && value.startsWith('\0')) {
          current[key] = this.strings[Number(value.slice(1))]
          if (--remaining === 0) return root.parsed
        } else if (value && typeof value === 'object') {
          pending.push(value as Record<string, unknown>)
        }
      }
    }
    return root.parsed
  }
}

function decodeLiteral(part: string): string {
  return /[\\\x00-\x1f]/.test(part) ? JSON.parse('"' + part + '"') : part
}

function stringEnd(text: string, start: number): number {
  let end = text.indexOf('"', start)
  while (end >= 0 && isEscaped(text, end)) end = text.indexOf('"', end + 1)
  return end === -1 ? text.length : end
}

// Separate byte and string indexing keeps the hot path for escaped outputs monomorphic.
function isEscaped(text: string, index: number): boolean {
  let start = index
  while (start > 0 && text[start - 1] === '\\') start--
  return (index - start) % 2 === 1
}

function isByteEscaped(bytes: Uint8Array, index: number): boolean {
  let start = index
  while (start > 0 && bytes[start - 1] === 0x5c) start--
  return (index - start) % 2 === 1
}

function unpackTranscript(packed: unknown): unknown {
  if (
    !isRecord(packed) ||
    !isRecord(packed.transcript) ||
    !Array.isArray(packed.strings) ||
    !packed.strings.every(value => typeof value === 'string') ||
    !Array.isArray(packed.references)
  )
    throw invalidTransfer()
  for (const reference of packed.references) {
    if (
      !isRecord(reference) ||
      !Array.isArray(reference.path) ||
      !reference.path.length ||
      !Number.isSafeInteger(reference.index) ||
      typeof reference.index !== 'number' ||
      reference.index < 0 ||
      reference.index >= packed.strings.length
    )
      throw invalidTransfer()
    let target: unknown = packed.transcript
    for (let index = 0; index < reference.path.length; index++) {
      const key: unknown = reference.path[index]
      if (
        (typeof key !== 'string' && typeof key !== 'number') ||
        target === null ||
        typeof target !== 'object' ||
        !Object.prototype.hasOwnProperty.call(target, key)
      )
        throw invalidTransfer()
      const object = target as Record<string | number, unknown>
      if (index === reference.path.length - 1) {
        if (object[key] !== null) throw invalidTransfer()
        // Define an own data property, including for user-controlled JSON keys.
        Object.defineProperty(object, key, {
          value: packed.strings[reference.index],
          enumerable: true,
          writable: true,
          configurable: true,
        })
      } else target = object[key]
    }
  }
  checkFailure(packed.transcript)
  return packed.transcript
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function checkFailure(value: unknown): void {
  if (!isRecord(value) || value.success !== false) return
  if (
    value.code === 'runtime_rpc_response_too_large' ||
    value.code === 'app_ipc_response_too_large'
  ) {
    throw new Error(
      'History exceeds this Executor version’s transfer limit. Upgrade the Executor and retry.'
    )
  }
  throw new Error(typeof value.error === 'string' ? value.error : 'Transcript transfer failed')
}

function invalidTransfer(): Error {
  return new Error('Invalid or incomplete transcript transfer; reload history')
}
