import assert from 'node:assert/strict'
import { statSync, readFileSync, writeFileSync } from 'node:fs'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readConversationEventReceipt } from './conversation-event-receipt.mjs'
import { readPersistedRuntimeWorkTask } from './runtime-task-evidence.mjs'

export const SCOPED_CONNECTION_EVENT_TOOLS = [
  'cancel_connection_event_subscription',
  'list_connection_event_providers',
  'list_connection_event_resources',
  'list_connection_event_subscriptions',
  'subscribe_connection_events',
]

const FORBIDDEN_PERSONAL_CONTROL_TOOLS = [
  'continue_conversation',
  'create_automation',
  'create_conversation',
  'describe_capability',
  'get_control_context',
  'invoke_capability',
  'list_capabilities',
  'list_conversations',
  'list_devices',
  'read_conversation',
  'search_conversations',
]

function promptText(message) {
  if (typeof message?.content === 'string') return message.content
  return (message?.content ?? []).map(part => part?.text ?? '').join('\n')
}

function parseJsonObject(text) {
  if (typeof text !== 'string') return null
  const parse = raw => {
    try {
      return JSON.parse(raw)
    } catch {
      const start = raw.indexOf('{')
      const end = raw.lastIndexOf('}')
      if (start >= 0 && end > start) {
        try {
          return JSON.parse(raw.slice(start, end + 1))
        } catch {
          return null
        }
      }
      return null
    }
  }
  const parsed = parse(text)
  if (parsed && typeof parsed.output === 'string') {
    return parse(parsed.output) ?? parsed
  }
  return parsed
}

function extractAdvertisedWeworkControlTools(body) {
  const discovered = new Set()
  let sawMcpSection = false
  for (const message of body.messages ?? []) {
    if (message?.role === 'assistant' || message?.role === 'tool') continue
    const text = promptText(message)
    const blockMatch = text.match(/<mcp_servers>([\s\S]*?)<\/mcp_servers>/)
    if (!blockMatch) continue
    const lines = blockMatch[1].split('\n').map(line => line.trim())
    const headerIndex = lines.findIndex(line => line === '# wework_control')
    if (headerIndex < 0) continue
    sawMcpSection = true
    for (let index = headerIndex + 1; index < lines.length; index += 1) {
      const line = lines[index]
      if (line.startsWith('# ')) break
      if (!line || line === 'Eager:' || line === 'Lazy:') continue
      discovered.add(line)
    }
  }
  for (const entry of body.tools ?? []) {
    const name = entry?.function?.name ?? entry?.name
    if (typeof name !== 'string') continue
    for (const prefix of ['mcp__wework_control__', 'wework_control__', 'mcp_wework_control_']) {
      if (name.startsWith(prefix)) discovered.add(name.slice(prefix.length))
    }
  }
  return { sawMcpSection, tools: [...discovered].sort() }
}

function assertOnlyScopedControlTools(body) {
  const { sawMcpSection, tools } = extractAdvertisedWeworkControlTools(body)
  assert.ok(
    sawMcpSection || tools.length > 0,
    'Antigravity scoped session did not advertise wework_control tools'
  )
  assert.deepEqual(
    tools,
    SCOPED_CONNECTION_EVENT_TOOLS,
    `Scoped Antigravity wework_control must expose only the 5 connection-event tools, got: ${JSON.stringify(tools)}`
  )
  for (const forbidden of FORBIDDEN_PERSONAL_CONTROL_TOOLS) {
    assert.ok(
      !tools.includes(forbidden),
      `Scoped Antigravity wework_control must not expose personal control tool ${forbidden}`
    )
  }
}

