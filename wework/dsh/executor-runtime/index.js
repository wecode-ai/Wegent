import { randomUUID } from 'node:crypto'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ExecutorRuntimeClient, ExecutorRuntimeError } from './executor-runtime-client.js'
import { ExecutorFrames } from './executor-frames.js'
import { LocalEndpointEventByteStream } from './local-endpoint-event-stream.js'
import { ExecutorSessionProjector } from './session-projector.js'
import { ExecutorSessionProjectionStream } from './session-projection-stream.js'
import { isCancellableRuntimeRead } from './read-cancellation.js'
import {
  supportsPersonalApprovalSync,
  supportsPersonalMessageSync,
} from './provider-capabilities.js'

export const name = 'wework-executor-runtime'
export const inject = ['webServer', 'sessions', 'weworkDesktop', 'weworkRequestSecurity']

const BASE_PATH = '/wework/executor/v1'
const MAX_REQUEST_BODY_BYTES = 1024 * 1024
const RPC_BODY_TIMEOUT_MS = 15_000
const TASK_INPUT_METHODS = new Set([
  'runtime.tasks.create',
  'runtime.tasks.send',
  'runtime.tasks.rollback',
  'runtime.tasks.interrupt_and_send',
])
const HTTP_ERROR_STATUS = new Map([
  ['invalid_json', 400],
  ['invalid_params', 400],
  ['body_timeout', 408],
  ['event_history_lost', 409],
  ['request_too_large', 413],
])
const archivesByClient = new WeakMap()
const SLOW_CONSUMER_TIMEOUT_MS = 30_000
const TRANSCRIPT_EXPORT_TIMEOUT_MS = 10 * 60 * 1000

export async function apply(ctx) {
  const unavailable = process.env.WEWORK_MANAGED_EXECUTOR_UNAVAILABLE === '1'
  const deferred = !unavailable && process.env.WEWORK_MANAGED_EXECUTOR_DEFERRED === '1'
  const refuse = () => {
    throw new ExecutorRuntimeError('runtime_not_ready', 'Local execution is unavailable', true)
  }
  const client = unavailable
    ? { describe: refuse, request: refuse }
    : ExecutorRuntimeClient.fromEnvironment()
  if (deferred) {
    client.startInBackground()
    ctx.effect(() => () => client.stop(), 'wework-executor-runtime: transport')
  } else if (!unavailable) {
    await client.start()
    ctx.effect(() => () => client.stop(), 'wework-executor-runtime: transport')
  }
  const desktop = ctx.weworkDesktop
  const cloudSync = desktop.weworkSync
  const transcriptSource = Object.freeze({
    read: (turn, options) => exportExecutorTranscript(client, turn, options),
    summarize: turn => readExecutorTurn(client, turn),
    portablePage: (accountScope, cursor) =>
      cloudSync.readPortableFeed({ accountScope, query: { cursor } }),
    readPortable: (accountScope, receiptId) =>
      cloudSync.readPortableFeed({ accountScope, query: { receiptId } }),
    hasPortable: (accountScope, receiptId) =>
      cloudSync.readPortableFeed({ accountScope, query: { receiptId, checkOnly: true } }),
  })
  const projector = new ExecutorSessionProjector(ctx.sessions)
  ctx.effect(
    () => ctx.reflect.provide('weworkTranscriptSource', transcriptSource),
    'wework-executor-runtime: transcript source'
  )
  const transcriptTarget = createTranscriptTarget(client)
  ctx.effect(
    () => ctx.reflect.provide('weworkTranscriptTarget', transcriptTarget),
    'wework-executor-runtime: transcript target'
  )
  const projectionStream = new ExecutorSessionProjectionStream(projector, {
    onError: error => {
      console.error('[wework-executor-runtime] DSH session projection failed', error)
    },
  })
  if (deferred) {
    ctx.effect(() => {
      const startProjection = () => projectionStream.start()
      client.once('ready', startProjection)
      return () => {
        client.off('ready', startProjection)
        projectionStream.stop()
      }
    }, 'wework-executor-runtime: session projection')
  } else if (!unavailable) {
    ctx.effect(() => {
      projectionStream.start()
      return () => projectionStream.stop()
    }, 'wework-executor-runtime: session projection')
  }
  register(ctx, BASE_PATH, (req, res) => describe(req, res, client))
  register(ctx, `${BASE_PATH}/rpc`, (req, res) => handleExecutorRpc(req, res, client, desktop))
  register(ctx, `${BASE_PATH}/plugin-image`, (req, res) => handlePluginImage(req, res, client))
  register(ctx, `${BASE_PATH}/events`, (req, res) =>
    unavailable || (deferred && !client.started)
      ? sendError(
          res,
          new ExecutorRuntimeError('runtime_not_ready', 'Local execution is unavailable', true)
        )
      : handleExecutorEvents(req, res, undefined, { assertReady: () => client.describe() })
  )
}

