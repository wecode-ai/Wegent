/** Version 2 is opt-in. Old runtimes ignore the request field and return their
 * original transcript; old clients never receive a transfer envelope. */
export async function readRuntimeTranscript<T>(
  params: Record<string, unknown>,
  request: (params: Record<string, unknown>) => Promise<unknown>,
  decodeGzip: (chunks: Uint8Array<ArrayBuffer>[]) => Promise<string> = decodeBrowserGzip,
  decodeBase64: (payload: string) => Uint8Array<ArrayBuffer> = decodeBrowserBase64
): Promise<T> {
  const query = { ...params, transcriptProtocolVersion: 2 }
  const response = await request(query)
  checkFailure(response)
  if (!isRecord(response)) throw invalidTranscript()
  if (response.transcriptProtocolVersion === undefined) return response as T
  if (response.transcriptProtocolVersion !== 2)
    throw new Error('Unsupported transcript protocol')

  const packed = await readSnapshot(
    response,
    'transcript',
    cursor => request({ ...query, transcriptTransfer: cursor }),
    decodeGzip,
    decodeBase64
  )
  return unpackTranscript(packed) as T
}

// Only the cloud transport negotiates a snapshot. A normal ACK remains unchanged.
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
    const result = await readSnapshot(
      response,
      'taskList',
      cursor => {
        signal?.throwIfAborted()
        return request({ ...query, taskListTransfer: cursor })
      },
      chunks => decodeBrowserGzip(chunks, signal, 64 * 1024 * 1024)
    )
    if (!isRecord(result) || result.success !== true || !Array.isArray(result.workspaces))
      throw invalidTaskList()
    return result as T
  } catch (error) {
    release?.(response)
    throw error
  }
}

function invalidTaskList(): Error {
  return new Error('Invalid or incomplete cloud task list transfer')
}

async function readSnapshot(
  response: unknown,
  kind: 'transcript' | 'taskList',
  next: (cursor: { snapshotId: string; offset: number }) => Promise<unknown>,
  decodeGzip = decodeBrowserGzip,
  decodeBase64 = decodeBrowserBase64
): Promise<unknown> {
  const taskList = kind === 'taskList'
  const versionKey = taskList ? 'taskListProtocolVersion' : 'transcriptProtocolVersion'
  const version = taskList ? 1 : 2
  const invalidTransfer = taskList ? invalidTaskList : invalidTranscript
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let offset = 0
  let snapshotId: string | undefined
  let totalBytes: number | undefined
  for (;;) {
    if (!taskList) checkFailure(response)
    if (!isRecord(response) || response[versionKey] !== version) throw invalidTransfer()
    const transfer = response.transfer
    if (!isRecord(transfer) || transfer.encoding !== 'gzip+base64+json') throw invalidTransfer()
    if (
      typeof transfer.snapshotId !== 'string' ||
      transfer.snapshotId.length !== (taskList ? 32 : 64) ||
      !/^[a-f0-9]+$/.test(transfer.snapshotId) ||
      typeof transfer.totalBytes !== 'number' ||
      !Number.isSafeInteger(transfer.totalBytes) ||
      transfer.totalBytes <= 0 ||
      (taskList && transfer.totalBytes > 32 * 1024 * 1024) ||
      transfer.offset !== offset ||
      typeof transfer.payload !== 'string' ||
      transfer.payload.length > 480 * 1024
    )
      throw invalidTransfer()
    snapshotId ??= transfer.snapshotId
    totalBytes ??= transfer.totalBytes
    if (transfer.snapshotId !== snapshotId || transfer.totalBytes !== totalBytes)
      throw invalidTransfer()
    const bytes = decodeBase64(transfer.payload)
    if (!bytes.length || bytes.length > 360 * 1024) throw invalidTransfer()
    offset += bytes.length
    if (offset > totalBytes) throw invalidTransfer()
    chunks.push(bytes)
    if (transfer.nextOffset === null) {
      if (offset !== totalBytes) throw invalidTransfer()
      break
    }
    if (transfer.nextOffset !== offset || offset >= totalBytes) throw invalidTransfer()
    if (taskList && bytes.length !== 360 * 1024) throw invalidTransfer()
    response = await next({ snapshotId, offset })
  }
  // The platform decoder must verify gzip integrity before exposing the complete page.
  return JSON.parse(await decodeGzip(chunks)) as unknown
}

function decodeBrowserBase64(payload: string): Uint8Array<ArrayBuffer> {
  const binary = atob(payload)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

async function decodeBrowserGzip(
  chunks: Uint8Array<ArrayBuffer>[],
  signal?: AbortSignal,
  limit?: number
): Promise<string> {
  signal?.throwIfAborted()
  const stream = new ReadableStream<BufferSource>({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(chunk))
      controller.close()
    },
  }).pipeThrough(new DecompressionStream('gzip'))
  if (!limit) return new Response(stream).text()
  let size = 0
  const bounded = stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) {
      signal?.throwIfAborted()
      size += bytes.byteLength
      if (size > limit) throw invalidTaskList()
      controller.enqueue(bytes)
    },
  }))
  const text = await new Response(bounded).text()
  signal?.throwIfAborted()
  return text
}

function unpackTranscript(packed: unknown): unknown {
  if (
    !isRecord(packed) ||
    !isRecord(packed.transcript) ||
    !Array.isArray(packed.strings) ||
    !packed.strings.every((value) => typeof value === 'string') ||
    !Array.isArray(packed.references)
  )
    throw invalidTranscript()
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
      throw invalidTranscript()
    let target: unknown = packed.transcript
    for (let index = 0; index < reference.path.length; index++) {
      const key: unknown = reference.path[index]
      if (
        (typeof key !== 'string' && typeof key !== 'number') ||
        target === null ||
        typeof target !== 'object' ||
        !Object.prototype.hasOwnProperty.call(target, key)
      )
        throw invalidTranscript()
      const object = target as Record<string | number, unknown>
      if (index === reference.path.length - 1) {
        if (object[key] !== null) throw invalidTranscript()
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

function invalidTranscript(): Error {
  return new Error('Invalid or incomplete transcript transfer; reload history')
}
