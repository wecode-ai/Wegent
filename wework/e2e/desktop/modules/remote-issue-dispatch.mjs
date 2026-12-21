import assert from 'node:assert/strict'
import { withCloudRuntimeRequest } from './cloud-runtime-request.mjs'
import { waitForIssueDispatchResult } from './issue-execution-activity-order.mjs'
import { readProjectChatMessages } from './project-chat-snapshot.mjs'
import { fetchJson, MODEL_REQUEST_TIMEOUT_MS, REMOTE_DOCKER_DEVICE_ID } from './shared.mjs'
import { waitForValue } from './wait.mjs'
import {
  createAndAssignCloudIssue,
  createSharedWorkspaceAgent,
  createWorkspaceAndProject,
} from './workspace-agent-setup.mjs'
import { findOwnedRuntimeTask } from './workspace-attachment-evidence.mjs'
import {
  configureFirstProjectExecutionEnvironment,
  selectCollaborationDomain,
} from './workspace-flows.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'

export function createRemoteIssueDispatch({
  label,
  runtime,
  model,
  providerId,
  selectModel,
  marker,
  completion,
  checkpoint,
  writeText,
  captureScreenshot,
}) {
  const modelRequests = []

  return {
    prepareCloud(cloud) {
      return requestBackend(cloud, '/api/admin/setup-complete', { method: 'POST' })
    },

    handleModel(body, response) {
      const input = JSON.stringify(body)
      if (!input.includes(marker)) return false
      modelRequests.push(input)
      writeText(response, checkpoint, completion)
      return true
    },

    async verify(control, cloud, uiTimeoutMs) {
      const request = pathname => requestBackend(cloud, pathname)
      const device = await cloud.waitForDeviceType(REMOTE_DOCKER_DEVICE_ID, 'remote')
      assert.ok(device.id, 'The registered remote Executor has no environment ID')
      const catalog = await withCloudRuntimeRequest(cloud, request =>
        request('runtime.runner.catalog', { inventoryOnly: true }, device.device_id)
      )
      const provider = catalog.provider_instances.find(
        instance => instance.runtime === runtime && (!providerId || instance.id === providerId)
      )
      const codex = catalog.provider_instances.find(instance => instance.runtime === 'codex')
      assert.equal(provider?.available, true, `The Issue Executor must provide ${label}`)
      assert.equal(codex?.available, false, 'The Issue Executor must lack usable Codex')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="workspace-tab-select-fixed-board"]',
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      await selectCollaborationDomain(control, CONTENT, 'cloud')
      const project = await createWorkspaceAndProject(control, request, {
        contentSelector: CONTENT,
        workspaceName: `${label} Remote Issue Workspace`,
        projectName: `${label} Remote Issue Project`,
        timeoutMs: uiTimeoutMs,
      })
      await configureFirstProjectExecutionEnvironment(control, CONTENT, uiTimeoutMs, device.id)
      const agent = await createSharedWorkspaceAgent(control, request, {
        contentSelector: CONTENT,
        project,
        name: `Remote ${label} Agent`,
        model,
        selectModel,
        environmentId: device.id,
        runtime,
        systemPrompt: `${marker}: Complete the assigned Issue directly and report the result.`,
        timeoutMs: uiTimeoutMs,
      })
      const issue = await createAndAssignCloudIssue(control, request, {
        contentSelector: CONTENT,
        projectId: project.id,
        title: `Verify direct remote ${label} assignment`,
        description: 'Run once on the selected remote Executor and submit the result for review.',
        assigneeTarget: `resource:${agent.id}`,
        assignDuringCreate: true,
        timeoutMs: uiTimeoutMs,
      })
      const scoped = selector => `${CONTENT} ${selector}`
      const waitForStatus = value =>
        control.command('waitFor', scoped('[data-testid="cloud-todo-detail-status"]'), {
          value,
          timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
        })
      await waitForIssueDispatchResult(
        control,
        scoped,
        completion,
        MODEL_REQUEST_TIMEOUT_MS,
        waitForStatus
      )
      await verifyExecution({
        request,
        cloud,
        project,
        issue,
        agent,
        uiTimeoutMs,
        label,
        runtime,
        providerId,
        model,
        completion,
      })
      assert.equal(modelRequests.length, 1, `The assigned ${label} model must run exactly once`)
      assert.ok(
        modelRequests[0].includes(`cloud://projects/${project.id}/todos/${issue.id}`),
        `${label} did not receive the reference to its assigned Issue`
      )
      await captureScreenshot(control, `${checkpoint}-completed.png`, CONTENT)
    },
  }
}

