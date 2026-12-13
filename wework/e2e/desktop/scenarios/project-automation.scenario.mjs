import assert from 'node:assert/strict'

import {
  connectExecutionSnapshotSocket,
  loadSnapshotProjector,
} from '../modules/cloud-execution-snapshot.mjs'
import {
  assignStoryGroup,
  issueExecution,
  requestJson,
  runtimeDeviceId,
} from '../modules/collaboration-cloud-story-checks.mjs'
import { createRemoteManagerCancellation } from '../modules/remote-manager-cancellation.mjs'
import { openIssueLinkedTasks } from '../modules/issue-linked-tasks.mjs'
import { encodeSseEvent } from '../modules/model-sse.mjs'
import {
  codexRequestKind,
  isReplyPredictionRequest,
  readRequestBody,
} from '../modules/response-protocol.mjs'
import { CLOUD_DEVICE_ID, CLOUD_ONLY, MODEL_API_KEY } from '../modules/shared.mjs'
import { waitForValue as waitForApiValue } from '../modules/wait.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  inProjectCreateDialog,
  openDirectProjectCreation,
  openProjectAgentCreator,
  selectCollaborationDomain,
  waitForTestIdByText,
} from '../modules/workspace-flows.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'
import { verifyWorkspaceAgentDisplayNames } from '../modules/workspace-agent-setup.mjs'
import {
  assertSavedCloudRouting,
  readCloudDefaultWithoutOpeningRuntime,
  verifyCloudSaveDuringNativeFaults,
  verifyLocalBasicDefaultSave,
} from '../modules/agent-catalog-regressions.mjs'
import {
  collaborationProjectViewSelector,
  selectCollaborationProjectView,
} from '../modules/collaboration-project-navigation.mjs'

const ACTIVE_WORKBENCH_SELECTOR = '[data-workspace-tab-content][aria-hidden="false"]'
const WORKSPACE_NAME = '协作组验收空间'
const PROJECT_NAME = '协作组验收项目'
const WORKSPACE_GROUP_NAME = '空间交付协作组'
const PROJECT_GROUP_NAME = '项目响应协作组'
const DELETABLE_GROUP_NAME = '待删除协作小组'
const PROJECT_AGENT_NAME = '项目 Codex 负责人'
const WORKSPACE_AGENT_DISPLAY_NAME = '123'
const WORKSPACE_AGENT_RENAMED_NAME = '代码评审'

function scoped(selector) {
  return `${ACTIVE_WORKBENCH_SELECTOR} ${selector}`
}

async function createGroup(control, { name, leader, autoSelectedLeader = false }) {
  const separatorIndex = leader.indexOf(':')
  const leaderKind = leader.slice(0, separatorIndex)
  const leaderId = leader.slice(separatorIndex + 1)
  await control.command('fill', scoped('[data-testid="collaboration-group-name"]'), {
    value: name,
  })
  if (autoSelectedLeader) {
    // Workspace groups automatically include the authenticated creator as leader.
    await control.command(
      'waitFor',
      scoped(`[data-testid="collaboration-group-leader-${leaderKind}-${leaderId}"]`),
      { visible: true }
    )
  } else {
    await control.command('click', scoped('[data-testid="collaboration-group-create-add-members"]'))
    await control.command(
      'click',
      scoped(`[data-testid="collaboration-group-create-member-${leaderKind}-${leaderId}"]`)
    )
    await control.command('click', scoped('[data-testid="collaboration-group-create-add-members"]'))
    await control.command('click', scoped('[data-testid="collaboration-group-leader"]'))
    await control.command(
      'click',
      scoped(`[data-testid="collaboration-group-leader-${leaderKind}-${leaderId}"]`)
    )
  }
  await control.command('clickWhenEnabled', scoped('[data-testid="collaboration-group-create"]'), {
    timeoutMs: 10_000,
  })
}

