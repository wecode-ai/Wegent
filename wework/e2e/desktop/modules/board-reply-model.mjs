import { modelApplicationContextText } from './application-context-model.mjs'
import assert from 'node:assert/strict'
import { issueCommentFormSelector } from './issue-comment-selectors.mjs'
import { readPersistedRuntimeWorkTask } from './runtime-task-evidence.mjs'
import { createRequire } from 'node:module'
import { CLOUD_PUBLIC_MODEL_NAME } from './shared.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'
import { readProjectChatMessages } from './project-chat-snapshot.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  latestModelInputText,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'

const INITIAL = 'BOARD_REPLY_CLOUD_MODEL_INITIAL'
const INVALID_MODEL = 'BOARD_REPLY_CLOUD_MODEL_INVALID'
const REPLY = 'BOARD_REPLY_CLOUD_MODEL_CONTINUE'
const MEMBER_REPLY = 'BOARD_MEMBER_CONTINUE'
const PUBLIC_MODEL_ID = 'desktop-e2e-public-upstream-model'

async function requestJson(cloud, path, options = {}) {
  const response = await fetch(`${cloud.backendUrl}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${cloud.authToken}`, 'Content-Type': 'application/json' },
  })
  const body = await response.json()
  assert.equal(
    response.ok,
    true,
    `${options.method ?? 'GET'} ${path} returned ${response.status}: ${JSON.stringify(body.detail)}`
  )
  return body
}

async function verifyMemberReply(cloud, issue, rootId) {
  const privateAgent = await requestJson(
    cloud,
    `/api/v1/cloud-projects/${cloud.projectId}/chat-agents`,
    {
      method: 'POST',
      body: JSON.stringify({ name: `board-private-${process.pid}`, visibility: 'private' }),
    }
  )
  const userName = `board-member-${process.pid}`
  const password = 'board-member-e2e-password'
  const member = await requestJson(cloud, '/api/admin/users', {
    method: 'POST',
    body: JSON.stringify({ user_name: userName, password, role: 'user', auth_source: 'password' }),
  })
  await requestJson(cloud, `/api/v1/cloud-projects/${cloud.projectId}/members`, {
    method: 'POST',
    body: JSON.stringify({ user_id: member.id, role: 'Developer' }),
  })
  await requestJson(cloud, `/api/v1/loop-items/${issue.id}/collaborators`, {
    method: 'POST',
    body: JSON.stringify({ user_id: member.id }),
  })
  const login = await requestJson(cloud, '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ user_name: userName, password }),
  })
  const memberCloud = { ...cloud, ownerAuthToken: cloud.authToken, authToken: login.access_token }
  const agents = await requestJson(
    memberCloud,
    `/api/v1/cloud-projects/${cloud.projectId}/chat-agents`
  )
  assert.ok(
    !agents.some(agent => agent.id === privateAgent.id),
    'The regression member must not see the admin-only agent'
  )
  assert.ok(
    agents.some(agent => agent.id === cloud.agentId),
    'The regression member must see the shared project agent'
  )
  const privateAssignment = await fetch(
    `${cloud.backendUrl}/api/v1/cloud-projects/${cloud.projectId}/loop-items`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${login.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Private Agent assignment must be denied',
        assignee_agent_id: privateAgent.id,
      }),
    }
  )
  assert.equal(privateAssignment.status, 403, 'A member must not use the private agent')
  const { io } = createRequire(
    new URL('../../../../packages/chat-core/package.json', import.meta.url)
  )(process.env.WEWORK_E2E_SOCKET_IO_CLIENT || 'socket.io-client')
  const socket = io(`${cloud.backendUrl}/wework-runtime`, {
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token: login.access_token },
    autoConnect: false,
    forceNew: true,
    reconnection: false,
  })
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('connect_error', reject)
      socket.connect()
    })
    const sent = await socket.timeout(10_000).emitWithAck('wework:project_chat:message:send', {
      projectId: cloud.projectId,
      taskId: issue.id,
      clientMessageId: crypto.randomUUID(),
      content: MEMBER_REPLY,
      replyToMessageId: rootId,
      mentions: [],
    })
    assert.equal(sent.ok, true)
    const execution = await socket
      .timeout(10_000)
      .emitWithAck('wework:project_chat:comment:execute', {
        projectId: cloud.projectId,
        taskId: issue.id,
        triggerMessageId: sent.result.messageId,
      })
    assert.equal(execution.ok, true, execution.error?.message)
    return memberCloud
  } finally {
    socket.disconnect()
  }
}

