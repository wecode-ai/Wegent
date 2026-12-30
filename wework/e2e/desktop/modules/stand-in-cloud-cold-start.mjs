import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { until } from './plugin-regression-fixture.mjs'
import {
  assistantMessage,
  createSse,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'
import { MODEL_API_KEY, fetchJson, stopProcessGroup } from './shared.mjs'

export const COLD_START_CLOUD_PROMPT = 'CLOUD_COLD_START_DEVICE_KEY_MODEL_COMPLETION'
export const COLD_START_CLOUD_COMPLETE = 'CLOUD_COLD_START_DEVICE_KEY_MODEL_COMPLETED'

export function createCloudDeviceRpcClient({ getCloud, deviceId, timeoutMs }) {
  let socket
  async function request(method, params) {
    const cloud = getCloud()
    if (!socket) {
      const { io } = createRequire(
        new URL('../../../../packages/chat-core/package.json', import.meta.url)
      )(process.env.WEWORK_E2E_SOCKET_IO_CLIENT || 'socket.io-client')
      socket = io(`${cloud.backendUrl}/wework-runtime`, {
        path: '/socket.io',
        transports: ['websocket'],
        auth: { token: cloud.authToken },
        autoConnect: false,
        forceNew: true,
        reconnection: false,
        timeout: timeoutMs,
      })
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve)
        socket.once('connect_error', reject)
        socket.connect()
      })
    }
    return socket.timeout(timeoutMs).emitWithAck('runtime:request', {
      type: 'request',
      id: randomUUID(),
      method,
      params,
      device_id: deviceId,
      timeout_seconds: timeoutMs / 1000,
    })
  }
  return {
    request,
    async call(method, params) {
      const ack = await request(method, params)
      assert.equal(ack.ok, true, `${method}: ${ack.error?.message}`)
      return ack.result
    },
    disconnect() {
      socket?.disconnect()
    },
  }
}

export function createCloudColdStartModelHandler() {
  let requests = 0
  return {
    observedRequests: () => requests,
    tryRespond({ req, res, input }) {
      if (!input.includes(COLD_START_CLOUD_PROMPT)) return false
      assert.equal(
        req.headers.authorization,
        `Bearer ${MODEL_API_KEY}`,
        'Cold-start cloud model requests must arrive via the backend llm-responses-proxy'
      )
      requests++
      const id = `cloud-cold-start-${requests}`
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end(
        createSse([
          responseCreated(id),
          assistantMessage(COLD_START_CLOUD_COMPLETE),
          responseCompleted(id),
        ])
      )
      return true
    },
  }
}

/**
 * Verify a cold-start headless cloud executor authenticated solely by a real
 * personal device API key (`wg-...`) against the real backend:
 * 1. Device key registration and Socket.IO/HTTP authentication.
 * 2. Initial headless connector sync, on-disk Skill materialization, and
 *    proactive connector-token renewal.
 * 3. Cold-start stand-in execution with zero local Codex/Claude credentials
 *    falling back through `/api/models/unified` and `/api/runtime-work/llm-responses-proxy`.
 */