export function createDesktopScenario({
  captureScreenshot,
  modelResponseTimeoutMs,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  const cancellation = createRemoteManagerCancellation(
    'Stop the Cloud Executor manager during planning'
  )
  let backendUrl = ''
  let authToken = ''
  let cloudEnvironment
  let workspace = null
  let project = null
  let fixtureArchived = false
  let cancellationIssueId = null
  const cloudGrantPaths = []
  let proxy
  const appEnvironment = {}

  const request = (pathname, options, deferTranscriptBusy) =>
    requestJson(backendUrl, authToken, pathname, options, deferTranscriptBusy)
  const capture = (control, name) => captureScreenshot(control, name, ACTIVE_WORKBENCH_SELECTOR)

  async function grantExecutionEnvironment(device, temporary = false) {
    for (const resourcePath of [
      `/api/v1/workspaces/${workspace.id}`,
      `/api/v1/cloud-projects/${project.id}`,
    ]) {
      const grants = `${resourcePath}/execution-environments`
      await request(grants, {
        method: 'POST',
        body: JSON.stringify({ device_id: device.id }),
      })
      if (temporary) cloudGrantPaths.push(`${grants}/${device.id}`)
    }
  }

  async function revokeCloudExecutorGrants() {
    while (cloudGrantPaths.length > 0) {
      await request(cloudGrantPaths.at(-1), { method: 'DELETE' })
      cloudGrantPaths.pop()
    }
  }

  async function stopActiveCloudManager() {
    if (!cancellationIssueId) return
    const queue = `/api/v1/cloud-projects/${project.id}/executions`
    const requestedStops = new Set()
    const stoppedTasks = new Set()
    const reportedTasks = new Set()
    let executionSnapshot
    let socket

    async function stopAndReconcileManager(row, binding) {
      const address = { taskId: binding.task_id, deviceId: binding.device_id }
      if (!stoppedTasks.has(address.taskId)) {
        const result = await request('/api/runtime-work/cancel', {
          method: 'POST',
          body: JSON.stringify(address),
        })
        assert.equal(result.accepted, true, result.error ?? 'Runtime refused to stop the manager')
        stoppedTasks.add(address.taskId)
      }
      // The stop ACK is not a terminal observation. Reconcile the actual native
      // transcript through the same projection that the conversation panel uses.
      const transcript = await request(
        '/api/runtime-work/transcript',
        {
          method: 'POST',
          body: JSON.stringify({
            ...address,
            refresh: true,
            projectSession: { projectId: String(project.id), issueId: cancellationIssueId },
          }),
        },
        true
      )
      if (!transcript || transcript.running) return
      executionSnapshot ??= await loadSnapshotProjector()
      const snapshot = executionSnapshot(address, transcript)
      if (!snapshot) return
      socket ??= await connectExecutionSnapshotSocket(backendUrl, authToken, uiTimeoutMs)
      const ack = await socket
        .timeout(uiTimeoutMs)
        .emitWithAck('wework:project_chat:execution:snapshot', snapshot)
      assert.equal(ack.ok, true, ack.error?.message)
      if (Array.isArray(ack.result) && ack.result.length > 0) reportedTasks.add(row.id)
    }

    async function readActiveExecutions() {
      const { items } = await request(queue)
      const active = items.filter(row => issueExecution(row, cancellationIssueId))
      const pending = active.filter(row => !reportedTasks.has(row.id))
      const bindings = pending.some(row => runtimeDeviceId(row) && row.startRequestedAt)
        ? await request(`/api/v1/loop-items/${cancellationIssueId}/tasks`)
        : []
      for (const row of pending) {
        const binding =
          row.startRequestedAt &&
          bindings.find(
            task =>
              task.task_id === `${row.runtimeTaskId}-manager-initial` &&
              task.device_id === runtimeDeviceId(row)
          )
        if (binding) {
          await stopAndReconcileManager(row, binding)
        } else if (row.status !== 'cancel_requested' && !requestedStops.has(row.id)) {
          // Until the manager has a Runtime address, the queue owns cancellation.
          await request(`${queue}/${row.id}/stop`, { method: 'POST' })
          requestedStops.add(row.id)
        }
      }
      return active
    }

    try {
      await waitForApiValue(
        readActiveExecutions,
        active => active.length === 0,
        'The Cloud Executor cancellation Issue still has active executions during cleanup',
        modelResponseTimeoutMs
      )
      cancellationIssueId = null
    } finally {
      socket?.disconnect()
    }
  }

  async function verifyCloudManagerCancellation(control, projectGroup, device) {
    await grantExecutionEnvironment(device, true)
    await selectCollaborationProjectView(control, ACTIVE_WORKBENCH_SELECTOR, 'board')
    await control.command('clickWhenEnabled', scoped('[data-testid="collaboration-issue-create"]'))
    await control.command('fill', scoped('[data-testid="cloud-todo-title"]'), {
      value: cancellation.title,
    })
    await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-create-confirm"]'), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', scoped('[data-testid="collaboration-issue-detail"]'), {
      text: cancellation.title,
      timeoutMs: uiTimeoutMs,
    })
    const issue = await waitForApiValue(
      () => request(`/api/v1/cloud-projects/${project.id}/loop-items`),
      response => response.items.find(item => item.title === cancellation.title),
      'The Cloud Executor cancellation Issue did not persist',
      uiTimeoutMs
    )
    cancellationIssueId = issue.id
    await assignStoryGroup(control, scoped, projectGroup.id, projectGroup.name, uiTimeoutMs)
    const deliveryPath = `/api/v1/loop-items/${issue.id}/deliveries`
    const priorRule = proxy.rule
    const faultStart = proxy.requests.length
    const refreshError = scoped(
      '[data-testid="collaboration-issue-detail"] .task-detail-comment-inline-error'
    )
    let binding
    try {
      binding = await cancellation.verify({
        control,
        scoped,
        request,
        projectId: project.id,
        issueId: issue.id,
        deviceId: device.device_id,
        timeoutMs: modelResponseTimeoutMs,
        async beforeStop(existing) {
          await control.command(
            'waitFor',
            scoped(`[data-testid="cloud-todo-open-task-conversation-${existing.id}"]`),
            { visible: true, timeoutMs: uiTimeoutMs }
          )
          // Interrupt only the real delivery read while the already running
          // manager is stopped. Keep all other services and writes real.
          proxy.rule = (entry, req) =>
            entry.method === 'GET' && entry.path === deliveryPath
              ? 'disconnect'
              : priorRule(entry, req)
        },
      })
      await control.command('waitFor', refreshError, {
        text: '任务和交付物刷新失败',
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.ok(
        proxy.requests
          .slice(faultStart)
          .some(entry => entry.path === deliveryPath && entry.fault === 'disconnect'),
        'The terminal artifact read must encounter the real transport failure'
      )
      await openIssueLinkedTasks(control, scoped)
      await control.command(
        'waitFor',
        scoped(`[data-testid="cloud-todo-open-task-conversation-${binding.id}"]`),
        { visible: true, timeoutMs: uiTimeoutMs }
      )
    } finally {
      proxy.rule = priorRule
    }
    const recoveryStart = proxy.requests.length
    // A real property update changes the Issue version without unmounting
    // the activity source. It must recover the failed artifact refresh.
    const priority = scoped('[data-testid="cloud-todo-detail-priority"]')
    const currentPriority = await control.command('getValueWhenReady', priority, {
      timeoutMs: uiTimeoutMs,
    })
    const nextPriority = currentPriority === 'high' ? 'medium' : 'high'
    await control.command('select', priority, {
      value: nextPriority,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', refreshError, { visible: false, timeoutMs: uiTimeoutMs })
    assert.ok(
      proxy.requests
        .slice(recoveryStart)
        .some(
          entry => entry.path === deliveryPath && entry.status === 200 && entry.responseCompleted
        ),
      'Recovery must complete a real delivery read'
    )
    assert.equal((await request(`/api/v1/loop-items/${issue.id}`)).priority, nextPriority)
    await openIssueLinkedTasks(control, scoped)
    await control.command(
      'waitFor',
      scoped(`[data-testid="cloud-todo-open-task-conversation-${binding.id}"]`),
      { visible: true, timeoutMs: uiTimeoutMs }
    )
    cancellationIssueId = null
    await revokeCloudExecutorGrants()
    await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-detail-close"]'))
    await selectCollaborationProjectView(control, ACTIVE_WORKBENCH_SELECTOR, 'manage')
    // Restore the groups page before exercising its original removal flows.
    const groupsTab = scoped('[data-testid="collaboration-project-settings-groups"]')
    await control.command('clickWhenEnabled', groupsTab)
    await control.command('waitFor', `${groupsTab}[aria-current="page"]`, { timeoutMs: uiTimeoutMs })
  }

  async function archiveFixture() {
    if (fixtureArchived) return
    await stopActiveCloudManager()
    cancellation.cleanup()
    await revokeCloudExecutorGrants()
    if (project) {
      const latestProject = await request(`/api/v1/cloud-projects/${project.id}`)
      if (latestProject.status !== 'archived') {
        await request(`/api/v1/cloud-projects/${project.id}?version=${latestProject.version}`, {
          method: 'DELETE',
        })
      }
    }
    if (workspace) {
      const latestWorkspace = await request(`/api/v1/workspaces/${workspace.id}`)
      if (latestWorkspace.status !== 'archived') {
        await request(`/api/v1/workspaces/${workspace.id}?version=${latestWorkspace.version}`, {
          method: 'DELETE',
        })
      }
    }
    fixtureArchived = true
  }

  return {
    requiresCloudEnvironment: true,
    appEnvironment,

    async prepareCloud(cloud) {
      backendUrl = cloud.backendUrl
      authToken = cloud.authToken
      await request('/api/admin/setup-complete', { method: 'POST' })
      proxy = await new TransportFaultProxy(backendUrl).start()
      appEnvironment.WEWORK_E2E_CLOUD_BACKEND_URL = proxy.url
    },

    setCloudEnvironment(value) {
      cloudEnvironment = value
    },

    async handleHttp(request, response, url) {
      const anthropic = ['/messages', '/v1/messages'].includes(url.pathname)
      if (
        !CLOUD_ONLY ||
        request.method !== 'POST' ||
        (!anthropic && !['/responses', '/v1/responses'].includes(url.pathname))
      ) {
        return false
      }
      const body = await readRequestBody(request)
      const kind = codexRequestKind(body)
      if (kind === 'prewarm' || kind === 'compaction' || isReplyPredictionRequest(body)) return false
      const input = JSON.stringify(body.input ?? body.messages ?? '')
      if (!input.includes(cancellation.title)) return false
      assert.ok(
        JSON.stringify(body).includes('You are the manager for one project Issue.'),
        'The Cloud Executor cancellation Issue did not start a manager turn'
      )
      if (anthropic) {
        assert.equal(
          request.headers['x-api-key'],
          MODEL_API_KEY,
          'Cloud model authentication was lost'
        )
        assert.equal(body.stream, true, 'The Anthropic manager request must stream')
      }
      cancellation.hold(request, response)
      if (anthropic) {
        // Flush a valid stream start so stopping the Runtime closes the proxy's upstream request.
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.write(
          encodeSseEvent({
            type: 'message_start',
            message: {
              id: 'cloud-manager-cancellation',
              type: 'message',
              role: 'assistant',
              content: [],
              model: body.model,
              stop_reason: null,
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          })
        )
      }
      return true
    },

    async verify(control) {
      try {
        await ensureExperimentalFeaturesEnabled(control)
        await control.command('waitFor', '[data-testid="workbench-harness-selector"]', {
          visible: true,
        })
        assert.equal(
          Number(
            await control.command('getElementCount', '[data-testid="workbench-team-selector"]')
          ),
          0,
          'The task composer exposed the hidden cloud Agent selector'
        )
        assert.equal(
          Number(
            await control.command('getElementCount', '[data-testid="workbench-harness-selector"]')
          ),
          1,
          'The task composer did not keep exactly one local runtime selector'
        )
        await control.command('waitFor', '[data-testid="workspace-tab-select-fixed-board"]', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
        await control.command('waitFor', scoped('[data-testid="collaboration-platform-root"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await selectCollaborationDomain(control, ACTIVE_WORKBENCH_SELECTOR, 'cloud')

        const workspaceName = `${WORKSPACE_NAME}-${process.pid}`
        await control.command('waitFor', scoped('[data-testid="collaboration-workspace-create"]'), {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('click', scoped('[data-testid="collaboration-workspace-create"]'))
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-workspace-name-input"]'),
          { timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'fill',
          scoped('[data-testid="collaboration-workspace-name-input"]'),
          { value: workspaceName }
        )
        await control.command(
          'clickWhenEnabled',
          scoped('[data-testid="collaboration-workspace-create-confirm"]'),
          { timeoutMs: uiTimeoutMs }
        )
        workspace = await waitForApiValue(
          async () => {
            const response = await request('/api/v1/workspaces')
            return response.items?.find(candidate => candidate.name === workspaceName) ?? null
          },
          Boolean,
          'Creating the collaboration Workspace did not persist',
          uiTimeoutMs
        )

        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-workspace-starter-configure-agents"]'),
          { visible: true, timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'click',
          scoped('[data-testid="collaboration-workspace-starter-configure-agents"]')
        )
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-workspace-participants-tab-groups"]'),
          { visible: true, timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'click',
          scoped('[data-testid="collaboration-workspace-participants-tab-groups"]')
        )
        await control.command(
          'clickWhenEnabled',
          scoped('[data-testid="collaboration-group-open-create"]')
        )
        await control.command('waitFor', scoped('[data-testid="collaboration-group-form"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await createGroup(control, {
          name: WORKSPACE_GROUP_NAME,
          leader: `human:${workspace.created_by_user_id}`,
          autoSelectedLeader: true,
        })
        const workspaceGroup = await waitForApiValue(
          () => request(`/api/v1/workspaces/${workspace.id}/collaboration-groups`),
          response =>
            response.items?.find(candidate => candidate.name === WORKSPACE_GROUP_NAME) ?? null,
          'Creating a Workspace-owned collaboration group did not persist',
          uiTimeoutMs
        )
        assert.equal(workspaceGroup.owner_type, 'workspace')
        assert.equal(workspaceGroup.leader.kind, 'human')
        assert.equal(workspaceGroup.leader.id, String(workspace.created_by_user_id))
        await control.command(
          'waitFor',
          scoped(`[data-testid="collaboration-group-detail-${workspaceGroup.id}"]`),
          { text: WORKSPACE_GROUP_NAME, timeoutMs: uiTimeoutMs }
        )
        await control.command('click', scoped('[data-testid="collaboration-group-detail-back"]'))
        await control.command(
          'waitFor',
          scoped(`[data-testid="collaboration-group-${workspaceGroup.id}"]`),
          { text: WORKSPACE_GROUP_NAME, timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'scrollIntoView',
          scoped(`[data-testid="collaboration-group-${workspaceGroup.id}"]`)
        )
        await capture(control, 'project-automation-01-workspace-collaboration-group.png')

        const projectName = `${PROJECT_NAME}-${process.pid}`
        await control.command(
          'click',
          scoped('[data-testid="collaboration-workspace-nav-projects"]')
        )
        await openDirectProjectCreation(control, ACTIVE_WORKBENCH_SELECTOR)
        await control.command('waitFor', inProjectCreateDialog(), { timeoutMs: uiTimeoutMs })
        await control.command(
          'fill',
          inProjectCreateDialog('[data-testid="collaboration-project-name-input"]'),
          {
            value: projectName,
          }
        )
        await control.command(
          'clickWhenEnabled',
          inProjectCreateDialog('[data-testid="collaboration-project-create-confirm"]'),
          { timeoutMs: uiTimeoutMs }
        )
        project = await waitForApiValue(
          async () => {
            const response = await request(`/api/v1/workspaces/${workspace.id}/projects`)
            return response.items?.find(candidate => candidate.name === projectName) ?? null
          },
          Boolean,
          'Creating the collaboration Project did not persist',
          uiTimeoutMs
        )

        await control.command('waitFor', inProjectCreateDialog(), {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
        await control.command(
          'clickWhenEnabled',
          scoped(`[data-testid="collaboration-workspace-project-${project.id}"]`),
          { timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'waitFor',
          collaborationProjectViewSelector(ACTIVE_WORKBENCH_SELECTOR, 'manage'),
          {
            timeoutMs: uiTimeoutMs,
          }
        )
        await selectCollaborationProjectView(control, ACTIVE_WORKBENCH_SELECTOR, 'manage')
        await control.command(
          'waitFor',
          scoped('[data-testid="project-settings-shell-group-ai-team"]'),
          { timeoutMs: uiTimeoutMs }
        )
        assert.equal(
          Number(
            await control.command(
              'getElementCount',
              scoped('[data-testid="project-settings-shell-group-ai-team"] + nav button')
            )
          ),
          3,
          'AI configuration must expose agents, collaboration groups and execution environments'
        )
        for (const section of ['agents', 'groups', 'environments']) {
          assert.equal(
            Number(
              await control.command(
                'getElementCount',
                scoped(
                  '[data-testid="project-settings-shell-group-ai-team"] + nav [data-testid="collaboration-project-settings-' +
                    section +
                    '"]'
                )
              )
            ),
            1,
            'AI configuration must contain ' + section
          )
        }
        assert.equal(
          Number(
            await control.command(
              'getElementCount',
              scoped(
                '[data-testid="project-settings-shell-group-settings"] + nav [data-testid="collaboration-project-settings-members"]'
              )
            )
          ),
          1,
          'Human project members must remain reachable in project settings'
        )

        await control.command(
          'click',
          scoped('[data-testid="collaboration-project-settings-groups"]')
        )
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-project-settings-groups"][aria-current="page"]'),
          { timeoutMs: uiTimeoutMs }
        )
        assert.equal(
          Number(
            await control.command(
              'getElementCount',
              scoped('[data-testid="collaboration-project-groups-page"] [role="tablist"]')
            )
          ),
          0,
          'Project collaboration teams must open directly without nested participant tabs'
        )
        await control.command(
          'waitFor',
          scoped(`[data-testid="collaboration-group-add-${workspaceGroup.id}"]`),
          { timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'click',
          scoped(`[data-testid="collaboration-group-add-${workspaceGroup.id}"]`)
        )
        await waitForApiValue(
          () => request(`/api/v1/cloud-projects/${project.id}/collaboration-groups`),
          response => response.items?.some(candidate => candidate.id === workspaceGroup.id),
          'Adding the Workspace collaboration group to the Project did not persist',
          uiTimeoutMs
        )

        await control.command(
          'click',
          scoped('[data-testid="collaboration-project-settings-agents"]')
        )
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-project-settings-agents"][aria-current="page"]'),
          { timeoutMs: uiTimeoutMs }
        )
        await openProjectAgentCreator(
          control,
          scoped('[data-testid="project-agent-add"]'),
          uiTimeoutMs,
          'wework-agent-resource-creator'
        )
        const agentDialogSnapshot = JSON.parse(
          await control.command('snapshot', '[data-testid="wework-agent-resource-creator"]')
        )
        assert.ok(
          agentDialogSnapshot.testIds.includes('wework-agent-resource-creator-panel-basic') &&
            agentDialogSnapshot.testIds.includes('wework-agent-resource-creator-advanced-toggle') &&
            agentDialogSnapshot.testIds.includes('wework-agent-resource-creator-runtime-summary'),
          'Agent creation must show responsibilities, tools and the labeled runtime summary'
        )
        await capture(control, 'project-automation-02-agent-create-configuration.png')
        await control.command('fill', '[data-testid="wework-agent-display-name"]', {
          value: PROJECT_AGENT_NAME,
        })
        const modelCatalog = await request(
          '/api/models/unified?include_config=true&scope=all&model_category_type=llm&client_origin=wework'
        )
        const selectableModels = (modelCatalog.data ?? []).filter(
          model =>
            model.type === 'public' && model.isActive !== false && !model.compatibilityDisabled
        )
        assert.ok(
          selectableModels.length > 0,
          'No executable model is available for Agent creation'
        )
        const defaultModel = await readCloudDefaultWithoutOpeningRuntime(
          control,
          'wework-agent',
          'wework-agent-resource-creator',
          uiTimeoutMs
        )
        await control.command('fill', '[data-testid="wework-agent-system-prompt"]', {
          value: '负责 Issue 分解、委派与交付验收。按项目约束完成任务并给出可验证证据。',
        })
        await control.command(
          'click',
          '[data-testid="wework-agent-resource-creator-advanced-toggle"]'
        )
        await control.command('click', '[data-testid="wework-agent-capability-mode-manual"]')
        await control.command('fill', '[data-testid="wework-agent-mcp"]', { value: '{}' })
        await control.command('clickWhenEnabled', '[data-testid="wework-agent-resource-create"]', {
          timeoutMs: uiTimeoutMs,
        })
        const projectAgent = await waitForApiValue(
          () => request(`/api/v1/cloud-projects/${project.id}/chat-agents`),
          response => response.find(candidate => candidate.name === PROJECT_AGENT_NAME) ?? null,
          'Creating a project-owned Agent did not persist',
          uiTimeoutMs
        )
        assert.ok(projectAgent.wegentTeamId, 'The project Agent must retain its Team binding')
        await assertSavedCloudRouting(request, projectAgent, defaultModel, { mode: 'project_pool' })
        assert.equal(projectAgent.canUse, true, 'A newly created Agent must be usable')
        const membersPath = `/api/share/Team/${projectAgent.wegentTeamId}/members`
        const members = await request(membersPath)
        const workspaceGrant = members.members.find(
          member => member.entity_type === 'workspace' && member.entity_id === String(workspace.id)
        )
        assert.ok(workspaceGrant, 'Agent creation must persist its space authorization')
        await control.command('waitFor', '[data-testid="wework-agent-resource-creator"]', {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
        await control.command(
          'clickWhenEnabled',
          scoped(`[data-testid="project-agent-archive-${projectAgent.id}"]`)
        )
        await control.command(
          'waitFor',
          scoped(`[data-testid="project-agent-reactivate-${projectAgent.id}"]`)
        )
        await request(`${membersPath}/${workspaceGrant.id}`, {
          method: 'PUT',
          body: JSON.stringify({ role: 'Reporter' }),
        })
        const unavailable = await request(
          `/api/v1/cloud-projects/${project.id}/chat-agents?include_archived=true`
        )
        assert.equal(unavailable.find(agent => agent.id === projectAgent.id)?.canUse, false)
        await control.command(
          'clickWhenEnabled',
          scoped(`[data-testid="project-agent-reactivate-${projectAgent.id}"]`)
        )
        await waitForApiValue(
          () => request(`/api/v1/cloud-projects/${project.id}/chat-agents`),
          agents => agents.find(agent => agent.id === projectAgent.id && agent.canUse),
          'Explicit Agent reauthorization did not restore project use',
          uiTimeoutMs
        )
        const restoredMembers = await request(membersPath)
        const restoredGrants = restoredMembers.members.filter(
          member => member.entity_type === 'workspace' && member.entity_id === String(workspace.id)
        )
        assert.equal(restoredGrants.length, 1, 'Reauthorization must update the existing grant')
        assert.equal(restoredGrants[0].id, workspaceGrant.id)
        assert.equal(restoredGrants[0].role, 'Developer')
        const isCloudExecutor = device =>
          device.device_id === CLOUD_DEVICE_ID && device.device_type === 'cloud'
        const isDesktopExecutor = device => device.device_type === 'app'
        const devices = await waitForApiValue(
          () => request('/api/devices/online'),
          response =>
            response.items.some(isDesktopExecutor) &&
            (!CLOUD_ONLY || response.items.some(isCloudExecutor)) &&
            response.items,
          CLOUD_ONLY
            ? 'The real Desktop and Cloud Executors must be registered'
            : 'The real desktop executor must be registered',
          workbenchReadyTimeoutMs
        )
        const localDevice = devices.find(isDesktopExecutor)
        const cloudDevice = devices.find(isCloudExecutor)
        const compiled = await request('/api/runtime-work/materialize', {
          method: 'POST',
          body: JSON.stringify({
            schemaVersion: 3,
            wegentTeamId: projectAgent.wegentTeamId,
            deviceId: localDevice.device_id,
            workspacePath: `/tmp/wework-project-agent-${process.pid}`,
            runtime: 'claude_code',
            message: 'Compile the assigned Agent without overriding its model',
            modelSelection: null,
          }),
        })
        assert.equal(
          compiled.payload.runtime,
          'codex',
          'The workbench default replaced the Team Shell'
        )
        assert.equal(compiled.payload.executionRequest.team_id, projectAgent.wegentTeamId)
        assert.equal(compiled.payload.executionRequest.bot[0].shell_type, 'Codex')
        assert.equal(compiled.payload.schemaVersion, 2)
        assert.equal(
          'modelConfig' in compiled.payload,
          false,
          'HTTP serialization added a forbidden modelConfig field to the Executor payload'
        )
        assert.ok(
          compiled.payload.executionRequest.model_config.model_id,
          'The assigned Team model was lost during local task materialization'
        )
        await control.command('waitFor', scoped('[data-testid^="project-agent-row-"]'), {
          text: PROJECT_AGENT_NAME,
          timeoutMs: uiTimeoutMs,
        })
        // A separate reader can see the committed grant before the client has
        // received the reactivation response and refreshed its Agent list.
        await control.command(
          'waitFor',
          scoped(`[data-testid="project-agent-unavailable-${projectAgent.id}"]`),
          { visible: false, timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'click',
          scoped('[data-testid="collaboration-project-settings-groups"]')
        )
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-project-settings-groups"][aria-current="page"]'),
          { timeoutMs: uiTimeoutMs }
        )
        await control.command('click', scoped('[data-testid="collaboration-group-open-create"]'))
        await control.command('waitFor', scoped('[data-testid="collaboration-group-form"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await control.command('fill', scoped('[data-testid="collaboration-group-name"]'), {
          value: PROJECT_GROUP_NAME,
        })
        await control.command(
          'click',
          scoped('[data-testid="collaboration-group-create-add-members"]')
        )
        const projectAgentMemberTestId = await waitForTestIdByText(
          control,
          ACTIVE_WORKBENCH_SELECTOR,
          'collaboration-group-create-member-agent-',
          PROJECT_AGENT_NAME,
          uiTimeoutMs
        )
        await control.command('click', `[data-testid="${projectAgentMemberTestId}"]`)
        await control.command('waitFor', scoped('.collaboration-group-selected-people'), {
          text: PROJECT_AGENT_NAME,
          timeoutMs: uiTimeoutMs,
        })
        await capture(control, 'project-automation-03-project-agent-created.png')
        await control.command(
          'clickWhenEnabled',
          scoped('[data-testid="collaboration-group-create"]'),
          { timeoutMs: uiTimeoutMs }
        )
        const projectGroup = await waitForApiValue(
          () => request(`/api/v1/cloud-projects/${project.id}/collaboration-groups`),
          response =>
            response.items?.find(candidate => candidate.name === PROJECT_GROUP_NAME) ?? null,
          'Creating a Project-owned collaboration group did not persist',
          uiTimeoutMs
        )
        assert.equal(projectGroup.owner_type, 'project')
        assert.equal(projectGroup.leader.kind, 'agent')
        assert.equal(projectGroup.leader.id, String(projectAgent.wegentTeamId))
        await control.command(
          'waitFor',
          scoped(`[data-testid="collaboration-group-detail-${projectGroup.id}"]`),
          { text: PROJECT_GROUP_NAME, timeoutMs: uiTimeoutMs }
        )
        await control.command('click', scoped('[data-testid="collaboration-group-detail-back"]'))
        await control.command(
          'waitFor',
          scoped(`[data-testid="collaboration-group-${projectGroup.id}"]`),
          { text: PROJECT_GROUP_NAME, timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'scrollIntoView',
          scoped(`[data-testid="collaboration-group-${projectGroup.id}"]`)
        )
        await capture(control, 'project-automation-04-project-collaboration-groups.png')
        if (CLOUD_ONLY) {
          assert.ok(cloudDevice?.id, 'The real Cloud Executor device is unavailable')
          await verifyCloudManagerCancellation(control, projectGroup, cloudDevice)
          await control.command(
            'waitFor',
            scoped(`[data-testid="collaboration-group-remove-${workspaceGroup.id}"]`),
            { visible: true, timeoutMs: uiTimeoutMs }
          )
        }

        await control.command(
          'click',
          scoped(`[data-testid="collaboration-group-remove-${workspaceGroup.id}"]`)
        )
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-group-delete-dialog"]')
        )
        await control.command('click', scoped('[data-testid="collaboration-group-delete-cancel"]'))
        assert.ok(
          (await request(`/api/v1/cloud-projects/${project.id}/collaboration-groups`)).items.some(
            group => group.id === workspaceGroup.id
          ),
          'Cancelling removal must preserve the Project association'
        )
        await control.command(
          'click',
          scoped(`[data-testid="collaboration-group-remove-${workspaceGroup.id}"]`)
        )
        await control.command(
          'clickWhenEnabled',
          scoped('[data-testid="collaboration-group-delete-confirm"]')
        )
        await waitForApiValue(
          () => request(`/api/v1/cloud-projects/${project.id}/collaboration-groups`),
          response => !response.items?.some(candidate => candidate.id === workspaceGroup.id),
          'Removing the Workspace collaboration group from the Project did not persist',
          uiTimeoutMs
        )
        const workspaceGroups = await request(
          `/api/v1/workspaces/${workspace.id}/collaboration-groups`
        )
        assert.ok(
          workspaceGroups.items.some(candidate => candidate.id === workspaceGroup.id),
          'Removing a Workspace collaboration group from a Project deleted the source resource'
        )

        await control.command(
          'click',
          scoped(`[data-testid="collaboration-group-remove-${projectGroup.id}"]`)
        )
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-group-delete-dialog"]')
        )
        await control.command(
          'clickWhenEnabled',
          scoped('[data-testid="collaboration-group-delete-confirm"]')
        )
        await waitForApiValue(
          () => request(`/api/v1/cloud-projects/${project.id}/collaboration-groups`),
          response => response.items?.length === 0,
          'Deleting the Project-owned collaboration group did not persist',
          uiTimeoutMs
        )
        await control.command(
          'waitFor',
          scoped(`[data-testid="collaboration-group-available-${workspaceGroup.id}"]`),
          { text: WORKSPACE_GROUP_NAME, timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'scrollIntoView',
          scoped(`[data-testid="collaboration-group-available-${workspaceGroup.id}"]`)
        )
        await capture(control, 'project-automation-05-project-groups-removed.png')

        await control.command('click', scoped('[data-testid="collaboration-group-open-create"]'))
        await control.command('waitFor', scoped('[data-testid="collaboration-group-form"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await createGroup(control, {
          name: DELETABLE_GROUP_NAME,
          leader: `human:${workspace.created_by_user_id}`,
        })
        const deletableGroup = await waitForApiValue(
          () => request(`/api/v1/cloud-projects/${project.id}/collaboration-groups`),
          response =>
            response.items?.find(candidate => candidate.name === DELETABLE_GROUP_NAME) ?? null,
          'Creating the deletable collaboration group did not persist',
          uiTimeoutMs
        )
        await control.command(
          'waitFor',
          scoped(`[data-testid="collaboration-group-detail-${deletableGroup.id}"]`),
          { text: DELETABLE_GROUP_NAME, timeoutMs: uiTimeoutMs }
        )
        await control.command('click', scoped('[data-testid="collaboration-group-detail-delete"]'))
        await capture(control, 'project-automation-06-group-delete-confirmation.png')
        await control.command(
          'clickWhenEnabled',
          scoped('[data-testid="collaboration-group-detail-delete-confirm"]'),
          { timeoutMs: uiTimeoutMs }
        )
        await waitForApiValue(
          () => request(`/api/v1/cloud-projects/${project.id}/collaboration-groups`),
          response => !response.items?.some(candidate => candidate.id === deletableGroup.id),
          'Deleting the collaboration group from its detail view did not persist',
          uiTimeoutMs
        )
        await control.command(
          'waitFor',
          scoped(`[data-testid="collaboration-group-${deletableGroup.id}"]`),
          { visible: false, timeoutMs: uiTimeoutMs }
        )
        await capture(control, 'project-automation-07-group-deleted.png')
        // A separate App reads the authorized HTTP catalog instead of local IPC.
        const catalogDeviceId = `catalog-recovery-app-${process.pid}`
        await cloudEnvironment.startGeneratedRemoteDevice({
          deviceId: catalogDeviceId,
          deviceName: 'Catalog recovery App',
          deviceType: 'app',
        })
        const catalogDevice = await cloudEnvironment.waitForDeviceType(catalogDeviceId, 'app')
        assert.notEqual(catalogDevice.id, localDevice.id)
        await grantExecutionEnvironment(catalogDevice)
        await verifyCloudSaveDuringNativeFaults(control, {
          projectId: project.id,
          device: catalogDevice,
          request,
          proxy,
          waitForApiValue,
          timeoutMs: uiTimeoutMs,
        })
        await verifyLocalBasicDefaultSave(control, uiTimeoutMs, proxy)

        await verifyWorkspaceAgentDisplayNames(control, request, {
          contentSelector: ACTIVE_WORKBENCH_SELECTOR,
          workspaceId: workspace.id,
          displayName: WORKSPACE_AGENT_DISPLAY_NAME,
          renamedDisplayName: WORKSPACE_AGENT_RENAMED_NAME,
          modelName: selectableModels[0].name,
          timeoutMs: uiTimeoutMs,
        })
      } finally {
        try {
          await archiveFixture()
        } catch (error) {
          console.warn(
            `[collaboration-groups] fixture cleanup deferred after verification failure: ${
              error instanceof Error ? error.message : String(error)
            }`
          )
        }
      }
    },

    async cleanup() {
      try {
        await archiveFixture()
      } finally {
        cancellation.cleanup()
        await proxy?.stop()
      }
    },
    diagnostics: () => ({ catalogRequests: proxy?.requests }),
  }
}