export function createTranscriptTarget(client) {
  return Object.freeze({
    status(transcript, { accountScope } = {}) {
      return client.request('runtime.tasks.transcript.sync_status', {
        transcriptId: transcript.transcriptId,
        ...(transcript.taskId ? { taskId: transcript.taskId } : {}),
        ...(accountScope ? { accountScope } : {}),
      })
    },
    restore(transcript, segments, options = {}) {
      return client.request('runtime.tasks.transcript.restore', {
        transcriptId: transcript.transcriptId,
        ...(transcript.taskId ? { taskId: transcript.taskId } : {}),
        segments,
        encryptionKey: options.encryptionKey,
        ...(options.accountScope ? { accountScope: options.accountScope } : {}),
      })
    },
    acknowledge(turn) {
      return client.request('runtime.tasks.transcript.acknowledge', {
        transcriptId: turn.transcriptId,
        taskId: turn.taskId,
        sequence: turn.cloudSequence,
        rolloutEnd: turn.rolloutEnd,
        ...(turn.nativeThreadId ? { nativeThreadId: turn.nativeThreadId } : {}),
        ...(turn.historyPrunedThrough != null
          ? { historyPrunedThrough: turn.historyPrunedThrough }
          : {}),
        ...(turn.parentTranscriptId ? { parentTranscriptId: turn.parentTranscriptId } : {}),
      })
    },
  })
}

export async function exportExecutorTranscript(client, turn, options = {}) {
  const summarized = options.summary
    ? { ...turn, payload: options.summary, nativeThreadId: options.nativeThreadId }
    : await readExecutorTurn(client, turn)
  const exported = await client.request(
    'runtime.tasks.transcript.export',
    {
      transcriptId: turn.transcriptId,
      taskId: turn.taskId,
      ...(summarized.nativeThreadId ? { nativeThreadId: summarized.nativeThreadId } : {}),
      baseSequence: options.baseSequence,
      sequence: options.sequence,
      snapshot: options.snapshot === true,
      encryptionKey: options.encryptionKey,
    },
    TRANSCRIPT_EXPORT_TIMEOUT_MS
  )
  return { ...turn, ...exported, summary: summarized.payload }
}

export async function readExecutorTurn(client, turn) {
  let beforeCursor
  const pages = []
  const observedCursors = new Set()
  let taskAvailable = false
  for (;;) {
    const transcript = await client.request('runtime.tasks.transcript', {
      taskId: turn.taskId,
      limit: 100,
      ...(beforeCursor ? { beforeCursor } : {}),
    })
    const turns = Array.isArray(transcript?.turns) ? transcript.turns : []
    taskAvailable ||= executorTranscriptTaskAvailable(transcript, turns)
    pages.push(turns)
    const matched = turn.executorTurnId
      ? turns.find(candidate => candidate?.id === turn.executorTurnId)
      : null
    if (matched) {
      return {
        ...turn,
        payload: executorTurnPayload(matched),
        ...(transcript.sessionThreadId ? { nativeThreadId: transcript.sessionThreadId } : {}),
      }
    }
    const nextCursor =
      transcript?.hasMoreBefore && typeof transcript.beforeCursor === 'string'
        ? transcript.beforeCursor
        : null
    if (!nextCursor || observedCursors.has(nextCursor)) break
    observedCursors.add(nextCursor)
    beforeCursor = nextCursor
  }
  if (!turn.executorTurnId) {
    const orderedTurns = pages.reverse().flat()
    const matched = orderedTurns[turn.sequence - 1]
    if (matched) return { ...turn, payload: executorTurnPayload(matched) }
  }
  const code = taskAvailable ? 'transcript_turn_missing' : 'transcript_task_missing'
  throw new ExecutorRuntimeError(
    code,
    `Executor transcript turn is unavailable: ${turn.taskId}#${turn.executorTurnId ?? turn.sequence}`
  )
}