function requestBackend(cloud, pathname, options) {
  return fetchJson(`${cloud.backendUrl}${pathname}`, {
    ...options,
    headers: { Authorization: `Bearer ${cloud.authToken}` },
    signal: AbortSignal.timeout(10_000),
  })
}

async function verifyExecution({
  request,
  cloud,
  project,
  issue,
  agent,
  uiTimeoutMs,
  label,
  runtime,
  providerId,
  model,
  completion,
}) {
  const projectPath = `/api/v1/cloud-projects/${project.id}`
  const [persisted, executions, agents] = await Promise.all([
    request(`/api/v1/loop-items/${issue.id}`),
    request(`${projectPath}/executions?include_terminal=true`),
    request(`${projectPath}/chat-agents`),
  ])
  assert.equal(String(persisted.id), String(issue.id))
  assert.equal(persisted.status, 'in_review')
  const binding = agents.find(candidate => candidate.wegentTeamId === agent.team_id)
  assert.ok(binding, 'The Issue did not bind the selected workspace Agent')
  assert.equal(String(persisted.assignee_agent_id), String(binding.id))
  const runs = executions.items.filter(
    candidate => String(candidate.loopItemId ?? candidate.loop_item_id) === String(issue.id)
  )
  assert.equal(runs.length, 1, 'The Issue must have one execution')
  const [run] = runs
  assert.ok(
    ['completed', 'succeeded'].includes(run.status),
    `Issue execution ended as ${run.status}`
  )
  assert.equal(String(run.agentId), String(binding.id))
  assert.ok(run.teamId == null, 'Direct assignment must not start a team execution')
  assert.notEqual(run.executorType, 'collaboration_group_dispatch')
  assert.equal(run.runtimeDeviceId ?? run.runtime_device_id, REMOTE_DOCKER_DEVICE_ID)
  assert.ok(run.runtimeTaskId, 'The Issue execution did not bind a Runtime task')
  const task = await waitForValue(
    async () => {
      const work = await cloud.runtimeWork()
      return findOwnedRuntimeTask(work, REMOTE_DOCKER_DEVICE_ID, run.runtimeTaskId)?.task
    },
    candidate => candidate,
    `The remote ${label} Issue task was not published`,
    uiTimeoutMs
  )
  assert.equal(task.runtime, runtime)
  if (providerId) {
    const { task: detail } = await withCloudRuntimeRequest(cloud, request =>
      request('runtime.tasks.get', { taskId: run.runtimeTaskId }, REMOTE_DOCKER_DEVICE_ID)
    )
    assert.equal(detail?.modelSelection?.options?.providerInstanceId, providerId)
    assert.equal(detail?.modelSelection?.modelName, model)
  }
  const messages = await readProjectChatMessages(
    { backendUrl: cloud.backendUrl, authToken: cloud.authToken, projectId: project.id },
    issue.id,
    uiTimeoutMs
  )
  const response = messages.find(message => message.content === completion)
  assert.equal(
    response?.runtimeAddress?.taskId,
    run.runtimeTaskId,
    'A fresh client must read the reply persisted by the same remote task'
  )
  console.log(`[desktop-e2e] Remote ${label} Issue completed`, {
    issueId: issue.id,
    taskId: run.runtimeTaskId,
    deviceId: REMOTE_DOCKER_DEVICE_ID,
    runtime: task.runtime,
    issueStatus: persisted.status,
  })
}
