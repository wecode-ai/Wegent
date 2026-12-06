import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { requestJson } from '../modules/collaboration-cloud-story-checks.mjs'
import { withCloudRuntimeRequest } from '../modules/cloud-runtime-request.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { modelRequestTexts } from '../modules/model-tool-output.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  handleModelMaintenanceRequest,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectedToolCall,
  selectTool,
} from '../modules/response-protocol.mjs'
import { DEFAULT_MODEL_ID, REMOTE_DOCKER_DEVICE_ID } from '../modules/shared.mjs'
import {
  configureFirstProjectExecutionEnvironment,
  createLocalCollaborationProject,
} from '../modules/workspace-flows.mjs'
import { waitForValue, withTimeout } from '../modules/wait.mjs'

const ACTIVE_PROJECT_CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const marker = 'WEWORK_ISSUE_REPLY_REJECTION'
const questionText = 'Which build should this Issue ship?'
const refusedText = 'WEWORK_REJECT_THIS_REPLY'
const acceptedText = 'WEWORK_SHIP_THE_INTERNAL_BUILD'
const questionCall = 'issue-rejection-question'
const cancellation = 'send was cancelled before executor dispatch'

function codexModel(catalog) {
  const model = catalog.models.find(
    candidate => candidate.runtime === 'codex' && candidate.is_default
  )
  assert.ok(model, 'The real Executor must advertise its default Codex model')
  return { runtime: model.runtime, provider: model.provider, model_id: model.model_id }
}

async function localIssue(control, owner, timeout) {
  const rpc = (method, params) => requestExecutor(control, method, params, timeout)
  const name = `${marker}-local-${process.pid}`
  await ensureExperimentalFeaturesEnabled(control)
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-board"]')
  await createLocalCollaborationProject(control, ACTIVE_PROJECT_CONTENT, name)
  await configureFirstProjectExecutionEnvironment(control, ACTIVE_PROJECT_CONTENT, timeout)
  const project = (await rpc('projects.list', {})).find(candidate => candidate.name === name)
  assert.ok(project)
  const model = codexModel(await rpc('runtime.runner.catalog', {}))
  const agent = await rpc('chat_agents.create', {
    project_id: project.id,
    agent: {
      name: marker,
      runtime: 'codex',
      execution_mode: 'auto',
      created_by_user_id: 0,
      execution_policy: { mode: 'project_pool' },
      model_policy: { mode: 'fixed', model },
    },
  })
  const issue = await rpc('todos.create', {
    project_id: project.id,
    todo: { title: marker, description: marker },
  })
  const scope = { project_id: project.id, task_id: issue.id }
  return {
    route: 'local',
    rpc,
    questions: async () => (await rpc('todos.humanRequests.list', scope)).items,
    assign: question =>
      rpc('todos.humanRequests.assign', {
        ...scope,
        request_id: question.id,
        version: question.version,
        recipient_user_id: owner.id,
        recipient_name: owner.user_name,
      }),
    save: async (content, replyTo) =>
      (
        await rpc('todos.comment.create', {
          comment: {
            ...scope,
            client_message_id: randomUUID(),
            sender_type: 'user',
            sender_id: String(owner.id),
            sender_name: owner.user_name,
            content,
            reply_to_message_id: replyTo,
            metadata: {
              mentions: replyTo ? [] : [{ type: 'agent', id: agent.id, label: agent.name }],
            },
          },
        })
      ).message_id,
    execute: (message, question) =>
      rpc('executions.enqueue', {
        ...scope,
        agent_id: agent.id,
        trigger_message_id: message,
        payload: question ? { human_request_id: question.id } : { message: marker },
      }),
    executions: async () =>
      (
        await rpc('executions.list', {
          project_id: project.id,
          include_terminal: true,
        })
      )
        .filter(row => row.loop_item_id === issue.id)
        .map(row => ({
          id: row.id,
          status: row.status,
          error: row.error_message,
          task: row.runtime_task_id,
          trigger: row.runtime_payload?.trigger_message_id,
        })),
  }
}