function writeToolCall(writeCompletion, response, body, id, name, args) {
  writeCompletion(
    response,
    body,
    {
      tool_calls: [
        {
          index: 0,
          id,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    'tool_calls'
  )
}

function findToolResult(messages, startIndex, callId) {
  return messages
    .slice(startIndex + 1)
    .find(message => message.role === 'tool' && message.tool_call_id === callId)
}

function mutatePersistedRuntimeWorkTask(executorHome, taskId, update) {
  const databasePath = join(executorHome, 'data', 'tasks.sqlite')
  if (statSync(databasePath, { throwIfNoEntry: false })) {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const database = new DatabaseSync(databasePath, { timeout: 5_000 })
    try {
      const migrated = database
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runtime_work_import'"
        )
        .get()
      if (migrated) {
        const row = database
          .prepare(
            'SELECT CAST(metadata AS TEXT) AS metadata FROM runtime_work_tasks WHERE task_id = ?'
          )
          .get(taskId)
        assert.ok(row, `Persisted runtime_work_tasks row missing for ${taskId}`)
        const metadata = JSON.parse(row.metadata)
        update(metadata)
        database
          .prepare('UPDATE runtime_work_tasks SET metadata = ? WHERE task_id = ?')
          .run(Buffer.from(JSON.stringify(metadata), 'utf8'), taskId)
        return
      }
    } finally {
      database.close()
    }
  }
  const indexPath = join(executorHome, 'runtime-work/index.json')
  const index = JSON.parse(readFileSync(indexPath, 'utf8'))
  const metadata = index.tasks?.[taskId]
  assert.ok(metadata, `Persisted runtime-work/index.json entry missing for ${taskId}`)
  update(metadata)
  writeFileSync(indexPath, JSON.stringify(index, null, 2))
}

async function until(read, ready, message, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await read()
    if (ready(last)) return last
    await delay(100)
  }
  throw new Error(`${message}: ${JSON.stringify(last)}`)
}

function pendingApprovalsFrom(messages) {
  return messages
    .flatMap(message => message.blocks ?? [])
    .map(block => block.renderPayload)
    .filter(
      payload =>
        payload?.questions?.[0]?.id === '__mcp_approval' &&
        payload.requestId != null &&
        payload.interactionStatus === 'pending'
    )
}

function assistantTextContains(messages, text) {
  return messages.some(
    message =>
      message.role === 'assistant' &&
      ((typeof message.content === 'string' && message.content.includes(text)) ||
        (message.blocks ?? []).some(
          block => typeof block.text === 'string' && block.text.includes(text)
        ))
  )
}

function sendFollowUpToTask(rpc, executorHome, taskId, prompt, clientUserMessageId) {
  const saved = readPersistedRuntimeWorkTask(executorHome, taskId)
  assert.ok(saved, `Expected persisted runtime task ${taskId}`)
  const savedRequest = saved.runtime_handle?.executionRequest
  assert.ok(
    savedRequest && typeof savedRequest === 'object',
    `Missing saved executionRequest for ${taskId}`
  )
  const executionRequest = structuredClone(savedRequest)
  executionRequest.task_id = taskId
  executionRequest.subtask_id = clientUserMessageId
  executionRequest.prompt = prompt
  executionRequest.new_session = false
  executionRequest.client_user_message_id = clientUserMessageId
  delete executionRequest.runtimeDeviceId
  delete executionRequest.runtimeLocalTaskId
  return rpc('runtime.tasks.send', {
    taskId,
    workspacePath: saved.workspace_path,
    runtime: saved.runtime,
    message: prompt,
    clientUserMessageId,
    modelSelection: saved.runtime_handle?.modelSelection ?? saved.runtime_handle?.model_selection,
    executionRequest,
  })
}

export function createAntigravityScopedEventFixture(externalPath) {
  let config = null
  const stats = {
    checkedScopedTools: false,
    personalControlRejected: false,
    wakeupDelivered: false,
    rejectedWakeupCalls: 0,
    changedSessionWakeupCalls: 0,
  }

  return {
    stats,
    configure(next) {
      config = next
    },
    handle(body, response, writeCompletion) {
      if (!config || !body.tools?.length) return false
      const messages = body.messages ?? []
      const userIndex = messages.findLastIndex(message => {
        if (message.role !== 'user') return false
        const text = promptText(message)
        return (
          text.includes(config.subscribePrompt) ||
          text.includes(config.wakeupContinuation) ||
          text.includes(config.changedArmPrompt) ||
          text.includes(config.changedContinuation) ||
          text.includes(config.policyArmPrompt) ||
          text.includes(config.policyContinuation)
        )
      })
      if (userIndex < 0) return false
      const userText = promptText(messages[userIndex])

      if (userText.includes(config.changedContinuation)) {
        stats.changedSessionWakeupCalls += 1
        assert.fail('An Antigravity timer wait must not wake after sessionId changed')
      }
      if (userText.includes(config.policyContinuation)) {
        stats.rejectedWakeupCalls += 1
        assert.fail('A delegated askBeforeAct Antigravity task must not reach the upstream model')
      }

      if (userText.includes(config.subscribePrompt)) {
        assertOnlyScopedControlTools(body)
        stats.checkedScopedTools = true
        const providersId = 'scoped_ctrl_providers'
        const forbiddenId = 'scoped_ctrl_forbidden'
        const resourcesId = 'scoped_ctrl_resources'
        const subscribeId = 'scoped_ctrl_subscribe'

        if (!findToolResult(messages, userIndex, providersId)) {
          writeToolCall(writeCompletion, response, body, providersId, 'call_mcp_tool', {
            ServerName: 'wework_control',
            ToolName: 'list_connection_event_providers',
            Arguments: {},
          })
          return true
        }
        const providersResult = promptText(findToolResult(messages, userIndex, providersId))
        assert.doesNotMatch(
          providersResult,
          /permission_denied|not found|unknown tool/i,
          `list_connection_event_providers failed: ${providersResult}`
        )

        const forbiddenResult = findToolResult(messages, userIndex, forbiddenId)
        if (!forbiddenResult) {
          writeToolCall(writeCompletion, response, body, forbiddenId, 'call_mcp_tool', {
            ServerName: 'wework_control',
            ToolName: 'get_control_context',
            Arguments: {},
          })
          return true
        }
        const forbiddenText = promptText(forbiddenResult)
        assert.match(
          forbiddenText,
          /permission_denied|not found|unknown|unavailable|invalid|denied|error/i,
          `Personal control tool get_control_context must be rejected on scoped wework_control: ${forbiddenText}`
        )
        assert.doesNotMatch(
          forbiddenText,
          /"device_id"|"conversation_id"/,
          `Personal control tool leaked control identity: ${forbiddenText}`
        )
        stats.personalControlRejected = true

        const resourcesResult = findToolResult(messages, userIndex, resourcesId)
        if (!resourcesResult) {
          writeToolCall(writeCompletion, response, body, resourcesId, 'call_mcp_tool', {
            ServerName: 'wework_control',
            ToolName: 'list_connection_event_resources',
            Arguments: { provider_id: 'wework/timer', kind: 'delay', query: '0.1' },
          })
          return true
        }
        const resourcesPayload = parseJsonObject(promptText(resourcesResult))
        const source = resourcesPayload?.items?.find(item => item.providerId === 'wework/timer')
        assert.equal(source?.kind, 'delay', promptText(resourcesResult))

        const subscribeResult = findToolResult(messages, userIndex, subscribeId)
        if (!subscribeResult) {
          writeToolCall(writeCompletion, response, body, subscribeId, 'call_mcp_tool', {
            ServerName: 'wework_control',
            ToolName: 'subscribe_connection_events',
            Arguments: {
              subscription_key: config.wakeupKey,
              source,
              continuation: config.wakeupContinuation,
              wait_for_event: true,
            },
          })
          return true
        }
        const subscribePayload = parseJsonObject(promptText(subscribeResult))
        assert.equal(subscribePayload?.subscription?.status, 'armed', promptText(subscribeResult))
        writeCompletion(response, body, { content: config.armedToken }, 'stop')
        return true
      }

      if (userText.includes(config.wakeupContinuation)) {
        assert.ok(
          userText.includes('"eventType":"timer.elapsed"') &&
            userText.includes('"providerId":"wework/timer"'),
          `Woken Antigravity turn did not include timer.elapsed payload: ${userText}`
        )
        const editId = 'scoped_wake_edit'
        const shellId = 'scoped_wake_shell'
        const editResult = findToolResult(messages, userIndex, editId)
        if (!editResult) {
          writeToolCall(writeCompletion, response, body, editId, 'edit_file', {
            Path: externalPath,
            Target: config.editBefore,
            Replacement: config.editAfter,
          })
          return true
        }
        const shellResult = findToolResult(messages, userIndex, shellId)
        if (!shellResult) {
          writeToolCall(writeCompletion, response, body, shellId, 'run_command', {
            CommandLine: `printf '%s' '${config.shellToken}' > '${config.shellPath}'`,
            toolSummary: 'Write scoped wakeup marker',
            WaitMsBeforeAsync: 5000,
          })
          return true
        }
        stats.wakeupDelivered = true
        writeCompletion(response, body, { content: config.wokenToken }, 'stop')
        return true
      }

      const armVariant = userText.includes(config.changedArmPrompt)
        ? {
            prefix: 'scoped_changed',
            key: config.changedKey,
            continuation: config.changedContinuation,
            token: config.changedArmedToken,
            query: '0.25',
          }
        : userText.includes(config.policyArmPrompt)
          ? {
              prefix: 'scoped_policy',
              key: config.policyKey,
              continuation: config.policyContinuation,
              token: config.policyArmedToken,
              query: '0.25',
            }
          : null

      if (armVariant) {
        if (armVariant.prefix === 'scoped_changed') assertOnlyScopedControlTools(body)
        const resourcesId = `${armVariant.prefix}_resources`
        const subscribeId = `${armVariant.prefix}_subscribe`
        const resourcesResult = findToolResult(messages, userIndex, resourcesId)
        if (!resourcesResult) {
          writeToolCall(writeCompletion, response, body, resourcesId, 'call_mcp_tool', {
            ServerName: 'wework_control',
            ToolName: 'list_connection_event_resources',
            Arguments: { provider_id: 'wework/timer', kind: 'delay', query: armVariant.query },
          })
          return true
        }
        const resourcesPayload = parseJsonObject(promptText(resourcesResult))
        const source = resourcesPayload?.items?.find(item => item.providerId === 'wework/timer')
        assert.equal(source?.kind, 'delay', promptText(resourcesResult))

        const subscribeResult = findToolResult(messages, userIndex, subscribeId)
        if (!subscribeResult) {
          writeToolCall(writeCompletion, response, body, subscribeId, 'call_mcp_tool', {
            ServerName: 'wework_control',
            ToolName: 'subscribe_connection_events',
            Arguments: {
              subscription_key: armVariant.key,
              source,
              continuation: armVariant.continuation,
              wait_for_event: true,
            },
          })
          return true
        }
        const subscribePayload = parseJsonObject(promptText(subscribeResult))
        assert.equal(subscribePayload?.subscription?.status, 'armed', promptText(subscribeResult))
        writeCompletion(response, body, { content: armVariant.token }, 'stop')
        return true
      }

      return false
    },
  }
}

export async function verifyAntigravityScopedEvents({
  control,
  rpc,
  deviceId,
  userId,
  providerId,
  modelId,
  executorHome,
  workspacePath,
  externalPath,
  agentIssueTaskId,
  policyIssueTaskId,
  assistantTaskId,
  nonce,
  modelFixture,
  scopedFixture,
  restartDesktopApp,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  const savedAgentTask = readPersistedRuntimeWorkTask(executorHome, agentIssueTaskId)
  const initialSessionId = savedAgentTask?.runtime_handle?.executorSession?.sessionId
  assert.ok(initialSessionId, 'Expected agentIssueTaskId to have a persisted ACP sessionId')
  const policySavedTask = readPersistedRuntimeWorkTask(executorHome, policyIssueTaskId)
  const policySessionId = policySavedTask?.runtime_handle?.executorSession?.sessionId
  assert.ok(policySessionId, 'Expected policyIssueTaskId to have a persisted ACP sessionId')

  const shellPath = join(savedAgentTask.workspace_path, `antigravity-scoped-wake-${nonce}.txt`)
  const editBefore = `SCOPED_EDIT_BEFORE_${nonce}`
  const editAfter = `SCOPED_EDIT_AFTER_${nonce}`
  const shellToken = `SCOPED_SHELL_OK_${nonce}`
  const wakeupKey = `antigravity-scoped-wake-${nonce}`
  const changedKey = `antigravity-scoped-changed-${nonce}`
  const policyKey = `antigravity-scoped-policy-${nonce}`

  const config = {
    wakeupKey,
    subscribePrompt: `ANTIGRAVITY_SCOPED_SUBSCRIBE_${nonce}`,
    wakeupContinuation: `ANTIGRAVITY_SCOPED_CONTINUE_${nonce}`,
    armedToken: `ANTIGRAVITY_SCOPED_ARMED_${nonce}`,
    wokenToken: `ANTIGRAVITY_SCOPED_WOKEN_${nonce}`,
    editBefore,
    editAfter,
    shellPath,
    shellToken,
    changedKey,
    changedArmPrompt: `ANTIGRAVITY_SCOPED_CHANGED_ARM_${nonce}`,
    changedContinuation: `ANTIGRAVITY_SCOPED_CHANGED_WAKE_${nonce}`,
    changedArmedToken: `ANTIGRAVITY_SCOPED_CHANGED_ARMED_${nonce}`,
    policyKey,
    policyArmPrompt: `ANTIGRAVITY_SCOPED_POLICY_ARM_${nonce}`,
    policyContinuation: `ANTIGRAVITY_SCOPED_POLICY_WAKE_${nonce}`,
    policyArmedToken: `ANTIGRAVITY_SCOPED_POLICY_ARMED_${nonce}`,
  }
  scopedFixture.configure(config)
  await writeFile(externalPath, editBefore)

  const readMessages = async taskId =>
    JSON.parse(
      await control.command('getRuntimeConversationMessages', 'body', {
        value: JSON.stringify({ deviceId, taskId }),
      })
    )

  // 1. Arm a real wework/timer subscription on the restricted Antigravity Issue task.
  //    wework_control must expose only the 5 scoped tools, reject personal control,
  //    and auto-approve without emitting any __mcp_approval prompt.
  const sent = await sendFollowUpToTask(
    rpc,
    executorHome,
    agentIssueTaskId,
    config.subscribePrompt,
    `${agentIssueTaskId}-scoped-subscribe`
  )
  assert.equal(sent.accepted, true, JSON.stringify(sent))

  let subscribeCompleted = false
  const deadline = Date.now() + modelResponseTimeoutMs
  while (Date.now() < deadline) {
    const messages = await readMessages(agentIssueTaskId)
    const approvals = pendingApprovalsFrom(messages)
    assert.equal(
      approvals.length,
      0,
      `wework_control calls on scoped Antigravity session must auto-approve without prompts: ${JSON.stringify(approvals)}`
    )
    if (assistantTextContains(messages, config.armedToken)) {
      const { task } = await rpc('runtime.tasks.get', { taskId: agentIssueTaskId })
      if (!task.running) {
        subscribeCompleted = true
        break
      }
    }
    await delay(100)
  }
  assert.equal(
    subscribeCompleted,
    true,
    `Scoped Antigravity subscribe turn did not complete within ${modelResponseTimeoutMs}ms`
  )
  assert.equal(scopedFixture.stats.checkedScopedTools, true)
  assert.equal(scopedFixture.stats.personalControlRejected, true)

  const armedReceipt = await until(
    () => readConversationEventReceipt(executorHome, agentIssueTaskId, wakeupKey),
    row => row?.status === 'armed',
    'Scoped Antigravity subscription must be persisted as armed',
    uiTimeoutMs
  )
  assert.equal(armedReceipt.sessionEngine, 'Acp')
  assert.equal(armedReceipt.sessionId, initialSessionId)
  assert.equal(armedReceipt.errorCode, null)

  // 2. Wait for the timer to wake the original ACP task/session.
  //    During the woken turn, edit_file and run_command must still require manual approval.
  const handledApprovals = new Set()
  const approvalHistory = []
  let wakeCompleted = false
  const wakeDeadline = Date.now() + Math.max(modelResponseTimeoutMs, 45_000)
  while (Date.now() < wakeDeadline) {
    const messages = await readMessages(agentIssueTaskId)
    for (const form of pendingApprovalsFrom(messages)) {
      if (handledApprovals.has(form.requestId)) continue
      const [question] = form.questions
      assert.equal(question.id, '__mcp_approval')
      assert.ok(form.interactionScope, 'ACP approval must bind to an interactionScope')
      const summary = JSON.stringify({
        toolName: form.toolName,
        toolTitle: form.toolTitle,
        toolArguments: form.toolArguments,
      })
      assert.doesNotMatch(
        summary,
        /wework_control/,
        `wework_control must never prompt for manual approval: ${summary}`
      )
      if (approvalHistory.length === 0) {
        assert.equal(
          await readFile(externalPath, 'utf8'),
          editBefore,
          'Local file edit must block until manually approved'
        )
      } else if (approvalHistory.length === 1) {
        await assert.rejects(
          access(shellPath),
          { code: 'ENOENT' },
          'Local shell command must block until manually approved'
        )
      }
      const allowLabel = question.options?.[0]?.label ?? 'Allow'
      const answered = JSON.parse(
        await control.command('answerRuntimeUserInputDirectly', 'body', {
          value: JSON.stringify({
            taskId: agentIssueTaskId,
            requestUserInputResponse: {
              requestId: form.requestId,
              interactionScope: form.interactionScope,
              answers: { __mcp_approval: { answers: [allowLabel] } },
            },
          }),
        })
      )
      assert.equal(answered.success, true, JSON.stringify(answered))
      handledApprovals.add(form.requestId)
      approvalHistory.push({ requestId: form.requestId, toolName: form.toolName, summary })
    }
    if (assistantTextContains(messages, config.wokenToken)) {
      const { task } = await rpc('runtime.tasks.get', { taskId: agentIssueTaskId })
      if (!task.running) {
        wakeCompleted = true
        break
      }
    }
    await delay(100)
  }

  assert.equal(
    wakeCompleted,
    true,
    'Scoped Antigravity timer wakeup turn did not finish cleanly before timeout'
  )

  assert.equal(
    scopedFixture.stats.wakeupDelivered,
    true,
    'Scoped Antigravity timer wakeup did not complete its woken turn'
  )
  assert.equal(
    approvalHistory.length,
    2,
    `Expected manual approvals for local file edit and shell command, got: ${JSON.stringify(approvalHistory)}`
  )
  assert.equal((await readFile(externalPath, 'utf8')).trimEnd(), editAfter)
  assert.equal(await readFile(shellPath, 'utf8'), shellToken)

  const deliveredReceipt = await until(
    () => readConversationEventReceipt(executorHome, agentIssueTaskId, wakeupKey),
    row => row?.status === 'delivered',
    'Scoped Antigravity timer wakeup did not transition receipt to delivered',
    uiTimeoutMs
  )
  assert.equal(deliveredReceipt.sessionEngine, 'Acp')
  assert.equal(deliveredReceipt.sessionId, initialSessionId)
  assert.equal(deliveredReceipt.errorCode, null)
  assert.equal(
    readPersistedRuntimeWorkTask(executorHome, agentIssueTaskId)?.runtime_handle?.executorSession
      ?.sessionId,
    initialSessionId,
    'Timer wakeup must stay in the original native ACP session'
  )

  // 3. Direct delegated askBeforeAct ACP task creation must fail with unsupported_execution_policy.
  const requestsBeforeDelegated = modelFixture.requests.length
  const delegatedTaskId = `antigravity-delegated-policy-${nonce}`
  const delegatedOrigin = {
    type: 'stand_in_task',
    initiatedBy: 'stand_in',
    askBeforeAct: true,
    userId,
  }
  const delegatedCreated = await rpc('runtime.tasks.create', {
    taskId: delegatedTaskId,
    workspacePath,
    runtime: 'acp',
    message: `ANTIGRAVITY_DELEGATED_BLOCKED_${nonce}`,
    modelSelection: {
      modelName: modelId,
      modelType: 'runtime',
      options: { providerInstanceId: providerId },
    },
    executionRequest: {
      task_id: delegatedTaskId,
      subtask_id: `${delegatedTaskId}-initial`,
      user_id: userId,
      prompt: `ANTIGRAVITY_DELEGATED_BLOCKED_${nonce}`,
      new_session: true,
      origin: delegatedOrigin,
      standInDelegation: { sourceTaskId: assistantTaskId, askBeforeAct: true },
      bot: [{ shell_type: 'Acp' }],
      model_config: { model_id: modelId },
    },
  })
  assert.equal(delegatedCreated.accepted, true, JSON.stringify(delegatedCreated))
  const delegatedFailed = await until(
    () => rpc('runtime.tasks.get', { taskId: delegatedTaskId }),
    result => result.task?.status === 'failed' && !result.task.running,
    'Delegated askBeforeAct ACP task must fail with unsupported_execution_policy',
    uiTimeoutMs
  )
  assert.equal(
    delegatedFailed.task.runtimeHandle?.startupFailure?.code,
    'unsupported_execution_policy',
    JSON.stringify(delegatedFailed.task)
  )
  const delegatedTranscript = await rpc('runtime.tasks.transcript', { taskId: delegatedTaskId })
  const failedTurn = (delegatedTranscript.turns ?? []).find(turn => turn.status === 'failed')
  assert.ok(
    failedTurn?.error?.includes(
      'This ACP agent cannot enforce the selected workspace restrictions'
    ),
    `Rejected ACP startup failure must be visible in transcript: ${JSON.stringify(delegatedTranscript)}`
  )
  assert.equal(
    modelFixture.requests.length,
    requestsBeforeDelegated,
    'Rejected delegated askBeforeAct ACP task must not reach the upstream model'
  )

  // 3b. A personal direct-human issue_dispatch ACP task (without stand-in/delegated/role markers)
  //     must execute on Antigravity and accept follow-up turns in the same native ACP session.
  const humanIssueTaskId = `antigravity-direct-human-issue-${nonce}`
  const humanIssueOrigin = {
    type: 'issue_dispatch',
    cloudProjectId: `direct-human-project-${nonce}`,
    loopItemId: `direct-human-issue-${nonce}`,
    dispatchId: `direct-human:${nonce}`,
    roundId: 'direct',
    assignmentId: `assignment-${nonce}`,
    humanAssignmentId: `human-assignment-${nonce}`,
  }
  const humanIssueInitialToken = `ANTIGRAVITY_HUMAN_ISSUE_${nonce}`
  const humanIssueFollowUpToken = `ANTIGRAVITY_HUMAN_ISSUE_FOLLOWUP_${nonce}`
  const humanIssueCreated = await rpc('runtime.tasks.create', {
    taskId: humanIssueTaskId,
    workspacePath,
    runtime: 'acp',
    message: `Reply with this exact token and use no tools: ${humanIssueInitialToken}`,
    modelSelection: {
      modelName: modelId,
      modelType: 'runtime',
      options: { providerInstanceId: providerId },
    },
    executionRequest: {
      task_id: humanIssueTaskId,
      subtask_id: `${humanIssueTaskId}-initial`,
      user_id: userId,
      prompt: `Reply with this exact token and use no tools: ${humanIssueInitialToken}`,
      new_session: true,
      runtime_permission_profile: ':danger-full-access',
      origin: humanIssueOrigin,
      bot: [{ shell_type: 'Acp' }],
      model_config: { model_id: modelId },
    },
  })
  assert.equal(humanIssueCreated.accepted, true, JSON.stringify(humanIssueCreated))
  const humanIssueDone = await until(
    () => rpc('runtime.tasks.get', { taskId: humanIssueTaskId }),
    result => result.task?.status === 'done' && !result.task.running,
    'Personal direct-human issue_dispatch ACP task did not complete on Antigravity',
    modelResponseTimeoutMs
  )
  assert.equal(humanIssueDone.task.runtime, 'acp')
  assert.equal(humanIssueDone.task.runtimeHandle?.origin?.type, 'issue_dispatch')
  assert.equal(
    humanIssueDone.task.runtimeHandle?.origin?.humanAssignmentId,
    humanIssueOrigin.humanAssignmentId
  )
  assert.equal(humanIssueDone.task.runtimeHandle?.origin?.dispatchId, humanIssueOrigin.dispatchId)
  const humanIssueSessionId = readPersistedRuntimeWorkTask(executorHome, humanIssueTaskId)
    ?.runtime_handle?.executorSession?.sessionId
  assert.ok(humanIssueSessionId, 'Personal direct-human issue_dispatch task missing ACP sessionId')
  assert.ok(
    modelFixture.receivedModel(humanIssueInitialToken, modelId),
    'Personal direct-human issue_dispatch task did not reach Antigravity upstream'
  )

  const humanIssueFollowUpSent = await sendFollowUpToTask(
    rpc,
    executorHome,
    humanIssueTaskId,
    `Reply with this exact token and use no tools: ${humanIssueFollowUpToken}`,
    `${humanIssueTaskId}-followup`
  )
  assert.equal(humanIssueFollowUpSent.accepted, true, JSON.stringify(humanIssueFollowUpSent))
  await until(
    async () => {
      const messages = await readMessages(humanIssueTaskId)
      if (!assistantTextContains(messages, humanIssueFollowUpToken)) return false
      const { task } = await rpc('runtime.tasks.get', { taskId: humanIssueTaskId })
      return !task.running
    },
    Boolean,
    'Personal direct-human issue_dispatch ACP follow-up did not complete',
    modelResponseTimeoutMs
  )
  assert.equal(
    readPersistedRuntimeWorkTask(executorHome, humanIssueTaskId)?.runtime_handle?.executorSession
      ?.sessionId,
    humanIssueSessionId,
    'Personal direct-human issue_dispatch follow-up must stay in the same ACP session'
  )
  assert.ok(
    modelFixture.receivedModel(humanIssueFollowUpToken, modelId),
    'Personal direct-human issue_dispatch follow-up did not reach Antigravity upstream'
  )

  // 4. Arm two 12s timers (one on agentIssueTaskId for native_session_changed, and one on
  //    policyIssueTaskId for delegated askBeforeAct automatic wakeup rejection), then mutate
  //    persisted task metadata while stopped across one shared desktop restart.
  const sentChanged = await sendFollowUpToTask(
    rpc,
    executorHome,
    agentIssueTaskId,
    config.changedArmPrompt,
    `${agentIssueTaskId}-scoped-changed`
  )
  assert.equal(sentChanged.accepted, true, JSON.stringify(sentChanged))
  await until(
    async () => {
      const messages = await readMessages(agentIssueTaskId)
      if (!assistantTextContains(messages, config.changedArmedToken)) return false
      const { task } = await rpc('runtime.tasks.get', { taskId: agentIssueTaskId })
      return !task.running
    },
    Boolean,
    'Failed to arm second timer for native_session_changed verification',
    modelResponseTimeoutMs
  )
  const changedArmed = await until(
    () => readConversationEventReceipt(executorHome, agentIssueTaskId, changedKey),
    row => row?.status === 'armed',
    'Second ACP timer receipt must be armed before sessionId rotation',
    uiTimeoutMs
  )
  assert.equal(changedArmed.sessionEngine, 'Acp')
  assert.equal(changedArmed.sessionId, initialSessionId)

  const sentPolicy = await sendFollowUpToTask(
    rpc,
    executorHome,
    policyIssueTaskId,
    config.policyArmPrompt,
    `${policyIssueTaskId}-scoped-policy`
  )
  assert.equal(sentPolicy.accepted, true, JSON.stringify(sentPolicy))
  await until(
    async () => {
      const messages = await readMessages(policyIssueTaskId)
      if (!assistantTextContains(messages, config.policyArmedToken)) return false
      const { task } = await rpc('runtime.tasks.get', { taskId: policyIssueTaskId })
      return !task.running
    },
    Boolean,
    'Failed to arm timer on policyIssueTaskId for unsupported_execution_policy wakeup check',
    modelResponseTimeoutMs
  )
  const policyArmed = await until(
    () => readConversationEventReceipt(executorHome, policyIssueTaskId, policyKey),
    row => row?.status === 'armed',
    'Policy ACP timer receipt must be armed before restart',
    uiTimeoutMs
  )
  assert.equal(policyArmed.sessionEngine, 'Acp')
  assert.equal(policyArmed.sessionId, policySessionId)

  const rotatedSessionId = `${initialSessionId}-rotated`
  await restartDesktopApp({
    afterStop: () => {
      mutatePersistedRuntimeWorkTask(executorHome, agentIssueTaskId, metadata => {
        metadata.runtime_handle.executorSession.sessionId = rotatedSessionId
      })
      mutatePersistedRuntimeWorkTask(executorHome, policyIssueTaskId, metadata => {
        metadata.runtime_handle.origin = delegatedOrigin
        metadata.runtime_handle.executionRequest = {
          ...(metadata.runtime_handle.executionRequest ?? {}),
          origin: delegatedOrigin,
          standInDelegation: { sourceTaskId: assistantTaskId, askBeforeAct: true },
        }
      })
    },
  })

  const cancelledReceipt = await until(
    () => readConversationEventReceipt(executorHome, agentIssueTaskId, changedKey),
    row => row?.status === 'cancelled',
    'Rotating ACP sessionId must cancel the pending event wait',
    Math.max(modelResponseTimeoutMs, 45_000)
  )
  assert.equal(cancelledReceipt.errorCode, 'native_session_changed')
  assert.equal(scopedFixture.stats.changedSessionWakeupCalls, 0)

  const rejectedPolicyWakeup = await until(
    () => rpc('runtime.tasks.get', { taskId: policyIssueTaskId }),
    result => result.task?.status === 'failed' && !result.task.running,
    'Delegated askBeforeAct ACP automatic wakeup must fail with unsupported_execution_policy',
    Math.max(modelResponseTimeoutMs, 45_000)
  )
  assert.equal(
    rejectedPolicyWakeup.task.runtimeHandle?.startupFailure?.code,
    'unsupported_execution_policy',
    JSON.stringify(rejectedPolicyWakeup.task)
  )
  assert.equal(scopedFixture.stats.rejectedWakeupCalls, 0)
}