async function submitBoardComment(control, form, value) {
  // A fresh client can see the previous run before the desktop composer is ready again.
  const editor = `${form} [data-testid="cloud-task-activity-composer"][contenteditable="true"]`
  await control.command('waitFor', editor, { visible: true })
  await control.command('fill', editor, { value })
  await control.command('waitFor', `${form} [data-testid="send-message-button"]`, {
    visible: true,
    enabled: true,
  })
  await control.command('press', editor, { key: 'Enter' })
}

async function readPersistedExecutions(
  { backendUrl, authToken, ownerAuthToken, projectId, queryDatabase },
  taskId,
  prompts,
  timeoutMs,
  expectedStatus = null,
  expectedPublicReply = null
) {
  const { io } = createRequire(
    new URL('../../../../packages/chat-core/package.json', import.meta.url)
  )(process.env.WEWORK_E2E_SOCKET_IO_CLIENT || 'socket.io-client')
  const socket = io(`${backendUrl}/wework-runtime`, {
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token: authToken },
    autoConnect: false,
    forceNew: true,
    reconnection: false,
    timeout: timeoutMs,
  })
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('connect_error', reject)
      socket.connect()
    })
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const ack = await socket.timeout(timeoutMs).emitWithAck('wework:project_chat:subscribe', {
        projectId,
        taskId,
        afterSequence: 0,
      })
      assert.equal(ack.ok, true, 'A new client must be able to read persisted execution states')
      const messages = ack.result.messages
      // Activity events persist identity and status; the runtime owns the transcript.
      const runs = prompts.map(prompt => {
        const trigger = messages.find(
          message => message.sender.type === 'user' && message.content === prompt
        )
        return trigger
          ? messages.find(
              message =>
                message.sender.type === 'agent' && message.triggerMessageId === trigger.messageId
            )
          : undefined
      })
      if (
        runs.every(
          message =>
            message &&
            (expectedStatus === 'failed' || message.runtimeAddress?.taskId) &&
            (!expectedStatus ||
              (message.status === expectedStatus &&
                message.metadata.run_status === expectedStatus)) &&
            (!expectedPublicReply ||
              message.metadata.public_execution_reply === expectedPublicReply)
        )
      )
        return runs
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    const cloud = { backendUrl, authToken }
    const [devices, executions] = await Promise.all([
      requestJson({ ...cloud, authToken: ownerAuthToken ?? authToken }, '/api/devices/online'),
      requestJson(cloud, `/api/v1/cloud-projects/${projectId}/executions?include_terminal=true`),
    ])
    const queueRows = queryDatabase
      ? await queryDatabase(
          `SELECT id, executor_owner_user_id, assigner_user_id, execution_environment,
                  execution_device_id, runtime_device_id, dispatch_device_id, next_dispatch_at,
                  status, error_message, observed_state, sync_state
           FROM loop_item_executions WHERE loop_item_id = %s ORDER BY id`,
          [taskId]
        ).catch(error => ({ error: String(error) }))
      : null
    console.error(
      '[board-reply-model] Runtime delivery diagnostics',
      JSON.stringify({
        queueRows,
        devices: devices.items.map(device => ({
          id: device.id,
          deviceId: device.device_id,
          type: device.device_type,
          instance: device.runtime_instance_id,
          used: device.slot_used,
          limit: device.slot_max,
        })),
        executions: executions.items.map(execution => ({
          id: execution.id,
          status: execution.status,
          deviceId: execution.executionDeviceId,
          runtimeDeviceId: execution.runtimeDeviceId,
          runtimeTaskId: execution.runtimeTaskId,
          approvalStatus: execution.approvalStatus,
          error: execution.errorMessage,
        })),
      })
    )
    const expected = expectedPublicReply ? ` with public reply ${expectedPublicReply}` : ''
    assert.fail(
      `A fresh client could not read persisted executions for ${prompts.join(', ')}${expected}`
    )
  } finally {
    socket.disconnect()
  }
}

