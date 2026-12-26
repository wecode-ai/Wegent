import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { readRuntimeTranscript } from '../../../../packages/chat-core/src/runtime-transcript-transport.ts'
import { DEFAULT_MODEL_ID } from './shared.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { runtimeTranscriptBlocks } from './runtime-transcript-evidence.mjs'
import {
  assistantMessage,
  createSse,
  reasoningTextItem,
  responseCompleted,
  responseCreated,
  selectedToolCall,
  selectTool,
  toolOutputText,
} from './response-protocol.mjs'
import { isCollaborationSubagentRequest } from './subagent-request.mjs'

const PARENT_PROMPT = 'WEWORK_REMOTE_SUBAGENT_PARENT_PROMPT'
const CHILD_PROMPT = 'WEWORK_REMOTE_SUBAGENT_CHILD_PROMPT'
const CHILD_INTERNAL = 'WEWORK_REMOTE_SUBAGENT_CHILD_ONLY_REASONING'
const CHILD_DONE = 'WEWORK_REMOTE_SUBAGENT_CHILD_ONLY_COMPLETE'
const PARENT_DONE = 'WEWORK_REMOTE_SUBAGENT_PARENT_ONLY_COMPLETE'
const SPAWN_CALL_ID = 'remote-subagent-spawn'

const decode = value =>
  value?.encoding === 'gzip+base64+json'
    ? JSON.parse(gunzipSync(Buffer.from(value.payload, 'base64')).toString('utf8'))
    : value

function extractSubagentThreadId(transcript, parentThreadId) {
  for (const block of runtimeTranscriptBlocks(transcript)) {
    if (block?.type !== 'subagent') continue
    const threadId = block.agent_thread_id ?? block.agentThreadId
    if (typeof threadId === 'string' && threadId.trim() && threadId !== parentThreadId) {
      return threadId.trim()
    }
  }
  return null
}

async function fetchJson(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/json',
      ...options.headers,
    },
  })
  return { status: response.status, ok: response.ok, body: await response.json().catch(() => null) }
}

async function createProjectScopeFixture({ cloud, route, address, parentThreadId, timeoutMs }) {
  const signal = AbortSignal.timeout(timeoutMs)
  const suffix = randomUUID().slice(0, 8)
  const userName = `remote-subagent-member-${suffix}`
  const password = `isolated-subagent-${suffix}`
  const createdUser = await fetchJson(`${cloud.backendUrl}/api/admin/users`, cloud.authToken, {
    method: 'POST',
    body: JSON.stringify({ user_name: userName, password, role: 'user', auth_source: 'password' }),
    signal,
  })
  assert.ok(createdUser.ok, `Create member failed: ${createdUser.status}`)
  const login = await fetchJson(`${cloud.backendUrl}/api/auth/login`, null, {
    method: 'POST',
    body: JSON.stringify({ user_name: userName, password }),
    signal,
  })
  assert.ok(login.ok && login.body?.access_token, `Member login failed: ${login.status}`)

  const project = await fetchJson(`${cloud.backendUrl}/api/v1/cloud-projects`, cloud.authToken, {
    method: 'POST',
    body: JSON.stringify({
      name: `Remote subagent scope ${suffix}`,
      project_key: `RS${suffix.slice(0, 4).toUpperCase()}`,
      task_provider: 'local',
      visibility: 'private',
    }),
    signal,
  })
  assert.ok(project.ok && project.body?.id, `Create cloud project failed: ${project.status}`)
  const projectId = String(project.body.id)
  const addedMember = await fetchJson(
    `${cloud.backendUrl}/api/v1/cloud-projects/${projectId}/members`,
    cloud.authToken,
    {
      method: 'POST',
      body: JSON.stringify({ user_id: createdUser.body.id, role: 'Developer' }),
      signal,
    }
  )
  assert.ok(addedMember.ok, `Add project member failed: ${addedMember.status}`)
  const issue = await fetchJson(
    `${cloud.backendUrl}/api/v1/cloud-projects/${projectId}/loop-items`,
    cloud.authToken,
    {
      method: 'POST',
      body: JSON.stringify({ title: 'Remote subagent thread boundary check' }),
      signal,
    }
  )
  assert.ok(issue.ok && issue.body?.id, `Create issue failed: ${issue.status}`)
  const binding = await fetchJson(
    `${cloud.backendUrl}/api/v1/loop-items/${issue.body.id}/tasks`,
    cloud.authToken,
    {
      method: 'POST',
      body: JSON.stringify({
        deviceId: route,
        taskId: address.taskId,
        taskTitle: 'Remote subagent bound task',
        executionContext: {
          runtime: 'codex',
          workspacePath: address.workspacePath,
          threadId: parentThreadId,
        },
      }),
      signal,
    }
  )
  assert.ok(binding.ok, `Bind task to issue failed: ${binding.status}`)
  return {
    memberToken: login.body.access_token,
    projectSession: { projectId, issueId: issue.body.id },
  }
}

