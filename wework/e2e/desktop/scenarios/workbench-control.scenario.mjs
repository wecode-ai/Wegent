import { createWorkbenchControlSettings } from '../modules/workbench-control-settings.mjs'
import { openIssueLinkedTasks } from '../modules/issue-linked-tasks.mjs'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp } from 'node:fs/promises'
import { join, normalize } from 'node:path'

import { verifyLocalExecutorUsesCloudSocketUrl } from '../modules/cloud-environment.mjs'
import { withCloudRuntimeRequest } from '../modules/cloud-runtime-request.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { modelRequestTexts } from '../modules/model-tool-output.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'
import { waitForScenarioProgress } from '../modules/scenario-progress.mjs'
import { waitForValue } from '../modules/wait.mjs'
import { createWorkbenchControlCollaboration } from '../modules/workbench-control-collaboration.mjs'
import {
  findRuntimeWorkTask,
  waitForCompletedOwnerTaskThread,
  waitForCompletedRuntimeTaskThread,
} from '../modules/runtime-task-evidence.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import {
  CLOUD_DEVICE_ID,
  REMOTE_DOCKER_DEVICE_ID,
  CLOUD_PUBLIC_MODEL_LABEL,
  CLOUD_PUBLIC_MODEL_NAME,
  SUPERVISOR_MODEL_KEY,
  CLOUD_PUBLIC_MODEL_OPTIONS,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'

const WORKBENCH = '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const COMPOSER = `${WORKBENCH} [data-testid="chat-message-input"][contenteditable="true"]`
const PR = 'https://github.com/synthetic/control-e2e/pull/43'
const SOURCE = 'WEWORK_CONTROL_SOURCE_E2E'
const SOURCE_MESSAGE = `${SOURCE}: this conversation owns ${PR}`
const CONTROLLER = 'WEWORK_CONTROL_CONTROLLER_E2E'
const PROJECT_ASSISTANTS = 'WEWORK_CONTROL_PROJECT_ASSISTANTS_E2E'
const CREATED = 'WEWORK_CONTROL_CREATED_E2E'
const CLOUD_CREATED = 'WEWORK_CONTROL_CLOUD_CREATED_E2E'
const CLOUD_FOLLOW_UP = 'WEWORK_CONTROL_CLOUD_FOLLOW_UP_E2E'
const CLOUD_UI_FOLLOW_UP = 'WEWORK_CONTROL_CLOUD_UI_FOLLOW_UP_E2E'
const RESOURCE_CONTENT = 'WEWORK_CONTROL_RESOURCE_CONTENT_E2E'
const UNIFIED_HISTORY = 'WEWORK_CONTROL_UNIFIED_HISTORY_E2E'
const REMOTE_CREATED = 'WEWORK_CONTROL_REMOTE_CREATED_E2E'
const REMOTE_FOLLOW_UP = 'WEWORK_CONTROL_REMOTE_FOLLOW_UP_E2E'
const REMOTE_UI_FOLLOW_UP = 'WEWORK_CONTROL_REMOTE_UI_FOLLOW_UP_E2E'
const TEAM_TURN = 'WEWORK_CONTROL_TEAM_TURN'
const TEAM_PUBLIC_UPSTREAM_MODEL = 'desktop-e2e-public-upstream-model'
const SCOPED_CREATED = 'WEWORK_CONTROL_SCOPED_CREATED_E2E'
const SCOPED_FOLLOW_UP = 'WEWORK_CONTROL_SCOPED_FOLLOW_UP_E2E'
const CLOUD_TITLE = '发个评论帮我@control-e2e CONTROL_CLOUD_E2E'
const FOLLOW_UP =
  'WEWORK_CONTROL_CI_FAILED_E2E: PR checks failed; handle this in the original conversation.'

function findValue(value, predicate) {
  if (typeof value === 'string') {
    try {
      return findValue(JSON.parse(value), predicate)
    } catch {
      return undefined
    }
  }
  if (!value || typeof value !== 'object') return undefined
  if (predicate(value)) return value
  for (const child of Object.values(value)) {
    const match = findValue(child, predicate)
    if (match) return match
  }
  return undefined
}

function callResult(body, callId) {
  const output = readMcpToolOutput(body, callId)
  const error = findValue(output, value => value.isError === true)
  assert.equal(error, undefined, `Control MCP failed: ${output}`)
  return output
}