async function verifyExecutionDetail(control, scope, run, expectedText, timeoutMs) {
  const badge = scope(`[data-testid="cloud-task-activity-execution-badge-${run.messageId}"]`)
  // Activity visibility precedes delivery of its runtime address to the renderer.
  await control.command('scrollIntoView', badge)
  await control.command('clickWhenEnabled', badge, { timeoutMs })
  const conversation = scope('[data-testid="ai-chat-modal"]')
  await control.command('waitFor', conversation, {
    text: expectedText,
    timeoutMs,
  })
  const modelSelector = `${conversation} [data-testid="model-selector-button"]`
  await control.command('waitFor', modelSelector, {
    text: PUBLIC_MODEL_ID,
    timeoutMs,
  })
  assert.doesNotMatch(
    await control.command('getText', modelSelector),
    /选择模型|Select model/u,
    'An executed Issue must display its recorded runtime model instead of a placeholder'
  )
  const completedDialog = JSON.parse(await control.command('snapshot', conversation))
  assert.ok(
    completedDialog.testIds.includes('ai-chat-open-runtime-task'),
    'The execution must open its full task in the right conversation drawer'
  )
  assert.ok(
    !completedDialog.testIds.includes('runtime-execution-detail-overlay'),
    'The removed execution overlay must not open from Collaboration'
  )
  await control.command('click', scope('[data-testid="ai-chat-modal-close"]'))
  await control.command('scrollIntoView', badge)
  await control.command('waitFor', `${badge}[data-status="succeeded"]`, { timeoutMs })
  return badge
}