async function verifyPersonalChildRpc({ mobile, rpc, address, childThreadId, peer, post }) {
  let initialQuery
  const child = await mobile.readMobileSubagentTranscript(address, childThreadId, {
    read: (params, request) => readRuntimeTranscript(params, request, { readAhead: false }),
    post,
    device: {
      async request(method, query, deviceId, ackTimeoutMs, { relayTimeoutSeconds }) {
        assert.equal(method, 'runtime.tasks.transcript')
        assert.equal(deviceId, address.deviceId)
        assert.equal(query.deviceId, deviceId)
        assert.equal(query.threadId, childThreadId)
        assert.equal(query.includeFullContent, true)
        assert.equal(query.transcriptProtocolVersion, 2)
        assert.ok(ackTimeoutMs > relayTimeoutSeconds * 1000)
        // Replay the first request for both denials, never a follow-up transfer chunk.
        initialQuery ??= query
        const result = await rpc(method, query, deviceId, relayTimeoutSeconds)
        assert.equal(result.ok, true, JSON.stringify(result.error))
        const packet = decode(result.result)
        assert.equal(packet.transcriptProtocolVersion, 2, 'Expected a versioned device transcript')
        return packet
      },
    },
  })
  assert.ok(initialQuery, 'The personal child must use the selected device RPC')
  assert.equal(child.taskId, address.taskId)
  assert.equal(child.threadId, childThreadId)
  assert.equal(child.fullContent, true)
  assert.ok(
    runtimeTranscriptBlocks(child).some(
      block => block.type === 'thinking' && block.content.includes(CHILD_INTERNAL)
    ),
    'The child device RPC must return the subagent reasoning'
  )
  assert.ok(
    child.turns.some(turn =>
      turn.items.some(item => item.type === 'assistant_text' && item.content.includes(CHILD_DONE))
    ),
    'The child device RPC must return the subagent completion'
  )
  const serialized = JSON.stringify(child)
  assert.ok(!serialized.includes(PARENT_PROMPT), 'The child device RPC leaked the parent prompt')
  assert.ok(!serialized.includes(PARENT_DONE), 'The child device RPC leaked the parent completion')

  const rows = mobile.chatReducer([], { type: 'replace', messages: child.messages })
  assert.ok(
    rows.some(row =>
      row.blocks?.some(block => block.type === 'thinking' && block.content.includes(CHILD_INTERNAL))
    ),
    'The mobile child timeline lost the selected agent reasoning'
  )
  assert.ok(
    rows.some(row => row.role === 'assistant' && row.content.includes(CHILD_DONE)),
    'The mobile child timeline lost the selected agent completion'
  )

  const peerId = peer.execution_target_id
  const denied = await rpc(
    'runtime.tasks.transcript',
    { ...initialQuery, deviceId: peerId },
    peerId
  )
  assert.equal(denied.ok, false, 'The unauthorized peer accepted a child thread RPC')
  assert.equal(denied.error?.code, 'remote_control_disabled')
  return initialQuery
}