export async function verifyCloudDeviceKeySyncAndColdStart({
  cloud,
  resultDir,
  userId,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  observedColdStartRequests,
}) {
  const backendRequest = (path, init = {}) =>
    fetchJson(`${cloud.backendUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${cloud.authToken}`,
        'Content-Type': 'application/json',
        ...init.headers,
      },
      signal: AbortSignal.timeout(uiTimeoutMs),
    })

  const apiKey = await backendRequest('/api/api-keys', {
    method: 'POST',
    body: JSON.stringify({ name: `cloud-cold-start-${process.pid}` }),
  })
  assert.ok(
    typeof apiKey.key === 'string' && apiKey.key.startsWith('wg-'),
    'Expected a real wg- personal device API key from /api/api-keys'
  )

  const connectorSlug = `cloud-cold-sync-${process.pid}`
  const connectorApp = await backendRequest('/api/admin/connector-apps', {
    method: 'POST',
    body: JSON.stringify({
      slug: connectorSlug,
      name: 'Cloud cold-start OAuth connector',
      transport: 'streamable-http',
      mcp_url: `${cloud.backendUrl}/api/mcp/wework-space/sse`,
      auth_type: 'oauth2',
      visibility: 'all',
    }),
  })

  const coldDeviceId = `wework-e2e-cloud-cold-${process.pid}`
  const coldHome = join(resultDir, 'cold-cloud-executor-home')
  const coldCodexHome = join(coldHome, 'codex')
  const coldClaudeHome = join(coldHome, 'claude')
  const coldLogPath = join(resultDir, 'cold-cloud-executor.log')
  await Promise.all([
    mkdir(coldCodexHome, { recursive: true }),
    mkdir(coldClaudeHome, { recursive: true }),
  ])

  const coldEnv = cloud.executorEnv({
    deviceId: coldDeviceId,
    deviceName: 'Wework E2E Cold-Start Cloud Device',
    deviceType: 'cloud',
    home: coldHome,
    codexHome: coldCodexHome,
    logFile: 'cold-cloud-executor-runtime.log',
    authToken: apiKey.key,
  })
  delete coldEnv.OPENAI_API_KEY
  delete coldEnv.WEWORK_E2E_MODEL_API_KEY
  coldEnv.WEGENT_CLAUDE_HOME = coldClaudeHome
  coldEnv.WEWORK_E2E_CONNECTOR_RENEWAL_INTERVAL_MS = '2000'

  let coldExecutor
  let evidence
  const coldClient = createCloudDeviceRpcClient({
    getCloud: () => cloud,
    deviceId: coldDeviceId,
    timeoutMs: uiTimeoutMs,
  })
  const coldRpc = (method, params) => coldClient.call(method, params)
  try {
    coldExecutor = await cloud.spawnExecutor(coldEnv, coldLogPath)
    await cloud.waitForDevice(coldDeviceId, coldLogPath)

    // Unauthenticated cold-start cloud devices must keep the Codex harness available for cloud
    // models while omitting unauthenticated official OpenAI GPT models from runner catalog.
    const coldCatalog = await coldRpc('runtime.runner.catalog', { includeCodex: true })
    assert.ok(
      coldCatalog.runtimes?.includes('codex'),
      'Cold-start cloud device must still advertise the codex runtime for cloud models'
    )
    assert.equal(
      coldCatalog.models?.some(model => model.runtime === 'codex' && model.provider === 'openai'),
      false,
      'Unauthenticated cold-start cloud device must not expose official OpenAI GPT models'
    )

    const initialStatus = await until(
      () => coldRpc('runtime.connectors.status', {}),
      status =>
        status?.configured === true &&
        typeof status.expiresAtMs === 'number' &&
        status.apps?.some(app => app.slug === connectorSlug),
      'Cold-start cloud executor did not synchronize connector apps with its wg- device key',
      uiTimeoutMs
    )
    const skillPath = join(coldCodexHome, 'skills', `wegent-connector-${connectorSlug}`, 'SKILL.md')
    const skillContent = await readFile(skillPath, 'utf8')
    assert.ok(
      skillContent.includes(connectorSlug) && skillContent.includes('connector_auth_required'),
      'Materialized unauthorized OAuth connector skill must exist on disk'
    )

    const renewedStatus = await until(
      () => coldRpc('runtime.connectors.status', {}),
      status =>
        status?.configured === true &&
        typeof status.expiresAtMs === 'number' &&
        status.expiresAtMs > initialStatus.expiresAtMs &&
        status.apps?.some(app => app.slug === connectorSlug),
      'Cold-start cloud executor did not proactively renew its connector token',
      uiTimeoutMs
    )
    assert.ok(renewedStatus.expiresAtMs > initialStatus.expiresAtMs)

    await coldRpc('runtime.stand_in.onboarding.complete', {
      userId,
      weeklyReview: false,
      language: 'zh-CN',
    })
    await coldRpc('runtime.stand_in.personal.lifecycle', { userId, operation: 'start' })
    const coldProfile = await coldRpc('runtime.stand_in.personal.get', { userId })
    assert.equal(
      coldProfile.primary?.model ?? null,
      null,
      'Cold-start cloud executor must start without a saved local or explicit model'
    )

    const requestsBefore = observedColdStartRequests()
    const conversation = await coldRpc('runtime.stand_in.conversation', {
      userId,
      message: COLD_START_CLOUD_PROMPT,
    })
    const taskId = conversation.taskId
    assert.ok(
      typeof taskId === 'string' && taskId.length > 0,
      'Cold-start stand-in conversation must return a taskId'
    )
    await until(
      () => coldRpc('runtime.tasks.get', { taskId }),
      value => value.task?.status === 'done' && value.task.running !== true,
      'Cold-start cloud executor did not finish the cloud-model fallback turn',
      modelResponseTimeoutMs
    )
    const transcript = await coldRpc('runtime.tasks.transcript', { taskId, limit: 20 })
    assert.ok(
      transcript.messages?.some(
        row => row.role === 'assistant' && row.content.includes(COLD_START_CLOUD_COMPLETE)
      ),
      'Cold-start cloud model turn did not persist the assistant completion'
    )
    assert.ok(
      observedColdStartRequests() > requestsBefore,
      'Cold-start cloud model turn must reach the upstream model through the backend proxy'
    )
    evidence = {
      coldDeviceId,
      connectorSlug,
      firstExpiresAtMs: initialStatus.expiresAtMs,
      renewedExpiresAtMs: renewedStatus.expiresAtMs,
    }
  } finally {
    coldClient.disconnect()
    if (coldExecutor) await stopProcessGroup(coldExecutor)
    await fetch(`${cloud.backendUrl}/api/admin/connector-apps/${connectorApp.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${cloud.authToken}` },
      signal: AbortSignal.timeout(uiTimeoutMs),
    }).catch(() => {})
    await fetch(`${cloud.backendUrl}/api/api-keys/${apiKey.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${cloud.authToken}` },
      signal: AbortSignal.timeout(uiTimeoutMs),
    }).catch(() => {})
  }
  // The backend keeps a disconnected device online during its reconnect grace period.
  // Let it go offline before global teardown lists running tasks on all online devices.
  await cloud.waitForDeviceStatus(coldDeviceId, 'offline', coldLogPath)
  return evidence
}