function executorTranscriptTaskAvailable(transcript, turns) {
  if (turns.length > 0) return true
  if (typeof transcript?.workspacePath === 'string' && transcript.workspacePath.trim()) return true
  return (
    typeof transcript?.runtime === 'string' &&
    transcript.runtime.trim() !== '' &&
    transcript.runtime !== 'runtime'
  )
}

function executorTurnPayload(turn) {
  const items = Array.isArray(turn.items) ? turn.items : []
  const userMessages = items
    .filter(item => item?.type === 'user_message' && item.message)
    .map(item => ({
      id: item.message.clientUserMessageId ?? item.message.id ?? item.id,
      text: typeof item.message.content === 'string' ? item.message.content : '',
    }))
    .filter(message => message.text)
  const assistantMessage = items
    .filter(
      item =>
        (item?.type === 'assistant_text' && typeof item.content === 'string') ||
        (item?.type === 'agentMessage' && typeof item.text === 'string')
    )
    .map(item => item.content ?? item.text)
    .join('')
  const reasoning = items
    .filter(item => item?.type === 'reasoning')
    .flatMap(item => (Array.isArray(item.summary) ? item.summary : []))
    .filter(value => typeof value === 'string')
    .join('')
  return {
    userMessages,
    assistantMessage,
    reasoning,
    completion: completionFromExecutorTurn(turn),
  }
}

function completionFromExecutorTurn(turn) {
  const status = String(turn.status ?? turn.runtimeStatus ?? 'done').toLowerCase()
  if (status === 'failed' || status === 'error') {
    return { kind: 'error', message: String(turn.error ?? 'Executor turn failed') }
  }
  if (status === 'cancelled' || status === 'canceled' || status === 'interrupted') {
    return { kind: 'interrupted' }
  }
  return { kind: 'completed' }
}

function register(ctx, path, handler) {
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path,
        handler: ctx.weworkRequestSecurity.wrap(handler),
      }),
    `wework-executor-runtime: ${path}`
  )
}

async function describe(req, res, client) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return methodNotAllowed(res, 'GET, HEAD')
  }
  try {
    const upstream = await client.describe({ waitForReconnect: true })
    sendJson(
      res,
      200,
      {
        protocolVersion: 1,
        transport: 'managed',
        executor: upstream,
      },
      req.method === 'HEAD'
    )
  } catch (error) {
    sendError(res, error)
  }
}

export async function handlePluginImage(req, res, client) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD')
  const path = new URL(req.url ?? '/', 'http://localhost').searchParams.get('path')
  if (!path || path.length > 32768) {
    res.writeHead(400, { 'cache-control': 'no-store' })
    return res.end()
  }
  try {
    const result = await client.request('executor.plugins.image.read', { path })
    const allowedTypes = [
      'image/png',
      'image/jpeg',
      'image/gif',
      'image/webp',
      'image/bmp',
      'image/svg+xml',
    ]
    if (!allowedTypes.includes(result?.mimeType) || typeof result?.bytesBase64 !== 'string') {
      throw new Error('Invalid plugin image')
    }
    const bytes = Buffer.from(result.bytesBase64, 'base64')
    if (bytes.length === 0 || bytes.length > 2 * 1024 * 1024)
      throw new Error('Invalid plugin image')
    res.writeHead(200, {
      'content-type': result.mimeType,
      'content-length': bytes.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cross-origin-resource-policy': 'same-origin',
    })
    res.end(req.method === 'HEAD' ? undefined : bytes)
  } catch {
    // A missing image affects only its avatar; never expose local paths or native errors.
    res.writeHead(404, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end()
  }
}