async function withProjectChat(cloud, timeout, use) {
  const { io } = createRequire(
    new URL('../../../../packages/chat-core/package.json', import.meta.url)
  )(process.env.WEWORK_E2E_SOCKET_IO_CLIENT || 'socket.io-client')
  const socket = io(`${cloud.backendUrl}/wework-runtime`, {
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token: cloud.authToken },
    autoConnect: false,
    forceNew: true,
    reconnection: false,
    timeout,
  })
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('connect_error', reject)
      socket.connect()
    })
    const emit = async (event, data) => {
      const ack = await socket.timeout(timeout).emitWithAck(event, data)
      assert.equal(ack.ok, true, `${event}: ${JSON.stringify(ack.error)}`)
      return ack.result
    }
    return await use(emit, socket)
  } finally {
    socket.disconnect()
  }
}

async function remoteIssue(cloud, owner, rpc, emit, socket, request) {
  const remote = await cloud.waitForDeviceType(REMOTE_DOCKER_DEVICE_ID, 'remote')
  const workspace = await request('/api/v1/workspaces', { name: `${marker}-remote` })
  const project = await request('/api/v1/cloud-projects', {
    workspace_id: workspace.id,
    name: `${marker}-remote`,
    task_provider: 'local',
  })
  await request(`/api/v1/workspaces/${workspace.id}/execution-environments`, {
    device_id: remote.id,
  })
  await request(`/api/v1/cloud-projects/${project.id}/execution-environments`, {
    device_id: remote.id,
  })
  const agent = await request(`/api/v1/cloud-projects/${project.id}/chat-agents`, {
    name: marker,
    runtime: 'codex',
    execution_mode: 'auto',
    execution_policy: { mode: 'fixed', environment_id: String(remote.id) },
    model_policy: {
      mode: 'fixed',
      model: { ...codexModel(await rpc('runtime.runner.catalog', {})), source: 'native' },
    },
  })
  const issue = await request(`/api/v1/cloud-projects/${project.id}/loop-items`, {
    title: marker,
    description: marker,
  })
  const scope = { projectId: String(project.id), taskId: String(issue.id) }
  const reopenedNotification = Promise.withResolvers()
  socket.on('wework:loop_item:changed', change => {
    if (
      String(change.projectId) === scope.projectId &&
      String(change.itemId) === scope.taskId &&
      change.reason === 'human_reply_rejected'
    ) {
      reopenedNotification.resolve(change)
    }
  })
  const questionsPath = `/api/v1/loop-items/${issue.id}/human-requests`
  return {
    route: 'remote',
    expectedDevice: REMOTE_DOCKER_DEVICE_ID,
    waitForReopeningNotification: () =>
      withTimeout(
        reopenedNotification.promise,
        35_000,
        'The Issue recipient did not receive the reopening notification over Socket.IO'
      ),
    rpc,
    questions: async () => (await request(questionsPath)).items,
    assign: question =>
      request(
        `${questionsPath}/${question.id}`,
        {
          version: question.version,
          recipient_user_id: owner.id,
          blocks_progress: question.blocks_progress,
        },
        'PUT'
      ),
    save: async (content, replyTo) =>
      (
        await emit('wework:project_chat:message:send', {
          ...scope,
          content,
          clientMessageId: randomUUID(),
          replyToMessageId: replyTo,
          mentions: replyTo ? [] : [{ type: 'agent', id: String(agent.id), label: agent.name }],
        })
      ).messageId,
    execute: (triggerMessageId, question) =>
      emit('wework:project_chat:comment:execute', {
        ...scope,
        triggerMessageId,
        humanRequestId: question?.id,
      }),
    executions: () =>
      cloud.queryDatabase(
        "SELECT id,status,error_message AS error,runtime_task_id AS task, JSON_UNQUOTE(JSON_EXTRACT(execution_payload,'$.origin_context.comment_trigger_message_id')) AS `trigger` FROM loop_item_executions WHERE loop_item_id=%s ORDER BY id",
        [issue.id]
      ),
  }
}