// Verify personal device RPC and HTTP threadViewId reads with the same real subagent.
export function createMobileSubagentTranscript() {
  let sequence = 0
  let waits = 0

  return {
    async handleModel(headers, body, response) {
      const input = JSON.stringify(body.input)
      const isChild = isCollaborationSubagentRequest(headers) && input.includes(CHILD_PROMPT)
      const isParent = !isChild && input.includes(PARENT_PROMPT)
      if (!isChild && !isParent) return false
      let items
      if (isChild) {
        items = [
          reasoningTextItem('remote-subagent-child-reasoning', CHILD_INTERNAL),
          assistantMessage(CHILD_DONE),
        ]
      } else if (input.includes(CHILD_DONE)) {
        items = [assistantMessage(PARENT_DONE)]
      } else if (toolOutputText(body, SPAWN_CALL_ID) != null) {
        assert.ok(++waits <= 3, 'Parent did not receive the remote subagent result')
        items = selectedToolCall(
          `remote-subagent-wait-${waits}`,
          selectTool(body, 'wait_agent', { timeout_ms: 20_000 })
        )
      } else {
        items = selectedToolCall(
          SPAWN_CALL_ID,
          selectTool(body, 'spawn_agent', {
            task_name: 'remote_worker',
            message: CHILD_PROMPT,
          })
        )
      }
      const id = `remote-subagent-${++sequence}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...items, responseCompleted(id)]))
      return true
    },

    async verify({ cloud, mobile, rpc, route, peer, models, timeoutMs }) {
      const model = models.find(
        item => item.runtime === 'codex' && item.model_id === DEFAULT_MODEL_ID
      )
      assert.ok(model, 'The authorized APP catalog must expose the native E2E model')
      const modelSelection = {
        modelName: model.model_id,
        modelType: 'runtime',
        options: { runnerModelProvider: model.provider, collaborationMode: 'default' },
      }
      const taskId = randomUUID()
      const created = await fetchJson(
        `${cloud.backendUrl}/api/runtime-work/create`,
        cloud.authToken,
        {
          method: 'POST',
          body: JSON.stringify({
            schemaVersion: 2,
            deviceId: route,
            taskId,
            standaloneChatWorkspace: true,
            workspaceKind: 'chat',
            runtime: 'codex',
            message: PARENT_PROMPT,
            modelId: modelSelection.modelName,
            modelType: modelSelection.modelType,
            modelOptions: modelSelection.options,
            modelSelection,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        }
      )
      assert.ok(created.ok && created.body?.accepted === true, JSON.stringify(created))
      const address = {
        deviceId: route,
        taskId,
        workspacePath: created.body.workspacePath,
        runtime: 'codex',
      }
      const readRpcTranscript = async () => {
        const result = await rpc('runtime.tasks.transcript', address)
        assert.equal(result.ok, true, JSON.stringify(result.error))
        return decode(result.result)
      }
      const parentRpc = await until(
        readRpcTranscript,
        value =>
          JSON.stringify(value).includes(PARENT_DONE) &&
          Boolean(extractSubagentThreadId(value, value.threadId)),
        'The remote parent task did not persist its completed subagent thread identity',
        timeoutMs
      )
      await until(
        async () => {
          const listing = await rpc('runtime.tasks.list')
          assert.equal(listing.ok, true, JSON.stringify(listing.error))
          return (decode(listing.result).workspaces ?? [])
            .flatMap(workspace => workspace.tasks ?? [])
            .find(item => (item.taskId ?? item.localTaskId ?? item.id) === taskId)
        },
        value => value && value.running === false,
        'The remote subagent parent task did not settle before HTTP transcript checks',
        timeoutMs
      )
      const parentThreadId = parentRpc.threadId
      const childThreadId = extractSubagentThreadId(parentRpc, parentThreadId)
      assert.ok(parentThreadId, 'Parent transcript must expose its own threadId')
      assert.ok(childThreadId && childThreadId !== parentThreadId)
      assert.ok(
        !JSON.stringify(parentRpc).includes(CHILD_INTERNAL),
        'The parent device RPC leaked child-only reasoning'
      )
      const readHttpPacket = async (query, token = cloud.authToken) => {
        const response = await fetchJson(`${cloud.backendUrl}/api/runtime-work/transcript`, token, {
          method: 'POST',
          body: JSON.stringify(query),
          signal: AbortSignal.timeout(timeoutMs),
        })
        assert.equal(
          response.ok,
          true,
          `HTTP transcript read failed (${response.status}): ${JSON.stringify(response.body)}`
        )
        return response.body
      }
      const childRpcQuery = await verifyPersonalChildRpc({
        mobile,
        rpc,
        address: { ...address, threadId: parentThreadId },
        childThreadId,
        peer,
        post: readHttpPacket,
      })
      const readHttpTranscript = (params, token = cloud.authToken) =>
        readRuntimeTranscript(params, query => readHttpPacket(query, token))

      // Without threadViewId, even a stale threadId in the request body must stay on the parent thread.
      const parentHttp = await readHttpTranscript({
        ...address,
        threadId: childThreadId,
        includeFullContent: true,
      })
      assert.equal(parentHttp.threadId, parentThreadId)
      const parentSerialized = JSON.stringify(parentHttp)
      assert.ok(parentSerialized.includes(PARENT_DONE))
      assert.ok(parentSerialized.includes(PARENT_PROMPT))
      assert.ok(
        !parentSerialized.includes(CHILD_INTERNAL),
        'Parent transcript without threadViewId must not include child-only reasoning'
      )

      // Explicit threadViewId must override a parent threadId and return the subagent thread's own content without parent content.
      const childHttp = await readHttpTranscript({
        ...address,
        threadId: parentThreadId,
        threadViewId: childThreadId,
        includeFullContent: true,
      })
      assert.equal(childHttp.threadId, childThreadId)
      const childSerialized = JSON.stringify(childHttp)
      assert.ok(childSerialized.includes(CHILD_DONE))
      assert.ok(
        childSerialized.includes(CHILD_INTERNAL),
        'Explicit threadViewId must return child-only reasoning from the subagent thread'
      )
      assert.equal(
        childSerialized.includes(PARENT_DONE),
        false,
        'Subagent transcript must not include parent-only completion content'
      )
      assert.equal(
        childSerialized.includes(PARENT_PROMPT),
        false,
        'Subagent transcript must not include parent-only prompt content'
      )

      // Unauthorized peer installation must reject threadViewId reads.
      const peerDenied = await fetchJson(
        `${cloud.backendUrl}/api/runtime-work/transcript`,
        cloud.authToken,
        {
          method: 'POST',
          body: JSON.stringify({
            deviceId: peer.execution_target_id,
            taskId,
            threadViewId: childThreadId,
            includeFullContent: true,
            transcriptProtocolVersion: 2,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        }
      )
      assert.equal(
        peerDenied.status,
        403,
        'Unauthorized peer device must reject subagent threadViewId reads'
      )

      const { memberToken, projectSession } = await createProjectScopeFixture({
        cloud,
        route,
        address,
        parentThreadId,
        timeoutMs,
      })

      // Another account cannot read the owner's device or subagent thread directly.
      const nonOwnerDirect = await fetchJson(
        `${cloud.backendUrl}/api/runtime-work/transcript`,
        memberToken,
        {
          method: 'POST',
          body: JSON.stringify({
            ...address,
            threadViewId: childThreadId,
            includeFullContent: true,
            transcriptProtocolVersion: 2,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        }
      )
      assert.equal(
        nonOwnerDirect.status,
        404,
        'A non-owner user must not read another user device subagent thread'
      )

      // projectSession scope must ignore caller-supplied threadViewId and stay on the bound task.
      const scopedOwner = await readHttpTranscript({
        ...address,
        threadViewId: childThreadId,
        projectSession,
        includeFullContent: true,
      })
      assert.equal(
        scopedOwner.threadId,
        parentThreadId,
        'projectSession transcript reads must ignore caller-supplied threadViewId'
      )
      const scopedOwnerText = JSON.stringify(scopedOwner)
      assert.ok(scopedOwnerText.includes(PARENT_DONE))
      assert.ok(
        !scopedOwnerText.includes(CHILD_INTERNAL),
        'projectSession transcript reads must ignore threadViewId and not leak child-only thread content'
      )

      // Project membership must not grant access to another user's personal task or subagent thread.
      const memberScoped = await fetchJson(
        `${cloud.backendUrl}/api/runtime-work/transcript`,
        memberToken,
        {
          method: 'POST',
          body: JSON.stringify({
            ...address,
            threadViewId: childThreadId,
            projectSession,
            includeFullContent: true,
            transcriptProtocolVersion: 2,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        }
      )
      assert.equal(
        memberScoped.status,
        404,
        'Project membership must not authorize another user personal task or subagent thread'
      )
      assert.equal(
        memberScoped.body?.detail,
        'Project session binding not found',
        'Project membership denial must reach transcript ownership enforcement'
      )

      return { address, childThreadId, childRpcQuery }
    },
  }
}