export async function handleExecutorRpc(req, res, client, desktop) {
  if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
  const startedAt = Date.now()
  let requestId = requestIdFromRequest(req)
  let method = '<invalid>'
  let stage = 'read_body'
  const declaredBytes = Number(singleHeader(req.headers['content-length']))
  const diagnostic = (event, details = {}) =>
    console.info(
      '[wework-executor-runtime] RPC diagnostic ' +
        JSON.stringify({
          requestId,
          method,
          stage,
          event,
          elapsedMs: Date.now() - startedAt,
          ...(Number.isSafeInteger(declaredBytes) ? { bodyBytes: declaredBytes } : {}),
          ...details,
        })
    )
  const rejectHttp = error => {
    const socket = res.socket ?? req.socket
    socket?.once?.('close', hadError => diagnostic('connection_closed', { hadError }))
    sendError(res, error, requestId)
  }
  const controller = new AbortController()
  const disconnect = () => {
    if (!res.writableEnded) controller.abort()
  }
  req.once('aborted', disconnect)
  res.once('close', disconnect)
  res.once('error', disconnect)
  const bodyTimer = setTimeout(() => {
    diagnostic('body_timeout')
    if (!res.headersSent && !res.destroyed) {
      observeRpcResponse(res, requestId, method, startedAt, diagnostic)
      rejectHttp(new ExecutorRuntimeError('body_timeout', 'Request body timed out'))
    }
  }, RPC_BODY_TIMEOUT_MS)
  bodyTimer.unref()
  diagnostic('received')
  try {
    const body = await readJsonBody(req)
    clearTimeout(bodyTimer)
    if (res.writableEnded || res.destroyed) return
    if (controller.signal.aborted) {
      res.destroy()
      return
    }
    if (!isRecord(body) || typeof body.method !== 'string' || !isRecord(body.params)) {
      throw new ExecutorRuntimeError('invalid_params', 'Request must contain method and params')
    }
    requestId = requestId ?? requestIdFromBody(body) ?? randomUUID()
    method = body.method
    stage = 'executor'
    console.info('[wework-executor-runtime] RPC request started', {
      request_id: requestId,
      method,
    })
    observeRpcResponse(res, requestId, method, startedAt, diagnostic)
    if (req.aborted || res.destroyed) controller.abort()
    const cloudSync = desktop?.weworkSync
    const execute = submitTaskInput =>
      client.request(method, body.params, undefined, requestId, {
        ...(isCancellableRuntimeRead(method) ? { signal: controller.signal } : {}),
        submitTaskInput:
          submitTaskInput ??
          (TASK_INPUT_METHODS.has(method)
            ? () => desktop.runtime.submitTaskInput(method, body.params)
            : undefined),
      })
    const result =
      method === 'runtime.tasks.archive'
        ? await coalesceArchive(client, body.params, execute, diagnostic)
        : method === 'runtime.tasks.send' || method === 'runtime.tasks.supervisor.resolve'
          ? await sendWithPersonalAccount(body.params, cloudSync, execute, method)
          : await createEnrolledPersonalTask(method, body.params, cloudSync, execute)
    console.info('[wework-executor-runtime] RPC request finished', {
      request_id: requestId,
      method,
      elapsed_ms: Date.now() - startedAt,
      ok: true,
    })
    if (!res.destroyed && !controller.signal.aborted) {
      sendJson(res, 200, { ok: true, result: result ?? null }, false, requestId)
    } else if (!res.destroyed && !res.writableEnded) {
      res.destroy()
    }
  } catch (error) {
    requestId ??= randomUUID()
    const logFailure = controller.signal.aborted ? console.debug : console.error
    logFailure('[wework-executor-runtime] RPC request failed', {
      request_id: requestId,
      method,
      elapsed_ms: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    })
    diagnostic('failed', {
      code: error instanceof ExecutorRuntimeError ? error.code : 'runtime_failed',
      requestAborted: req.aborted === true,
      responseDestroyed: res.destroyed === true,
    })
    if (!res.destroyed && !res.writableEnded) {
      if (res.headersSent) res.destroy()
      else {
        if (stage === 'read_body') observeRpcResponse(res, requestId, method, startedAt, diagnostic)
        rejectHttp(error)
      }
    }
  } finally {
    clearTimeout(bodyTimer)
    req.off('aborted', disconnect)
    res.off('close', disconnect)
    res.off('error', disconnect)
  }
}