async function verifyQueuedReplies(fixture, wait, root, task, originalThreadId, queue) {
  const [firstReply, secondReply] = queue.replies
  const first = await fixture.save(firstReply, root)
  let second
  try {
    await fixture.execute(first)
    await wait(
      () => queue.turns,
      turns => turns.length === 1,
      'The first queued reply did not reach the model'
    )
    second = await fixture.save(secondReply, root)
    await fixture.execute(second)
    await wait(
      fixture.executions,
      rows => rows.find(row => row.trigger === second),
      'The second reply was not admitted while the first turn was held'
    )
    assert.deepEqual(queue.turns, [firstReply])
  } finally {
    queue.release.resolve()
  }
  const replies = await wait(
    fixture.executions,
    rows => {
      const turns = [first, second].map(id => rows.find(row => row.trigger === id))
      return turns.every(row => row?.status === 'completed') ? turns : false
    },
    'The two queued replies did not complete'
  )
  assert.deepEqual(
    replies.map(row => row.task),
    [task, task]
  )
  assert.deepEqual(queue.turns, queue.replies)
  const transcript = await wait(
    () => fixture.rpc('runtime.tasks.transcript', { taskId: task, refresh: true, limit: 20 }),
    value => {
      const turns = queue.replies.map(reply =>
        value.messages?.find(
          row => row.role === 'assistant' && row.content === 'Completed: ' + reply
        )
      )
      return turns.every(row => row?.turnId) ? turns : false
    },
    'The original task transcript did not contain both completed turns'
  )
  const turnIds = transcript.map(row => row.turnId)
  assert.notEqual(turnIds[0], turnIds[1])
  const current = (await fixture.rpc('runtime.tasks.get', { taskId: task })).task
  assert.equal(current.threadId, originalThreadId)
  return { first, second, modelOrder: queue.turns, turnIds }
}

async function verifyReply(fixture, wait, queue) {
  const root = await fixture.save(`${marker} ${fixture.route}`)
  await fixture.execute(root)
  const question = await wait(
    fixture.questions,
    items => items.find(item => item.root_comment_id === root),
    'Native Issue question was not persisted'
  )
  if (fixture.expectedDevice) assert.equal(question.runtime_device_id, fixture.expectedDevice)
  const task = question.runtime_task_id
  const readTask = async () => (await fixture.rpc('runtime.tasks.get', { taskId: task })).task
  const original = await wait(
    readTask,
    item => Boolean(item && !item.running && item.threadId),
    'Original native thread did not become idle'
  )
  const assigned = await fixture.assign(question)
  assert.equal(assigned.status, 'pending')
  const rejectedId = await fixture.save(refusedText, root)
  const cancelled = await fixture.rpc('runtime.tasks.cancel', {
    taskId: task,
    clientUserMessageId: rejectedId,
  })
  assert.equal(cancelled.success, true)
  await fixture.execute(rejectedId, assigned)
  const failed = await wait(
    fixture.executions,
    rows => rows.find(row => row.trigger === rejectedId && row.status === 'failed'),
    'Executor did not refuse the first reply'
  )
  assert.ok(failed.error?.includes(cancellation), JSON.stringify(failed))
  assert.equal(failed.task, task)
  const readQuestion = async () => (await fixture.questions()).find(item => item.id === question.id)
  const notification = await fixture.waitForReopeningNotification?.()
  const reopened = await wait(
    readQuestion,
    item => item?.status === 'pending' && item.delivery_error === 'rejected',
    'Rejected reply did not reopen the question'
  )
  assert.equal(reopened.answer_message_id, null)
  assert.equal(reopened.events.filter(event => event.type === 'delivery_rejected').length, 1)

  await fixture.execute(rejectedId, reopened)
  assert.deepEqual(await readQuestion(), reopened)
  const retryId = await fixture.save(acceptedText, root)
  await fixture.execute(retryId, reopened)
  const accepted = await wait(
    readQuestion,
    item => item?.status === 'resolved' && item.answer_message_id === retryId,
    'The same question did not accept a new reply'
  )
  await fixture.execute(rejectedId, accepted)
  assert.deepEqual(await readQuestion(), accepted)
  const executions = await fixture.executions()
  assert.equal(executions.filter(row => row.trigger === rejectedId).length, 1)
  const resumed = await wait(
    fixture.executions,
    rows => rows.find(row => row.trigger === retryId && row.status === 'completed'),
    'The resumed execution did not finish'
  )
  assert.equal(resumed.task, task)
  assert.equal((await readTask()).threadId, original.threadId)
  const queuedReplies = await verifyQueuedReplies(
    fixture,
    wait,
    root,
    task,
    original.threadId,
    queue
  )
  return {
    route: fixture.route,
    task,
    threadId: original.threadId,
    rejectedId,
    retryId,
    rejectionEvents: 1,
    notification,
    queuedReplies,
  }
}