export function createBoardReplyModelRegression({
  executorHome,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  let active = false
  let linkedIssueTask = null
  const upstreamModels = new Map()

  return {
    holdLinkedIssueTask(projectId, issue) {
      let release
      const held = new Promise(resolve => {
        release = resolve
      })
      linkedIssueTask = { projectId, issue, held, requests: [] }
      return { requests: linkedIssueTask.requests, release }
    },

    async handleHttp(request, response, url) {
      if (
        (!active && !linkedIssueTask) ||
        request.method !== 'POST' ||
        !['/v1/responses', '/responses'].includes(url.pathname)
      ) {
        return false
      }
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const text = latestModelInputText(body)
      if (!active && linkedIssueTask) {
        const { projectId, issue, held, requests } = linkedIssueTask
        const context = modelApplicationContextText(body, 'projectSpaceIssue')
        assert.ok(context.includes(projectId), 'The linked Task lost its project context')
        assert.ok(context.includes(issue.id), 'The linked Task lost its Issue context')
        assert.ok(context.includes(issue.title), 'The linked Task lost its contextual Issue title')
        assert.ok(
          text.includes(`wework-issue://${projectId}/${issue.id}`),
          'The linked Task lost its Issue reference'
        )
        assert.ok(text.includes(issue.title), 'The linked Task lost its Issue title')
        requests.push(body)
        const id = 'collaboration-linked-issue-task'
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.write(createSse([responseCreated(id)]))
        await held
        response.end(
          createSse([
            assistantMessage('COLLABORATION_LINKED_ISSUE_TASK_COMPLETE'),
            responseCompleted(id),
          ])
        )
        return true
      }
      const marker = text.includes(MEMBER_REPLY)
        ? MEMBER_REPLY
        : text.includes(REPLY)
          ? REPLY
          : text.includes(INITIAL)
            ? INITIAL
            : null
      if (marker) upstreamModels.set(marker, body.model)
      const id = `board-reply-model-${Date.now()}`
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.end(
        createSse([
          responseCreated(id),
          ...(marker ? [assistantMessage(`${marker}_DONE`)] : []),
          responseCompleted(id),
        ])
      )
      return true
    },

    async verify(control, issue, scope, cloud) {
      upstreamModels.clear()
      active = true
      try {
        const activity = scope(`[data-testid="cloud-task-activity-${issue.id}"]`)
        const form = scope(issueCommentFormSelector(issue.id))
        const agents = await requestJson(
          cloud,
          `/api/v1/cloud-projects/${cloud.projectId}/chat-agents`
        )
        const agent = agents.find(item => item.id === cloud.agentId)
        assert.ok(agent, 'The configured agent must exist')
        const devices = await requestJson(cloud, '/api/devices/online')
        const device = devices.items.find(item => item.device_type === 'app')
        assert.ok(device, 'The real desktop executor must be registered')
        const environment = await requestJson(
          cloud,
          `/api/v1/cloud-projects/${cloud.projectId}/execution-environments`,
          { method: 'POST', body: JSON.stringify({ device_id: device.id }) }
        )
        assert.ok(
          environment.device_key,
          'The project execution environment must have a device key'
        )
        const configured = await requestJson(
          cloud,
          `/api/v1/cloud-projects/${cloud.projectId}/chat-agents/${agent.id}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              version: agent.version,
              model: CLOUD_PUBLIC_MODEL_NAME,
              modelType: 'public',
              modelOptions: {},
              executionMode: 'auto',
              executionDeviceId: environment.device_key,
            }),
          }
        )
        await submitBoardComment(control, form, INVALID_MODEL)
        const [failedRun] = await readPersistedExecutions(
          cloud,
          issue.id,
          [INVALID_MODEL],
          uiTimeoutMs,
          'failed'
        )
        assert.ok(
          JSON.stringify(failedRun).includes('Cloud model identity is incomplete'),
          'The execution must preserve the preflight failure reason'
        )
        const catalog = await requestJson(
          cloud,
          '/api/models/unified?scope=all&model_category_type=llm&client_origin=wework'
        )
        const model = catalog.data.find(
          item => item.name === CLOUD_PUBLIC_MODEL_NAME && item.type === 'public'
        )
        assert.ok(model?.namespace, 'The cloud model must expose its namespace')
        assert.equal(typeof model.resourceUserId, 'number')
        await requestJson(
          cloud,
          `/api/v1/cloud-projects/${cloud.projectId}/chat-agents/${agent.id}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              version: configured.version,
              modelOptions: {
                weworkCloudModelNamespace: model.namespace,
                weworkCloudModelResourceUserId: String(model.resourceUserId),
              },
            }),
          }
        )
        await submitBoardComment(control, form, INITIAL)
        const [initialRun] = await readPersistedExecutions(cloud, issue.id, [INITIAL], uiTimeoutMs)
        // A persisted dispatch address precedes native session/MCP startup on Windows.
        // Establish runtime readiness before applying the separate UI response budget.
        await waitForValue(
          () => upstreamModels.has(INITIAL),
          Boolean,
          'The native board execution did not reach its configured cloud model',
          workbenchReadyTimeoutMs
        )
        const initialBadge = await verifyExecutionDetail(
          control,
          scope,
          initialRun,
          `${INITIAL}_DONE`,
          uiTimeoutMs
        )
        const initialMessage = scope(
          `[data-testid="cloud-task-activity-message-${initialRun.messageId}"]`
        )
        const copyMarkdown = scope(
          `[data-testid="cloud-task-activity-copy-markdown-${initialRun.messageId}"]`
        )
        await control.command('scrollIntoView', initialMessage)
        try {
          await control.command('waitFor', initialMessage, {
            text: `${INITIAL}_DONE`,
            timeoutMs: uiTimeoutMs,
          })
        } catch (error) {
          const [persisted] = await readProjectChatMessages(
            cloud,
            issue.id,
            uiTimeoutMs,
            initialRun.messageId
          ).catch(() => [])
          console.error('[board-reply-model] Discussion reply diagnostics', {
            messageId: initialRun.messageId,
            persistedStatus: persisted?.status,
            traceState: persisted?.traceState,
            hasTraceRef: Boolean(persisted?.traceRef),
            hasExpectedPublicReply:
              typeof persisted?.metadata?.public_execution_reply === 'string' &&
              persisted.metadata.public_execution_reply.includes(`${INITIAL}_DONE`),
          })
          throw error
        }
        await control.command('waitFor', copyMarkdown, { visible: true, timeoutMs: uiTimeoutMs })
        const [persistedReply] = await readProjectChatMessages(
          cloud,
          issue.id,
          uiTimeoutMs,
          initialRun.messageId
        )
        assert.equal(persistedReply?.messageId, initialRun.messageId)
        const expectedMarkdown = persistedReply.metadata?.public_execution_reply
        assert.ok(
          typeof expectedMarkdown === 'string' && expectedMarkdown.trim(),
          'The authorized Issue message read must contain the persisted public reply Markdown'
        )
        await control.command('clickWhenEnabled', copyMarkdown, { timeoutMs: uiTimeoutMs })
        await control.command('waitFor', copyMarkdown, { text: '已复制', timeoutMs: uiTimeoutMs })
        assert.equal(
          await control.command('getClipboardText', ''),
          expectedMarkdown,
          'Issue reply copy did not send the complete agent Markdown through the Electron clipboard'
        )

        const original = readPersistedRuntimeWorkTask(
          executorHome,
          initialRun.runtimeAddress.taskId
        )
        assert.ok(original, 'The board comment did not create a persisted runtime task')
        assert.equal(original.local_task_id, initialRun.runtimeAddress.taskId)
        assert.equal(original.runtime_handle.origin.loopItemId, issue.id)
        const selection = original.runtime_handle.modelSelection
        assert.equal(selection.modelName, CLOUD_PUBLIC_MODEL_NAME)
        assert.equal(selection.modelType, 'public')
        const rootId = original.runtime_handle.origin.rootCommentId
        assert.ok(rootId, 'The runtime task has no owning comment')
        assert.equal(rootId, initialRun.triggerMessageId)
        await control.command(
          'click',
          `${activity} [data-testid="cloud-task-activity-reply-toggle-${rootId}"]`
        )
        await submitBoardComment(control, scope('[data-testid="issue-reply-composer"]'), REPLY)
        const [replyRun] = await readPersistedExecutions(cloud, issue.id, [REPLY], uiTimeoutMs)
        assert.deepEqual(replyRun.runtimeAddress, initialRun.runtimeAddress)
        await verifyExecutionDetail(control, scope, replyRun, `${REPLY}_DONE`, uiTimeoutMs)
        await control.command('scrollIntoView', initialBadge)
        await control.command('waitFor', `${initialBadge}[data-status="succeeded"]`, {
          timeoutMs: uiTimeoutMs,
        })
        const continued = readPersistedRuntimeWorkTask(executorHome, original.local_task_id)
        assert.ok(continued, 'The original board runtime task disappeared after replying')
        assert.equal(continued.local_task_id, original.local_task_id)
        assert.equal(continued.thread_id, original.thread_id)
        assert.deepEqual(continued.runtime_handle.modelSelection, selection)
        assert.equal(upstreamModels.get(INITIAL), PUBLIC_MODEL_ID)
        assert.equal(upstreamModels.get(REPLY), PUBLIC_MODEL_ID)
        const persisted = await readPersistedExecutions(
          cloud,
          issue.id,
          [INITIAL, REPLY],
          uiTimeoutMs,
          'completed'
        )
        assert.deepEqual(
          persisted.map(run => run.messageId),
          [initialRun.messageId, replyRun.messageId]
        )
        const memberCloud = await verifyMemberReply(cloud, issue, rootId)
        // The member's execute acknowledgment can precede dispatch to the owner's device
        // and thread/resume. Keep the scenario model active through that handoff.
        await waitForValue(
          () => upstreamModels.has(MEMBER_REPLY),
          Boolean,
          'The member reply did not reach the configured model on the owner’s task',
          20_000
        )
        const [memberRun] = await readPersistedExecutions(
          memberCloud,
          issue.id,
          [MEMBER_REPLY],
          uiTimeoutMs,
          'completed',
          `${MEMBER_REPLY}_DONE`
        )
        assert.deepEqual(memberRun.runtimeAddress, initialRun.runtimeAddress)
        const transcriptPath = '/api/runtime-work/transcript'
        const transcriptRequest = {
          method: 'POST',
          body: JSON.stringify({
            ...memberRun.runtimeAddress,
            projectSession: { projectId: String(cloud.projectId), issueId: issue.id },
          }),
        }
        const denied = await fetch(`${memberCloud.backendUrl}${transcriptPath}`, {
          ...transcriptRequest,
          headers: {
            Authorization: `Bearer ${memberCloud.authToken}`,
            'Content-Type': 'application/json',
          },
        })
        assert.equal(denied.status, 404, 'An Issue member must not read the owner’s native history')
        const transcript = await requestJson(cloud, transcriptPath, transcriptRequest)
        assert.equal(transcript.taskId, initialRun.runtimeAddress.taskId)
        assert.ok(
          JSON.stringify(transcript.turns).includes(`${MEMBER_REPLY}_DONE`),
          'The owner’s original native history must contain the continued reply'
        )
        assert.equal(upstreamModels.get(MEMBER_REPLY), PUBLIC_MODEL_ID)
      } finally {
        active = false
      }
    },
  }
}