export async function createEnrolledPersonalTask(method, createParams, cloudSync, execute) {
  if (
    !cloudSync ||
    method !== 'runtime.tasks.create' ||
    createParams.ephemeral === true ||
    createParams.cloudProjectId ||
    createParams.projectId ||
    createParams.deliveryId ||
    createParams.wegentTeamId ||
    createParams.sideSource ||
    (isRecord(createParams.origin) && Object.keys(createParams.origin).length > 0)
  )
    return execute()
  try {
    return await cloudSync.createPersonalTask({ createParams })
  } catch (error) {
    // These responses happen before Executor accepts a task.
    if (['sync_account_unavailable', 'invalid_sync_admission'].includes(error?.code))
      return execute()
    throw error
  }
}

export async function respondToPersonalApproval(params, cloudSync, execute) {
  const response = params.requestUserInputResponse ?? params.request_user_input_response
  const taskId = params.taskId ?? params.address?.taskId
  if (
    !cloudSync?.respondToPersonalApproval ||
    !supportsPersonalApprovalSync(params.address?.runtime) ||
    !isRecord(response) ||
    response.delivery === 'async' ||
    typeof taskId !== 'string' ||
    !taskId
  ) {
    return execute()
  }
  try {
    return await cloudSync.respondToPersonalApproval({ taskId, requestUserInputResponse: response })
  } catch (error) {
    // Only a rejection before Executor receives the decision permits an unscoped send.
    if (['sync_account_unavailable', 'invalid_sync_approval'].includes(error?.code))
      return execute()
    throw error
  }
}

export async function sendWithPersonalAccount(
  params,
  cloudSync,
  execute,
  method = 'runtime.tasks.send'
) {
  const resolution = method === 'runtime.tasks.supervisor.resolve'
  if (!resolution && (params.requestUserInputResponse ?? params.request_user_input_response)) {
    return respondToPersonalApproval(params, cloudSync, execute)
  }
  const runtime =
    params.address?.runtime ?? params.address?.runtimeHandle?.runtime ?? params.runtime
  // A supervisor address may omit the runtime. The executor checks the enrolled task.
  const eligible = resolution
    ? (params.status === 'accept_and_send' ||
        (params.status === 'accepted' && params.send === true)) &&
      !params.address?.projectSession &&
      !params.address?.issueExecution &&
      (runtime == null || supportsPersonalMessageSync(runtime))
    : supportsPersonalMessageSync(runtime) &&
      isRecord(params.executionRequest ?? params.execution_request)
  if (
    !cloudSync?.sendPersonalMessage ||
    !eligible ||
    params.action ||
    params.ephemeral === true ||
    params.cloudProjectId ||
    params.projectId ||
    params.deliveryId ||
    params.wegentTeamId ||
    (isRecord(params.origin) && Object.keys(params.origin).length > 0)
  ) {
    return execute()
  }
  try {
    if (resolution) {
      // Preserve renderer authorization and request deduplication for this RPC.
      return await execute(() =>
        cloudSync.sendPersonalMessage({ sendParams: { supervisorResolution: params } })
      )
    }
    return await cloudSync.sendPersonalMessage({ sendParams: params })
  } catch (error) {
    // A pre-admission rejection leaves the original local send available.
    if (['sync_account_unavailable', 'invalid_sync_continuation'].includes(error?.code)) {
      return execute()
    }
    throw error
  }
}

async function coalesceArchive(client, params, execute, diagnostic) {
  const address = isRecord(params.address) ? params.address : params
  const taskId = params.taskId ?? params.task_id ?? address.taskId ?? address.task_id
  if (typeof taskId !== 'string' || !taskId) return execute()
  let inFlight = archivesByClient.get(client)
  if (!inFlight) {
    inFlight = new Map()
    archivesByClient.set(client, inFlight)
  }
  const key = JSON.stringify([
    taskId,
    params.workspacePath ??
      params.workspace_path ??
      address.workspacePath ??
      address.workspace_path,
    params.cleanupWorktree === true,
  ])
  const previous = inFlight.get(key)
  if (previous) {
    diagnostic('archive_coalesced')
    return previous
  }
  const pending = Promise.resolve().then(execute)
  inFlight.set(key, pending)
  try {
    return await pending
  } finally {
    inFlight.delete(key)
  }
}