export function createDesktopScenario({
  executorHome,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  resultDir,
}) {
  let cloud
  let owner
  let active = false
  let acceptedRequests = 0
  const queues = new Map()
  const verifyRoute = (fixture, wait) => {
    const replies = [
      'WEWORK_ISSUE_QUEUE_FIRST_' + fixture.route,
      'WEWORK_ISSUE_QUEUE_SECOND_' + fixture.route,
    ]
    const queue = { replies, turns: [], release: Promise.withResolvers() }
    for (const reply of replies) queues.set(reply, queue)
    return verifyReply(fixture, wait, queue)
  }
  const request = (path, body, method = body ? 'POST' : 'GET') =>
    requestJson(cloud.backendUrl, cloud.authToken, path, {
      method,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
  return {
    requiresCloudEnvironment: true,
    cloudModelCatalogOverrides: [DEFAULT_MODEL_ID, 'wework-gpt-5.6-sol', 'wework-gpt-6.1-sol'].map(
      slug => ({ slug, fields: { experimental_supported_tools: ['request_user_input_async'] } })
    ),
    async prepareApp() {
      await mkdir(join(executorHome, 'capabilities'), { recursive: true })
      await writeFile(
        join(executorHome, 'capabilities', 'model-catalog-overrides.json'),
        JSON.stringify([
          {
            slug: DEFAULT_MODEL_ID,
            fields: { experimental_supported_tools: ['request_user_input_async'] },
          },
        ])
      )
      await rm(join(executorHome, 'codex', 'models_cache.json'), { force: true })
    },
    async prepareCloud(environment) {
      cloud = environment
      await request('/api/admin/setup-complete', {})
      owner = await request('/api/users/me')
    },
    setCloudEnvironment(environment) {
      cloud = environment
    },
    async handleHttp(request, response, url) {
      if (
        !active ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(request)
      if (
        handleEmptyReplyPrediction(body, response) ||
        handleModelMaintenanceRequest(body, response)
      )
        return true
      const text = modelRequestTexts(body)
      const latestUser = Array.isArray(body.input)
        ? body.input.findLast(item => item.role === 'user')
        : undefined
      const latestText = latestUser ? modelRequestTexts({ input: [latestUser] }) : text
      const queuedReply = [...queues.keys()].find(reply => latestText.includes(reply))
      if (
        !queuedReply &&
        !text.includes(marker) &&
        !text.includes(acceptedText) &&
        !text.includes(refusedText)
      )
        return false
      assert.ok(
        !text.includes(refusedText),
        'Pre-dispatch refusal must prevent a model call with the first reply'
      )
      let events
      if (queuedReply) {
        const queue = queues.get(queuedReply)
        queue.turns.push(queuedReply)
        if (queuedReply === queue.replies[0]) await queue.release.promise
        events = [assistantMessage('Completed: ' + queuedReply)]
      } else if (text.includes(acceptedText)) {
        acceptedRequests += 1
        events = [assistantMessage('The owning Issue thread accepted the internal build decision.')]
      } else if (requestContainsToolOutput(body, questionCall)) {
        events = [assistantMessage('The question is persisted, waiting for the Issue recipient.')]
      } else {
        events = selectedToolCall(
          questionCall,
          selectTool(body, 'request_user_input_async', {
            questions: [{ title: questionText, options: ['Internal build', 'Public build'] }],
          })
        )
      }
      const id = randomUUID()
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      const wait = (read, predicate, reason) =>
        waitForValue(read, predicate, reason, modelResponseTimeoutMs)
      active = true
      const evidence = [await verifyRoute(await localIssue(control, owner, uiTimeoutMs), wait)]
      assert.equal(acceptedRequests, 1, 'The local Executor must continue exactly once')
      await withProjectChat(cloud, uiTimeoutMs, (emit, socket) =>
        withCloudRuntimeRequest(cloud, async remoteRequest => {
          const remoteRpc = (method, params) =>
            remoteRequest(method, params, REMOTE_DOCKER_DEVICE_ID)
          evidence.push(
            await verifyRoute(
              await remoteIssue(cloud, owner, remoteRpc, emit, socket, request),
              wait
            )
          )
        })
      )
      assert.equal(acceptedRequests, 2, 'The remote Executor must add exactly one continuation')
      await writeFile(
        join(resultDir, 'issue-reply-rejection-evidence.json'),
        JSON.stringify(evidence, null, 2)
      )
    },
  }
}