export function createDesktopScenario({ resultDir, uiTimeoutMs, modelResponseTimeoutMs }) {
  const collaboration = createWorkbenchControlCollaboration({
    uiTimeoutMs,
    modelResponseTimeoutMs,
    findValue,
  })
  let active = false
  let remoteProject
  let projectLookupStarted
  let localControl
  let sourceId
  let sourceTaskId
  let sourceDeviceId
  let attachment
  let operationId
  let automationId
  let supervisorRequests = 0
  let lastSupervisorCheck = 0
  async function verifySupervisorEvaluation(value, expectedRequests) {
    const accepted = findValue(value, item => item.accepted && item.taskId === createdTaskId)
    assert.equal(accepted?.supervisor?.mode, 'suggest')
    assert.equal(accepted.supervisor.modelSelection.modelName, CLOUD_PUBLIC_MODEL_NAME)
    const { supervisor } = await waitForValue(
      () =>
        requestExecutor(
          localControl,
          'runtime.tasks.supervisor.get',
          { taskId: createdTaskId },
          uiTimeoutMs
        ),
      result =>
        result.supervisor?.lastEvaluatedAt > lastSupervisorCheck &&
        result.supervisor.status !== 'checking',
      'Supervisor must finish a new evaluation for the configured conversation',
      modelResponseTimeoutMs
    )
    assert.equal(supervisor.status, 'active', supervisor.lastError)
    assert.equal(
      supervisorRequests,
      expectedRequests,
      'Each check must call the supervisor model once'
    )
    lastSupervisorCheck = supervisor.lastEvaluatedAt
  }
  let createdId
  let createdTaskId
  let cloudCreatedId
  let cloudCreatedTaskId
  let cloudCreatedReady = false
  let cloud
  let cloudEnvironment
  let httpProxy
  let cloudProject
  let scopedTask
  let scopedConversationId
  let scopedFollowUps = 0
  let storedCloudId
  const remoteIds = []
  const desktopTasks = new Map()
  const remoteOperationIds = new Map()
  const remoteFollowUpRequests = new Map()
  let stage = 0
  let followUpRequests = 0
  let cloudFollowUpRequests = 0
  let cloudUiFollowUpRequests = 0
  let remoteUiFollowUpRequests = 0
  let failure
  const teamTurnRequests = new Map()
  const progress = new EventEmitter()
  const request = async (path, body) => {
    const response = await fetch(`${cloud.backendUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${cloud.authToken}`,
        'Content-Type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
    assert.ok(response.ok, `${path}: ${response.status} ${await response.clone().text()}`)
    return response.json()
  }
  const observed = []
  async function verifyTeamFollowup(
    control,
    { deviceId, bindingDeviceId = deviceId, project, rpc, label },
    team
  ) {
    const initial = `${TEAM_TURN}_${label}_INITIAL`
    const followUp = `${TEAM_TURN}_${label}_FOLLOW_UP`
    const resource = { kind: 'agent', id: team.id }
    const issue = await request('/api/v1/loop-items', {
      issue: {
        title: initial,
        description: '',
        status: 'pending',
        priority: 'medium',
        assignee_id: null,
        participants: [],
        resource_participants: [resource],
        assignee_resource: resource,
        archived: false,
        due_at: null,
      },
    })
    await control.command('openWeworkScheme', 'body', {
      value: `wework://personal-issues/${encodeURIComponent(issue.id)}`,
    })
    // The deep link can return while the previous issue is still visible.
    const detail = `[data-testid="independent-issue-dialog"][role="region"][aria-label=${JSON.stringify(initial)}]`
    await openIssueLinkedTasks(control, target => `${detail} ${target}`)
    await control.command('clickWhenEnabled', `${detail} [data-testid="cloud-todo-create-task"]`, {
      timeoutMs: uiTimeoutMs,
      visible: true,
    })
    const panel = '[data-testid="work-item-new-task-chat-panel"]'
    await control.command('clickWhenEnabled', `${panel} [data-testid="project-work-button"]`, {
      timeoutMs: uiTimeoutMs,
    })
    await control.command(
      'clickElementWithText',
      '[data-testid="project-work-menu"] [data-testid^="project-option-"]:not([data-testid^="project-option-detail-"])',
      { text: project.name, timeoutMs: uiTimeoutMs, visible: true }
    )
    await control.command('waitFor', `${panel} [data-testid="project-work-button"]`, {
      text: project.name,
      timeoutMs: uiTimeoutMs,
    })
    await selectE2EModel(
      control,
      CLOUD_PUBLIC_MODEL_NAME,
      [CLOUD_PUBLIC_MODEL_LABEL, TEAM_PUBLIC_UPSTREAM_MODEL],
      panel
    )
    await control.command('clickWhenEnabled', `${panel} [data-testid="send-message-button"]`, {
      timeoutMs: uiTimeoutMs,
    })
    await control.command(
      'waitFor',
      '[data-testid="ai-chat-modal"] [data-testid="message-assistant"]',
      {
        text: initial + '_DONE',
        timeoutMs: modelResponseTimeoutMs,
      }
    )
    const [binding] = await waitForValue(
      () => request(`/api/v1/loop-items/${issue.id}/tasks`),
      rows => rows.length === 1 && Boolean(rows[0].task_id),
      `${label} Issue composer must bind the one created Team task`,
      uiTimeoutMs
    )
    const taskId = binding.task_id
    assert.ok(taskId)
    assert.equal(
      binding.device_id,
      bindingDeviceId,
      label + ': Issue must bind the selected Executor'
    )
    const address = { deviceId, taskId, workspacePath: project.workspace_path }
    const readTask = async () => {
      const snapshot = await rpc('runtime.tasks.get', { taskId, address })
      if (snapshot.code === 'task_not_found') return undefined
      assert.equal(snapshot.deviceId, deviceId)
      assert.equal(snapshot.success, true, snapshot.error)
      assert.notEqual(snapshot.task?.status, 'failed', label + ': Team task failed')
      return snapshot.task
    }
    const waitForThread = () =>
      waitForCompletedOwnerTaskThread(readTask, taskId, modelResponseTimeoutMs)
    const threadId = await waitForThread()
    await control.command('clickWhenEnabled', '[data-testid="ai-chat-modal-close"]', {
      timeoutMs: uiTimeoutMs,
    })
    // Project tasks may be hidden in a collapsed sidebar group. Reopen the exact
    // Issue binding and use its real workbench action to open the conversation.
    await control.command(
      'clickWhenEnabled',
      `${detail} [data-testid="cloud-todo-open-task-conversation-${binding.id}"]`,
      { timeoutMs: uiTimeoutMs, visible: true }
    )
    await control.command('clickWhenEnabled', '[data-testid="ai-chat-open-runtime-task"]', {
      timeoutMs: uiTimeoutMs,
      visible: true,
    })
    const waitForReply = marker =>
      control.command('waitFor', `${WORKBENCH} [data-testid="message-assistant"]`, {
        text: marker + '_DONE',
        timeoutMs: modelResponseTimeoutMs,
      })
    await waitForReply(initial)
    const assertTask = async () => {
      const task = await readTask()
      assert.equal(task.taskId, taskId)
      assert.equal(task.threadId, threadId)
      assert.equal(normalize(task.workspacePath), normalize(address.workspacePath))
      assert.equal(task.runtimeHandle.wegentTeam?.id, team.id)
      assert.equal(task.runtimeHandle.modelSelection?.modelName, CLOUD_PUBLIC_MODEL_NAME)
      assert.equal(task.runtimeHandle.modelSelection?.modelType, 'public')
      const selected = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
        .workbench.currentRuntimeTask
      assert.equal(selected.deviceId, deviceId)
      assert.equal(selected.taskId, taskId)
      assert.ok(task.runtimeHandle.lastTurnId, label + ': Team task needs a native turn')
      return task.runtimeHandle.lastTurnId
    }
    const initialTurn = await assertTask()
    await control.command('fill', COMPOSER, { value: followUp })
    await control.command('clickWhenEnabled', `${WORKBENCH} [data-testid="send-message-button"]`)
    await waitForReply(followUp)
    await waitForThread()
    assert.notEqual(await assertTask(), initialTurn, label + ': follow-up must start a new turn')
    const bindings = await request(`/api/v1/loop-items/${issue.id}/tasks`)
    assert.deepEqual(
      bindings.map(row => row.task_id),
      [taskId]
    )
    assert.equal(teamTurnRequests.get(initial), 1, label + ': Team creation must run once')
    assert.equal(teamTurnRequests.get(followUp), 1, label + ': Team follow-up must run once')
  }

  let assistantVersion
  let proposedRole
  let proposal
  let projectReads = 0

  function projectAssistantEvents(body) {
    const callId = `project-assistant-${projectReads}`
    if (requestContainsToolOutput(body, callId)) {
      const role = findValue(callResult(body, callId), item => item.role_id === proposedRole)
      const summary = { role_id: proposedRole, name: 'Development review', enabled: true }
      if (projectReads === 0) {
        assert.deepEqual(role, summary)
      } else {
        assert.equal(role?.prompt, 'Keep private notes on this device.')
        assert.equal(role.task_permission_mode, 'read-only')
      }
      projectReads += 1
      progress.emit('change')
      return [assistantMessage(PROJECT_ASSISTANTS + '_DONE_' + projectReads)]
    }
    return mcpToolRequestEvents(body, {
      toolName: 'invoke_capability',
      directToolName: 'mcp__wework_control__invoke_capability',
      argumentsValue: {
        name: 'list_assistants',
        arguments: projectReads === 0 ? {} : { role_id: proposedRole },
      },
      searchCallId: `project-assistant-search-${projectReads}`,
      toolCallId: callId,
    }).events
  }

  const settings = createWorkbenchControlSettings({
    uiTimeoutMs,
    findValue,
    request,
    cloudProjectId: () => String(cloudProject.id),
    waitForTask: (control, id) =>
      waitForCompletedRuntimeTaskThread(control, id, modelResponseTimeoutMs),
  })
  const steps = [
    ...settings.steps,
    [
      'get_control_context',
      () => ({}),
      value =>
        assert.ok(
          findValue(value, item => item.conversation_id && item.conversation_id !== sourceId)
        ),
    ],
    [
      'list_conversations',
      () => ({ count: 100 }),
      value => assert.ok(findValue(value, item => item.conversation_id === sourceId)),
    ],
    [
      'read_conversation',
      () => ({ conversation_id: sourceId }),
      value => {
        const transcript = JSON.stringify(value)
        assert.ok(transcript.includes(SOURCE))
        assert.ok(transcript.includes(PR), 'Source transcript must retain the original PR URL')
      },
    ],
    ['bind_change_request', () => ({ conversation_id: sourceId, url: PR })],
    [
      'find_conversations_by_change_request',
      () => ({ url: PR }),
      value => assert.ok(findValue(value, item => item.resolution === 'unique')),
    ],
    [
      'continue_conversation',
      () => ({
        conversation_id: sourceId,
        message: FOLLOW_UP,
        request_key: 'ci:synthetic/control-e2e:43:head:run:1',
      }),
      value => {
        const receipt = findValue(value, item => item.operation && item.duplicate === false)
        assert.equal(receipt?.operation.delivery_status, 'accepted')
        operationId = receipt.operation.operation_id
      },
    ],
    [
      'continue_conversation',
      () => ({
        conversation_id: sourceId,
        message: FOLLOW_UP,
        request_key: 'ci:synthetic/control-e2e:43:head:run:1',
      }),
      value => assert.ok(findValue(value, item => item.duplicate === true)),
    ],
    [
      'get_operation',
      () => ({ operation_id: operationId }),
      value => assert.ok(findValue(value, item => item.operation_id === operationId)),
    ],
    [
      'create_automation',
      () => ({
        name: 'Control CI every five minutes',
        prompt:
          'Check CI, resolve the confirmed PR conversation and continue it with a stable CI request key.',
        schedule: { type: 'interval', value: 5, unit: 'minutes' },
        timezone: 'Asia/Shanghai',
        enabled: false,
      }),
      value => {
        const automation = findValue(
          value,
          item => item.name === 'Control CI every five minutes' && item.id
        )
        assert.ok(automation)
        assert.equal(automation.enabled, false)
        assert.equal(automation.taskPayload, undefined)
        automationId = automation.id
      },
    ],
    [
      'get_automation',
      () => ({ automation_id: automationId }),
      value => assert.ok(findValue(value, item => item.id === automationId)),
    ],
    ['delete_automation', () => ({ automation_id: automationId })],
    [
      'list_assistants',
      () => ({}),
      value => {
        const profile = findValue(value, item => Object.hasOwn(item, 'pending_proposal_id'))
        assert.equal(profile.pending_proposal_id, null)
        assistantVersion = profile.version
      },
    ],
    [
      'propose_assistant',
      () => ({
        version: assistantVersion,
        name: 'Development review',
        prompt: 'Keep private notes on this device.',
        request_key: 'development-review',
      }),
      value => {
        const result = findValue(value, item => item.status === 'pending_confirmation')
        assert.ok(result.proposal_id)
        proposal = result.proposal_id
        proposedRole = result.role_id
      },
    ],
    [
      'list_assistants',
      () => ({}),
      value => {
        const profile = findValue(value, item => item.pending_proposal_id === proposal)
        assert.equal(profile.version, assistantVersion)
        assert.ok(!profile.items.some(item => item.role_id === proposedRole))
      },
    ],
    [
      'list_devices',
      () => ({}),
      value => {
        const result = findValue(value, item => Array.isArray(item.items))
        assert.ok(result?.items.length)
        assert.ok(result.items.every(item => item.status === 'online'))
        assert.doesNotMatch(value, /capabilitySuggestion/, 'UI tips must stay out of model input')
        assert.equal(result.total, result.items.length)
      },
    ],
    [
      'search_projects',
      () => {
        projectLookupStarted ??= performance.now()
        return { device_id: REMOTE_DOCKER_DEVICE_ID, query: 'eredis', match_by: 'name' }
      },
      value => {
        const result = findValue(value, item => Array.isArray(item.items))
        assert.deepEqual(result?.items, [remoteProject])
        assert.equal(result.next_cursor, null)
        const elapsedMs = Math.round(performance.now() - projectLookupStarted)
        assert.ok(elapsedMs < 10_000, `Remote eredis project lookup took ${elapsedMs}ms`)
      },
    ],
    [
      'list_projects',
      () => ({}),
      value => assert.ok(findValue(value, item => Array.isArray(item.items))),
    ],
    [
      'create_conversation',
      () => ({
        message: CREATED,
        title: 'MCP configured conversation',
        options: {
          modelOptions: {
            reasoningEffort: 'high',
            permissionMode: 'read-only',
            collaborationMode: 'plan',
          },
        },
      }),
      value => {
        const created = findValue(value, item => item.accepted === true && item.conversation_id)
        assert.ok(created)
        assert.equal(created.runtimeHandle, undefined)
        createdId = created.conversation_id
        createdTaskId = created.taskId
      },
    ],
    [
      'get_conversation',
      () => ({ conversation_id: createdId }),
      async value => {
        await waitForCompletedRuntimeTaskThread(localControl, createdTaskId, modelResponseTimeoutMs)
        const conversation = findValue(value, item => item.conversation_id === createdId)
        assert.equal(conversation?.model_selection.options.reasoning, 'high')
        assert.equal(conversation?.model_selection.options.permissionMode, 'read-only')
        assert.equal(conversation?.model_selection.options.collaborationMode, 'plan')
      },
    ],
    [
      'set_conversation_supervisor',
      () => ({
        conversation_id: createdId,
        mode: 'suggest',
        instructions: 'Check the completed reply.',
        interval_seconds: 300,
        model: SUPERVISOR_MODEL_KEY,
      }),
      value => verifySupervisorEvaluation(value, 1),
    ],
    [
      'run_conversation_supervisor_now',
      () => ({ conversation_id: createdId }),
      value => verifySupervisorEvaluation(value, 2),
    ],
    [
      'clear_conversation_supervisor',
      () => ({ conversation_id: createdId }),
      value => {
        const cleared = findValue(value, item => item.accepted && item.taskId === createdTaskId)
        assert.equal(cleared?.supervisor, null)
      },
    ],
    ...['set_conversation_goal', 'get_conversation_goal'].map(name => [
      name,
      () => ({
        conversation_id: createdId,
        ...(name === 'set_conversation_goal'
          ? { objective: 'Review the completed reply', status: 'paused', token_budget: 500 }
          : {}),
      }),
      value => {
        const result = findValue(value, item => item.accepted && item.taskId === createdTaskId)
        assert.equal(result?.goal?.objective, 'Review the completed reply')
        assert.equal(result.goal.status, 'paused')
        assert.equal(result.goal.tokenBudget, 500)
      },
    ]),
    [
      'clear_conversation_goal',
      () => ({ conversation_id: createdId }),
      value =>
        assert.ok(
          findValue(
            value,
            item => item.accepted && item.taskId === createdTaskId && item.cleared === true
          )
        ),
    ],
    [
      'create_conversation',
      () => ({
        message: CLOUD_CREATED,
        title: CLOUD_TITLE,
        project_space: { space_id: String(cloudProject.id), store: 'backend' },
        options: { attachmentIds: [attachment.id] },
      }),
      async value => {
        const created = findValue(value, item => item.accepted === true && item.conversation_id)
        assert.ok(created)
        assert.equal(created.deviceId, sourceDeviceId)
        await waitForCompletedRuntimeTaskThread(
          localControl,
          created.taskId,
          modelResponseTimeoutMs
        )
        const task = findRuntimeWorkTask(
          JSON.parse(await localControl.command('getLocalRuntimeWork', 'body')),
          created.taskId
        )
        assert.ok(task, 'The owning Executor must retain the created APP task')
        assert.equal(normalize(task.workspacePath), normalize(created.workspacePath))
        assert.ok(!['failed', 'cancelled'].includes(task.status))
        cloudCreatedId = created.conversation_id
        cloudCreatedTaskId = created.taskId
        await waitForScenarioProgress(
          progress,
          () => ({ step: cloudCreatedReady ? 1 : 0, error: failure }),
          1,
          modelResponseTimeoutMs
        )
      },
    ],
    [
      'continue_conversation',
      () => ({
        conversation_id: cloudCreatedId,
        message: CLOUD_FOLLOW_UP,
        request_key: 'local-app:cloud-project:follow-up',
      }),
      value => {
        const receipt = findValue(value, item => item.operation && item.duplicate === false)
        assert.equal(
          receipt?.operation.delivery_status,
          'accepted',
          JSON.stringify({
            code: receipt?.operation.result?.code,
            accepted: receipt?.operation.result?.accepted,
            success: receipt?.operation.result?.success,
          })
        )
        assert.equal(receipt.operation.device_id, sourceDeviceId)
        assert.equal(receipt.operation.task_id, cloudCreatedTaskId)
      },
    ],
    [
      'continue_conversation',
      () => ({
        conversation_id: cloudCreatedId,
        message: CLOUD_FOLLOW_UP,
        request_key: 'local-app:cloud-project:follow-up',
      }),
      value => assert.ok(findValue(value, item => item.duplicate === true)),
    ],
    [
      'search_conversations',
      () => ({ query: CLOUD_TITLE, match_by: 'name', scope: 'current_device' }),
      value => {
        assert.ok(findValue(value, item => item.conversation_id === cloudCreatedId))
        const coverage = findValue(value, item => item.scope === 'owning_device')
        assert.equal(coverage?.unavailable_count, 0)
      },
    ],
    [
      'list_conversations',
      () => ({ count: 100, scope: 'current_device' }),
      value => {
        assert.ok(findValue(value, item => item.conversation_id === cloudCreatedId))
        const coverage = findValue(value, item => item.scope === 'owning_device')
        assert.equal(coverage?.authorized_index_complete, true)
      },
    ],
  ]

  for (const deviceId of [CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID]) {
    steps.push(
      [
        'create_conversation',
        () => ({
          message: `${REMOTE_CREATED} ${UNIFIED_HISTORY}`,
          title: `Control remote query ${deviceId}`,
          options: {
            deviceId,
            runtime: 'codex',
            modelSelection: {
              modelName: CLOUD_PUBLIC_MODEL_NAME,
              modelType: 'public',
              options: CLOUD_PUBLIC_MODEL_OPTIONS,
            },
          },
        }),
        async value => {
          const created = findValue(value, item => item.accepted === true && item.conversation_id)
          assert.ok(created)
          remoteIds.push(created.conversation_id)
          const desktopTask = await cloudEnvironment.waitForRuntimeTask({
            deviceId: created.deviceId,
            taskId: created.taskId,
            workspacePath: created.workspacePath,
          })
          desktopTasks.set(created.conversation_id, desktopTask)
        },
      ],
      [
        'search_conversations',
        () => ({ device_id: deviceId, query: UNIFIED_HISTORY, match_by: 'name' }),
        value => {
          const page = findValue(
            value,
            item => Array.isArray(item.items) && item.coverage?.scope === 'device'
          )
          assert.ok(page)
          assert.equal(page.coverage.authorized_index_complete, true)
          assert.deepEqual(page.items, [])
        },
      ],
      [
        'search_conversations',
        () => ({
          device_id: deviceId,
          query: UNIFIED_HISTORY,
          match_by: 'content',
          count: 100,
        }),
        value => {
          const page = findValue(
            value,
            item => Array.isArray(item.items) && item.coverage?.scope === 'device'
          )
          assert.ok(page)
          assert.equal(page.coverage.device_id, deviceId)
          assert.equal(page.coverage.authorized_index_complete, true)
          assert.equal(page.coverage.sources.length, 1)
          assert.equal(page.coverage.sources[0].source_id, deviceId)
          assert.ok(page.items.some(item => item.conversation_id === remoteIds.at(-1)))
        },
      ],
      [
        'continue_conversation',
        () => ({
          conversation_id: remoteIds.at(-1),
          message: `${REMOTE_FOLLOW_UP} ${deviceId}`,
          request_key: `remote-ci:${deviceId}:43:head:run:1`,
        }),
        async value => {
          const receipt = findValue(value, item => item.operation && item.duplicate === false)
          assert.equal(receipt?.operation.delivery_status, 'accepted')
          assert.equal(receipt.operation.device_id, deviceId)
          remoteOperationIds.set(deviceId, receipt.operation.operation_id)
          const task = desktopTasks.get(remoteIds.at(-1))
          assert.equal(receipt.operation.result.taskId, task.taskId)
          await cloudEnvironment.waitForRuntimeTask({
            deviceId,
            taskId: task.taskId,
            workspacePath: task.workspacePath,
          })
        },
      ],
      [
        'continue_conversation',
        () => ({
          conversation_id: remoteIds.at(-1),
          message: `${REMOTE_FOLLOW_UP} ${deviceId}`,
          request_key: `remote-ci:${deviceId}:43:head:run:1`,
        }),
        value => assert.ok(findValue(value, item => item.duplicate === true)),
      ],
      [
        'get_operation',
        () => ({ operation_id: remoteOperationIds.get(deviceId) }),
        value => {
          const receipt = findValue(value, item => item.operation?.device_id === deviceId)
          assert.equal(receipt?.operation.delivery_status, 'accepted')
          assert.equal(receipt.current_conversation, null)
        },
      ],
      [
        'read_conversation',
        () => ({ conversation_id: remoteIds.at(-1), count: 100 }),
        value => {
          assert.ok(JSON.stringify(value).includes(`${REMOTE_FOLLOW_UP} ${deviceId}`))
          assert.ok(JSON.stringify(value).includes('WEWORK_CONTROL_REMOTE_RESUMED'))
        },
      ]
    )
  }
  steps.push(
    [
      'continue_conversation',
      () => ({
        conversation_id: scopedConversationId,
        message: SCOPED_FOLLOW_UP,
        request_key: 'scoped-original-43',
      }),
      async value => {
        const receipt = findValue(value, item => item.operation && item.duplicate === false)
        assert.equal(receipt?.operation.delivery_status, 'accepted')
        assert.equal(receipt.operation.result.taskId, scopedTask.taskId)
        assert.equal(receipt.operation.device_id, CLOUD_DEVICE_ID)
        await cloudEnvironment.waitForRuntimeTask({
          deviceId: receipt.operation.device_id,
          taskId: scopedTask.taskId,
          workspacePath: scopedTask.workspacePath,
        })
      },
    ],
    [
      'read_conversation',
      () => ({ conversation_id: scopedConversationId, count: 100 }),
      value => {
        assert.ok(JSON.stringify(value).includes(SCOPED_FOLLOW_UP))
        assert.ok(JSON.stringify(value).includes('WEWORK_CONTROL_SCOPED_RESUMED'))
      },
    ],
    [
      'search_conversations',
      () => ({
        query: UNIFIED_HISTORY,
        match_by: 'content',
        count: 100,
        include_archived: true,
      }),
      value => {
        const page = findValue(
          value,
          item => Array.isArray(item.items) && item.coverage?.scope === 'all'
        )
        assert.ok(page)
        for (const id of [storedCloudId, ...remoteIds]) {
          assert.equal(page.items.filter(item => item.conversation_id === id).length, 1)
        }
        for (const [id, desktopTask] of desktopTasks) {
          const conversation = page.items.find(item => item.conversation_id === id)
          assert.equal(conversation.name, desktopTask.title)
          assert.equal(conversation.workspace_path, desktopTask.workspacePath)
        }
        assert.equal(page.coverage.authorized_index_complete, true)
        for (const source of ['cloud_history', CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID]) {
          assert.ok(
            page.coverage.sources.some(
              item => item.source_id === source && item.status === 'available'
            )
          )
        }
      },
    ],
    ...[() => storedCloudId, () => remoteIds[0], () => remoteIds[1]].map(id => [
      'read_conversation',
      () => ({ conversation_id: id(), count: 100 }),
      value => assert.ok(JSON.stringify(value).includes(UNIFIED_HISTORY)),
    ])
  )

  return {
    requiresCloudEnvironment: true,
    async prepareCloud(environment) {
      cloud = environment
      await request('/api/admin/setup-complete', {})
      const workspace = await request('/api/v1/workspaces', { name: `Control ${process.pid}` })
      cloudProject = await request('/api/v1/cloud-projects', {
        workspace_id: workspace.id,
        name: `Control ${process.pid}`,
        task_provider: 'local',
        visibility: 'private',
      })
      const form = new FormData()
      form.set('file', new Blob([RESOURCE_CONTENT], { type: 'text/plain' }), 'control-resource.txt')
      const upload = await fetch(`${cloud.backendUrl}/api/attachments/upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cloud.authToken}` },
        body: form,
        signal: AbortSignal.timeout(uiTimeoutMs),
      })
      assert.equal(upload.status, 200, `Attachment upload: ${await upload.clone().text()}`)
      attachment = await upload.json()
      assert.ok(attachment.id)
      assert.equal(attachment.status, 'ready')
      const teamsResponse = await fetch(`${cloud.backendUrl}/api/teams?page=1&limit=100`, {
        headers: { Authorization: `Bearer ${cloud.authToken}` },
        signal: AbortSignal.timeout(uiTimeoutMs),
      })
      assert.ok(teamsResponse.ok)
      const teams = await teamsResponse.json()
      assert.ok(teams.items?.[0]?.id, 'Cloud history requires a real Agent fixture')
      const stored = await request('/api/tasks/create', {
        title: 'Control stored cloud conversation',
        prompt: UNIFIED_HISTORY,
        team_id: teams.items[0].id,
        client_origin: 'wework',
        task_type: 'task',
      })
      assert.ok(stored.id)
      storedCloudId = `cloudconv_${stored.id}`
      // Only REST uses this real forwarding proxy; Runtime sockets must use
      // the distinct endpoint supplied by the server's existing metadata.
      httpProxy = await new TransportFaultProxy(cloud.backendUrl).start()
      httpProxy.disconnectWebSockets(true)
    },
    setCloudEnvironment(environment) {
      cloudEnvironment = environment
      environment.backendUrl = httpProxy.url
    },
    async handleHttp(request, response, url) {
      if (await collaboration.handleHttp(request, response, url)) return true
      if (
        !active ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      try {
        const body = await readRequestBody(request)
        if (handleEmptyReplyPrediction(body, response)) return true
        const serialized = JSON.stringify(body)
        const id = `wework-control-${Date.now()}`
        let events
        if (body.metadata?.source === 'wework-supervisor') {
          assert.ok(serialized.includes('WEWORK_CONTROL_CREATED_READY'))
          assert.ok(serialized.includes('Check the completed reply.'))
          assert.equal(body.stream, false)
          supervisorRequests += 1
          response.writeHead(200, { 'Content-Type': 'application/json' })
          response.end(
            JSON.stringify({
              output_text: JSON.stringify({
                correction: null,
                rationale: 'Reply meets the requested constraints.',
              }),
            })
          )
          return true
        }
        if (serialized.includes(CONTROLLER)) {
          const callId = `control-step-${stage}`
          if (stage < steps.length && requestContainsToolOutput(body, callId)) {
            const value = callResult(body, callId)
            await steps[stage][2]?.(value)
            observed.push(steps[stage][0])
            stage += 1
            progress.emit('change')
          }
          events =
            stage === steps.length
              ? [assistantMessage('WEWORK_CONTROL_COMPLETE'), responseCompleted(id)]
              : [
                  ...mcpToolRequestEvents(body, {
                    toolName: 'invoke_capability',
                    directToolName: 'mcp__wework_control__invoke_capability',
                    argumentsValue: { name: steps[stage][0], arguments: steps[stage][1]() },
                    searchCallId: `control-search-${stage}`,
                    toolCallId: `control-step-${stage}`,
                  }).events,
                  responseCompleted(id),
                ]
        } else if (serialized.includes(PROJECT_ASSISTANTS)) {
          events = [...projectAssistantEvents(body), responseCompleted(id)]
        } else if (serialized.includes(TEAM_TURN)) {
          const input = modelRequestTexts(body, 'user')
          const turn = [
            ...input.matchAll(/WEWORK_CONTROL_TEAM_TURN_(?:LOCAL|REMOTE)_(?:INITIAL|FOLLOW_UP)/g),
          ].at(-1)?.[0]
          assert.ok(turn, 'The Team native request must contain its latest user message')
          assert.equal(body.model, TEAM_PUBLIC_UPSTREAM_MODEL, `${turn} used another model route`)
          teamTurnRequests.set(turn, (teamTurnRequests.get(turn) ?? 0) + 1)
          events = [assistantMessage(turn + '_DONE'), responseCompleted(id)]
        } else if (serialized.includes(SCOPED_FOLLOW_UP)) {
          scopedFollowUps += 1
          events = [assistantMessage('WEWORK_CONTROL_SCOPED_RESUMED'), responseCompleted(id)]
        } else if (serialized.includes(SCOPED_CREATED)) {
          events = [assistantMessage('WEWORK_CONTROL_SCOPED_READY'), responseCompleted(id)]
        } else if (serialized.includes(REMOTE_UI_FOLLOW_UP)) {
          remoteUiFollowUpRequests += 1
          events = [assistantMessage('WEWORK_CONTROL_REMOTE_UI_RESUMED'), responseCompleted(id)]
        } else if (serialized.includes(REMOTE_FOLLOW_UP)) {
          const deviceId = [CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID].find(id =>
            serialized.includes(`${REMOTE_FOLLOW_UP} ${id}`)
          )
          assert.ok(deviceId, 'Remote continuation must retain its addressed device')
          remoteFollowUpRequests.set(deviceId, (remoteFollowUpRequests.get(deviceId) ?? 0) + 1)
          events = [assistantMessage('WEWORK_CONTROL_REMOTE_RESUMED'), responseCompleted(id)]
        } else if (serialized.includes(REMOTE_CREATED)) {
          events = [assistantMessage('WEWORK_CONTROL_REMOTE_READY'), responseCompleted(id)]
        } else if (serialized.includes(CLOUD_UI_FOLLOW_UP)) {
          cloudUiFollowUpRequests += 1
          events = [assistantMessage('WEWORK_CONTROL_CLOUD_UI_RESUMED'), responseCompleted(id)]
        } else if (serialized.includes(CLOUD_FOLLOW_UP)) {
          cloudFollowUpRequests += 1
          events = [assistantMessage('WEWORK_CONTROL_CLOUD_RESUMED'), responseCompleted(id)]
        } else if (serialized.includes(CLOUD_CREATED)) {
          assert.ok(
            serialized.includes(RESOURCE_CONTENT),
            'Owned attachment must reach the local turn'
          )
          events = [assistantMessage('WEWORK_CONTROL_CLOUD_READY'), responseCompleted(id)]
          cloudCreatedReady = true
          progress.emit('change')
        } else if (serialized.includes('WEWORK_SIDEBAR_ORDER_')) {
          events = [assistantMessage('Sidebar task ready'), responseCompleted(id)]
        } else if (serialized.includes(CREATED)) {
          events = [assistantMessage('WEWORK_CONTROL_CREATED_READY'), responseCompleted(id)]
        } else if (serialized.includes(FOLLOW_UP)) {
          const changeRequestContext = modelRequestTexts(body, 'developer')
            .split('<wework.connection-events.change-requests>')
            .at(-1)
            .split('</wework.connection-events.change-requests>')[0]
          assert.ok(changeRequestContext.includes(JSON.stringify([PR])))
          assert.ok(changeRequestContext.includes('subscribe_connection_events'))
          assert.ok(changeRequestContext.includes('exact head SHA'))
          assert.match(changeRequestContext, /single merge wait for CI results and conflicts/)
          assert.match(changeRequestContext, /git_wait:merge/)
          followUpRequests += 1
          events = [assistantMessage('WEWORK_CONTROL_ORIGINAL_RESUMED'), responseCompleted(id)]
        } else if (serialized.includes(SOURCE)) {
          assert.ok(
            !modelRequestTexts(body, 'developer').includes(
              '<wework.connection-events.change-requests>'
            ),
            'An unbound PR URL in a user message must not create a binding hint'
          )
          events = [assistantMessage('WEWORK_CONTROL_SOURCE_READY'), responseCompleted(id)]
        } else {
          throw new Error('Unexpected model request during control checkpoint')
        }
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(createSse([responseCreated(id), ...events]))
      } catch (error) {
        failure = error
        progress.emit('change')
        response.writeHead(500)
        response.end(
          `Workbench control checkpoint failed at stage ${stage} (${steps[stage]?.[0] ?? 'complete'}): ${error instanceof Error ? error.message : String(error)}`
        )
      }
      return true
    },

    async verify(control) {
      localControl = control
      await verifyLocalExecutorUsesCloudSocketUrl(control, cloudEnvironment)
      const { workspacePath } = cloudEnvironment
      assert.ok(typeof workspacePath === 'string' && workspacePath.length > 0)
      await collaboration.verify(control, workspacePath)
      const remoteProjectPath = await mkdtemp(join(workspacePath, 'control-eredis-'))
      const saved = await withCloudRuntimeRequest(
        { backendUrl: cloudEnvironment.socketUrl, authToken: cloudEnvironment.authToken },
        rpc =>
          rpc(
            'runtime.projects.upsert_local',
            {
              projectKey: 'control-eredis',
              name: 'eredis',
              roots: [remoteProjectPath],
              runtime: 'codex',
            },
            REMOTE_DOCKER_DEVICE_ID
          )
      )
      assert.equal(saved.accepted, true)
      remoteProject = {
        project_id: saved.projectKey,
        name: 'eredis',
        workspace_path: saved.roots[0],
      }
      await settings.prepare(control, resultDir)
      active = true
      const issue = await request(`/api/v1/cloud-projects/${cloudProject.id}/loop-items`, {
        title: 'Scoped continuation',
      })
      const scoped = await request('/api/runtime-work/create', {
        schemaVersion: 2,
        deviceId: CLOUD_DEVICE_ID,
        workspacePath,
        runtime: 'codex',
        message: SCOPED_CREATED,
        modelId: CLOUD_PUBLIC_MODEL_NAME,
        modelType: 'public',
        modelOptions: CLOUD_PUBLIC_MODEL_OPTIONS,
        cloudProjectId: String(cloudProject.id),
        origin: {
          type: 'board_task',
          cloudProjectId: String(cloudProject.id),
          loopItemId: String(issue.id),
          dispatch_role: 'executor',
        },
      })
      assert.equal(scoped.accepted, true)
      assert.equal(scoped.workspacePath, workspacePath)
      assert.equal(scoped.deviceId, CLOUD_DEVICE_ID)
      const scopedAddress = {
        deviceId: scoped.deviceId,
        taskId: scoped.taskId,
        workspacePath: scoped.workspacePath,
      }
      scopedTask = await cloudEnvironment.waitForRuntimeTask(scopedAddress)
      scopedConversationId = `conv_${Buffer.from(JSON.stringify([CLOUD_DEVICE_ID, scoped.taskId])).toString('base64url')}`
      const scopedContext = await request('/api/runtime-work/transcript', {
        ...scopedAddress,
        conversationContextOnly: true,
        limit: 1,
      })
      assert.equal(scopedContext.taskId, scoped.taskId)
      assert.equal(scopedContext.workspacePath, workspacePath)
      assert.equal(scopedContext.origin.type, 'board_task')
      assert.equal(scopedContext.origin.cloudProjectId, String(cloudProject.id))
      assert.equal(scopedContext.origin.loopItemId, String(issue.id))
      assert.equal(scopedContext.origin.dispatch_role, 'executor')
      const send = async prompt => {
        await control.command('click', '[data-testid="new-chat-button"]')
        await control.command('waitFor', COMPOSER)
        await selectE2EModel(control, undefined, undefined, WORKBENCH)
        await control.command('fill', COMPOSER, { value: prompt })
        await control.command('press', COMPOSER, { key: 'Enter' })
      }
      await send(SOURCE_MESSAGE)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: 'WEWORK_CONTROL_SOURCE_READY',
      })
      const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      const task = snapshot.workbench.currentRuntimeTask
      assert.ok(task?.deviceId && task.taskId, 'The UI must expose the actual source task address')
      sourceTaskId = task.taskId
      sourceDeviceId = task.deviceId
      const localDevice = snapshot.workbench.devices.find(
        device => device.device_type === 'local' && device.device_id === sourceDeviceId
      )
      assert.ok(
        localDevice?.runtime_instance_id,
        'The local source must expose its Runtime identity'
      )
      const devices = await cloudEnvironment.devices()
      assert.equal(
        devices.filter(
          device =>
            device.device_type === 'app' &&
            device.app_device_id === sourceDeviceId &&
            device.runtime_instance_id === localDevice.runtime_instance_id
        ).length,
        1,
        'The local source must use a real APP device subject to remote-control restrictions'
      )
      sourceId = `conv_${Buffer.from(JSON.stringify([task.deviceId, task.taskId])).toString('base64url')}`
      await send(CONTROLLER)
      for (const [checkpoint, action] of [
        [settings.createStage, 'create'],
        [settings.editStage, 'edit'],
        [settings.worktreeStage, 'worktree'],
        [settings.archiveStage, 'archive'],
      ]) {
        await waitForScenarioProgress(
          progress,
          () => ({ step: stage, error: failure }),
          checkpoint,
          modelResponseTimeoutMs
        )
        await control.command(
          'clickWhenEnabled',
          `[data-testid="workbench-project-${action}-confirm"]`,
          { timeoutMs: uiTimeoutMs }
        )
      }
      // The task requests removal. Only the owner can decide in the confirmation dialog.
      for (const [index, approve] of [false, true].entries()) {
        await waitForScenarioProgress(
          progress,
          () => ({ step: stage, error: failure }),
          settings.removalStage + index,
          modelResponseTimeoutMs
        )
        await settings.respondToRemoval(approve)
      }
      await waitForScenarioProgress(
        progress,
        () => ({ step: stage, error: failure }),
        steps.length,
        modelResponseTimeoutMs
      )
      // Closing an app selects its neighboring tab, which can be pending interactions.
      await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-task"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: 'WEWORK_CONTROL_COMPLETE',
        timeoutMs: modelResponseTimeoutMs,
      })
      if (failure) throw failure
      assert.equal(scopedFollowUps, 1, 'Scoped target must resume its original conversation')
      assert.deepEqual(
        observed,
        steps.map(step => step[0])
      )
      await control.command('click', `[data-testid="runtime-local-task-row-${sourceTaskId}"]`)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: 'WEWORK_CONTROL_ORIGINAL_RESUMED',
      })
      assert.equal(followUpRequests, 1, 'A duplicate CI request must not start another native turn')
      const cloudRow = `[data-testid="runtime-local-task-row-${cloudCreatedTaskId}"]`
      await control.command('waitFor', cloudRow)
      await control.command('clickWhenEnabled', cloudRow)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: 'WEWORK_CONTROL_CLOUD_RESUMED',
      })
      assert.equal(cloudFollowUpRequests, 1, 'Local cloud-bound continuation must be idempotent')
      await control.command('fill', COMPOSER, { value: CLOUD_UI_FOLLOW_UP })
      await control.command('clickWhenEnabled', `${WORKBENCH} [data-testid="send-message-button"]`)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: 'WEWORK_CONTROL_CLOUD_UI_RESUMED',
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.equal(cloudUiFollowUpRequests, 1)
      const localResumed = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
        .workbench.currentRuntimeTask
      assert.equal(localResumed.deviceId, sourceDeviceId)
      assert.equal(localResumed.taskId, cloudCreatedTaskId)
      for (const deviceId of [CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID]) {
        assert.equal(
          remoteFollowUpRequests.get(deviceId),
          1,
          `A duplicate CI request must not start another turn on ${deviceId}`
        )
      }
      const remoteTask = desktopTasks.get(remoteIds[0])
      const remoteRow = `[data-testid="runtime-local-task-row-${remoteTask.taskId}"]`
      await control.command('waitFor', remoteRow)
      await control.command('clickWhenEnabled', remoteRow)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: 'WEWORK_CONTROL_REMOTE_RESUMED',
      })
      await control.command('fill', COMPOSER, { value: REMOTE_UI_FOLLOW_UP })
      await control.command('clickWhenEnabled', `${WORKBENCH} [data-testid="send-message-button"]`)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: 'WEWORK_CONTROL_REMOTE_UI_RESUMED',
        timeoutMs: modelResponseTimeoutMs,
      })
      if (failure) throw failure
      const resumed = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
        .workbench.currentRuntimeTask
      assert.equal(resumed.deviceId, CLOUD_DEVICE_ID)
      assert.equal(resumed.taskId, remoteTask.taskId)
      assert.equal(resumed.workspacePath, remoteTask.workspacePath)
      assert.equal(
        remoteUiFollowUpRequests,
        1,
        'Desktop follow-up must send one original-task turn'
      )
      const remoteDevice = devices.find(device => device.device_id === REMOTE_DOCKER_DEVICE_ID)
      assert.ok(
        remoteDevice && remoteDevice.device_type !== 'app',
        'Team follow-up must use non-App Socket RPC'
      )
      const teamBot = await request('/api/bots', {
        name: `Control native Team bot ${process.pid}`,
        shell_name: 'Codex',
        agent_config: { bind_model: CLOUD_PUBLIC_MODEL_NAME, bind_model_type: 'public' },
      })
      const team = await request('/api/teams', {
        name: `control-native-team-${process.pid}`,
        namespace: 'default',
        collaboration_model: 'pipeline',
        bots: [{ bot_id: teamBot.id }],
        bind_mode: ['task'],
        requires_workspace: false,
        is_active: true,
      })
      assert.ok(team.id, 'The Team follow-up fixture must be a real Backend Team')
      const localProject = {
        name: `Control Team Local ${process.pid}`,
        workspace_path: workspacePath,
      }
      await createSingleRootLocalProject(control, workspacePath, localProject.name, uiTimeoutMs)
      const localRpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
      const localIdentity = await localRpc('runtime.stand_in.device_identity', {})
      assert.equal(localIdentity.deviceId, sourceDeviceId)
      assert.ok(localIdentity.backendDeviceId, 'The local Executor must have a registered route')
      await localRpc('runtime.stand_in.proposal.resolve', {
        userId: (await request('/api/users/me')).id,
        proposalId: proposal,
        accept: true,
      })
      await selectE2EModel(control, undefined, undefined, WORKBENCH)
      let projectTaskId
      for (const step of [1, 2]) {
        await control.command('fill', COMPOSER, { value: PROJECT_ASSISTANTS + '_' + step })
        await control.command(
          'clickWhenEnabled',
          `${WORKBENCH} [data-testid="send-message-button"]`
        )
        await waitForScenarioProgress(
          progress,
          () => ({ step: projectReads, error: failure }),
          step,
          modelResponseTimeoutMs
        )
        await control.command('waitFor', `${WORKBENCH} [data-testid="message-assistant"]`, {
          text: PROJECT_ASSISTANTS + '_DONE_' + step,
          timeoutMs: modelResponseTimeoutMs,
        })
        const { workbench } = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
        assert.equal(workbench.currentProject?.name, localProject.name)
        assert.ok(workbench.activeTaskProjectKey && workbench.activeTaskProjectKey !== 'chats')
        assert.equal(workbench.currentRuntimeTask?.deviceId, sourceDeviceId)
        const taskId = workbench.currentRuntimeTask.taskId
        assert.ok(taskId)
        projectTaskId ??= taskId
        assert.equal(
          taskId,
          projectTaskId,
          'Read details in the original code project conversation'
        )
      }
      await verifyTeamFollowup(
        control,
        {
          deviceId: sourceDeviceId,
          bindingDeviceId: localIdentity.backendDeviceId,
          project: localProject,
          rpc: localRpc,
          label: 'LOCAL',
        },
        team
      )
      const socketEnvironment = {
        backendUrl: cloudEnvironment.socketUrl,
        authToken: cloudEnvironment.authToken,
      }
      await withCloudRuntimeRequest(socketEnvironment, request =>
        verifyTeamFollowup(
          control,
          {
            deviceId: REMOTE_DOCKER_DEVICE_ID,
            project: remoteProject,
            rpc: (method, params) => request(method, params, REMOTE_DOCKER_DEVICE_ID),
            label: 'REMOTE',
          },
          team
        )
      )
      await control.command('click', `[data-testid="runtime-local-task-row-${createdTaskId}"]`)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: 'WEWORK_CONTROL_CREATED_READY',
      })
    },

    async cleanup() {
      if (cloudEnvironment) cloudEnvironment.backendUrl = cloud.backendUrl
      await httpProxy?.stop()
    },

    diagnostics() {
      return {
        collaboration: collaboration.diagnostics(),
        sourceTaskId,
        createdTaskId,
        cloudCreatedTaskId,
        storedCloudId,
        scopedConversationId,
        scopedFollowUps,
        remoteIds,
        stage,
        observed,
        followUpRequests,
        cloudFollowUpRequests,
        cloudUiFollowUpRequests,
        remoteUiFollowUpRequests,
        remoteFollowUpRequests: Object.fromEntries(remoteFollowUpRequests),
        failure: failure?.message,
      }
    },
  }
}