function observeRpcResponse(res, requestId, method, startedAt, diagnostic) {
  const finish = () => complete('finished')
  const close = () => complete('closed')
  function complete(event) {
    res.off('finish', finish)
    res.off('close', close)
    console.info('[wework-executor-runtime] RPC HTTP response', {
      request_id: requestId,
      method,
      event,
      elapsed_ms: Date.now() - startedAt,
      headers_sent: res.headersSent,
      writable_ended: res.writableEnded,
      writable_finished: res.writableFinished,
      destroyed: res.destroyed,
    })
    diagnostic('response_' + event, { status: res.statusCode, headersSent: res.headersSent })
  }
  res.once('finish', finish)
  res.once('close', close)
}

export async function handleExecutorEvents(
  req,
  res,
  createEventStream = options => LocalEndpointEventByteStream.fromEnvironment(options),
  options = {}
) {
  if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
  const query = new URL(req.url ?? '/', 'http://localhost').searchParams
  const after = eventCursor(req, query)
  const replayExisting = query.get('replay') !== '0'
  const batchEvents = query.get('batch') === '1'
  const requestId = requestIdFromRequest(req) ?? randomUUID()
  const startedAt = Date.now()
  let active = true
  let termination = 'upstream_ended'
  let errorCode
  let eventStream = null
  let source = null
  const disconnect = () => {
    if (!active) return
    active = false
    source?.destroy()
    eventStream?.stop()
  }
  const downstreamClosed = () => {
    if (!res.writableEnded) termination = 'client_disconnected'
    disconnect()
  }
  req.once('aborted', downstreamClosed)
  res.once('close', downstreamClosed)
  res.once('error', downstreamClosed)
  try {
    eventStream = createEventStream({
      afterSequence: after,
      replayExisting,
    })
    source = await eventStream.start()
    if (!active || res.writableEnded || res.destroyed) return
    // Recovery events must only reach consumers once their RPC path can reconcile them.
    options.assertReady?.()
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-store',
      connection: 'keep-alive',
      'x-request-id': requestId,
    })
    res.flushHeaders?.()
    await pipeline(
      source,
      new NdjsonSseTransform(batchEvents),
      new SseResponseSink(res, options.slowConsumerTimeoutMs ?? SLOW_CONSUMER_TIMEOUT_MS)
    )
  } catch (error) {
    if (termination !== 'client_disconnected') {
      termination = 'stream_failed'
      errorCode =
        typeof error?.code === 'string' && /^[a-zA-Z0-9_]{1,64}$/.test(error.code)
          ? error.code
          : 'event_stream_failed'
    }
    disconnect()
    if (!res.writableEnded && !res.destroyed) {
      if (!res.headersSent) sendError(res, error, requestId)
      else res.destroy()
    }
  } finally {
    eventStream?.stop()
    req.off('aborted', downstreamClosed)
    res.off('close', downstreamClosed)
    res.off('error', downstreamClosed)
    console.info(
      '[wework-executor-runtime] SSE disconnected ' +
        JSON.stringify({
          requestId,
          reason: termination,
          ...(errorCode ? { code: errorCode } : {}),
          elapsedMs: Date.now() - startedAt,
          headersSent: res.headersSent,
        })
    )
  }
}

function eventCursor(req, query) {
  const header = singleHeader(req.headers['last-event-id'])
  const value = query.get('after') ?? header ?? '0'
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

const SSE_DATA = Buffer.from('data: ')
const SSE_ARRAY_START = Buffer.from('data: [')
const SSE_COMMA = Buffer.from(',')
const SSE_END = Buffer.from('\n\n')
const SSE_ARRAY_END = Buffer.from(']\n\n')
const MAX_EVENT_BATCH_BYTES = 64 * 1024
const MAX_EVENT_BATCH_COUNT = 64

class NdjsonSseTransform extends Transform {
  constructor(batchEvents) {
    super()
    this.batchEvents = batchEvents
    this.frames = new ExecutorFrames('Executor event frame')
    this.push(Buffer.from(': connected\n\n'))
  }

  pushFrame(line) {
    this.push(Buffer.concat([SSE_DATA, line, SSE_END]))
  }

  _transform(chunk, _encoding, callback) {
    let batch = []
    let batchBytes = 0
    const flushBatch = () => {
      if (batch.length === 1) this.pushFrame(batch[0])
      else if (batch.length > 1) {
        const parts = [SSE_ARRAY_START, batch[0]]
        for (let index = 1; index < batch.length; index++) {
          parts.push(SSE_COMMA, batch[index])
        }
        parts.push(SSE_ARRAY_END)
        this.push(Buffer.concat(parts))
      }
      batch = []
      batchBytes = 0
    }

    const emit = line => {
      if (!line.length) return
      if (
        batch.length >= MAX_EVENT_BATCH_COUNT ||
        batchBytes + line.length > MAX_EVENT_BATCH_BYTES
      ) {
        flushBatch()
      }
      if (this.batchEvents && line.length <= MAX_EVENT_BATCH_BYTES) {
        batch.push(line)
        batchBytes += line.length
      } else {
        this.pushFrame(line)
      }
    }
    try {
      this.frames.read(chunk, emit)
    } catch (error) {
      flushBatch()
      callback(error)
      return
    }
    // Batch only frames already received together. Never wait for another read.
    flushBatch()
    callback()
  }

  _flush(callback) {
    const last = this.frames.finish()
    if (last) this.pushFrame(last)
    callback()
  }
}

class SseResponseSink extends Writable {
  constructor(response, slowConsumerTimeoutMs) {
    super()
    this.response = response
    this.slowConsumerTimeoutMs = slowConsumerTimeoutMs
    this.drainTimer = null
  }

  _write(chunk, _encoding, callback) {
    if (this.response.writableEnded || this.response.destroyed) {
      callback(new Error('SSE response is closed'))
      return
    }
    if (this.response.write(chunk)) {
      callback()
      return
    }
    const onDrain = () => {
      this.clearDrainTimer()
      callback()
    }
    this.response.once('drain', onDrain)
    this.drainTimer = setTimeout(() => {
      this.response.off('drain', onDrain)
      this.drainTimer = null
      callback(new ExecutorRuntimeError('slow_consumer', 'SSE consumer remained blocked', true))
    }, this.slowConsumerTimeoutMs)
  }

  _final(callback) {
    this.clearDrainTimer()
    if (!this.response.writableEnded && !this.response.destroyed) this.response.end()
    callback()
  }

  _destroy(error, callback) {
    this.clearDrainTimer()
    callback(error)
  }

  clearDrainTimer() {
    if (this.drainTimer) clearTimeout(this.drainTimer)
    this.drainTimer = null
  }
}

async function readJsonBody(req) {
  let bytes = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.byteLength
    if (bytes > MAX_REQUEST_BODY_BYTES) {
      throw new ExecutorRuntimeError('request_too_large', 'Executor request exceeds size limit')
    }
    chunks.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ExecutorRuntimeError('invalid_json', 'Request body is not valid JSON')
  }
}

function sendError(res, error, requestId) {
  const body = errorBody(error)
  const status = HTTP_ERROR_STATUS.get(body.error.code) ?? (body.error.retryable ? 503 : 500)
  sendJson(res, status, body, false, requestId, { connection: 'close' })
}

function errorBody(error) {
  const normalized =
    error instanceof ExecutorRuntimeError
      ? error
      : new ExecutorRuntimeError(
          'runtime_failed',
          error instanceof Error ? error.message : String(error),
          true
        )
  return {
    ok: false,
    error: {
      code: normalized.code,
      message: normalized.message,
      retryable: normalized.retryable,
      details: normalized.details,
    },
  }
}

function sendJson(res, status, value, head = false, requestId, headers = {}) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...(requestId ? { 'x-request-id': requestId } : {}),
    ...headers,
  })
  res.end(head ? undefined : body)
}

function methodNotAllowed(res, allow) {
  res.writeHead(405, { allow, 'cache-control': 'no-store' })
  res.end()
}

function singleHeader(value) {
  return Array.isArray(value) ? value[0] : value
}

function requestIdFromRequest(req) {
  return normalizedRequestId(singleHeader(req.headers['x-request-id']))
}

function requestIdFromBody(body) {
  return normalizedRequestId(body.id) ?? normalizedRequestId(body.request_id)
}

function normalizedRequestId(value) {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  if (!normalized || normalized.length > 128 || /[^\x20-\x7e]/.test(normalized)) return null
  return normalized
}

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}
