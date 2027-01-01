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
import {
  returnToProjectMembers,
  verifyProjectSettingsNavigation,
} from '../modules/collaboration-settings-ux.mjs'
import { createRemoteManagerCancellation } from '../modules/remote-manager-cancellation.mjs'
import { openIssueLinkedTasks } from '../modules/issue-linked-tasks.mjs'
import { encodeSseEvent } from '../modules/model-sse.mjs'
import {
  codexRequestKind,
  isReplyPredictionRequest,
  readRequestBody,
} from '../modules/response-protocol.mjs'
import { CLOUD_DEVICE_ID, CLOUD_ONLY, MODEL_API_KEY } from '../modules/shared.mjs'
import { TASK_PICKER } from '../modules/composer-picker.mjs'
import { waitForValue as waitForApiValue } from '../modules/wait.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  inProjectCreateDialog,
  openDirectProjectCreation,
  selectAgentEnvironment,
  openProjectAgentCreator,
  selectCollaborationDomain,
  waitForTestIdByText,
} from '../modules/workspace-flows.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'
import {
  checkCloudDefinition,
  openSavedCloudDefinition,
  saveCloudAgentEdit,
  verifyWorkspaceAgentDisplayNames,
} from '../modules/workspace-agent-setup.mjs'
import {
  assertSavedCloudRouting,
  selectFirstSavedCloudModel,
  verifyCloudSaveDuringNativeFaults,
  verifyLocalBasicDefaultSave,
} from '../modules/agent-catalog-regressions.mjs'
import {
  collaborationProjectViewSelector,
  returnFromProjectTeams,
  openProjectTeamRoles,
  projectAgentAction,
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

async function configureAgent(control, { leaderId, name, collaborator, timeoutMs }) {
  const form = '[data-testid="collaboration-group-form"]'
  await control.command(
    'clickWhenEnabled',
    scoped(`[data-testid="project-leader-configure-agent:${leaderId}"]`),
    { visible: true, timeoutMs }
  )
  await control.command(
    'waitFor',
    `${form} [data-testid="collaboration-group-leader-agent-${leaderId}"]`,
    {
      visible: true,
      timeoutMs,
    }
  )
  await control.command('fill', form + ' [data-testid="collaboration-group-name"]', { value: name })
  if (collaborator) {
    const members = form + ' [data-testid="collaboration-group-create-add-members"]'
    await control.command('setExpanded', members, { value: 'true', timeoutMs })
    await control.command(
      'clickWhenEnabled',
      `[data-testid="collaboration-group-create-member-human-${collaborator}"]`,
      { timeoutMs }
    )
    await control.command('setExpanded', members, { value: 'false', timeoutMs })
    await control.command(
      'waitFor',
      `${form} [data-testid="collaboration-group-create-responsibility-human-${collaborator}"]`,
      { visible: true, timeoutMs }
    )
  }
  await control.command('clickWhenEnabled', form + ' [data-testid="collaboration-group-create"]', {
    timeoutMs,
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
    await returnFromProjectTeams(control, ACTIVE_WORKBENCH_SELECTOR, 'board')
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
    await assignStoryGroup(control, scoped, projectGroup.id, PROJECT_AGENT_NAME, uiTimeoutMs)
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
    await openProjectTeamRoles(control, ACTIVE_WORKBENCH_SELECTOR, uiTimeoutMs)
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
      if (kind === 'prewarm' || kind === 'compaction' || isReplyPredictionRequest(body))
        return false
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
        await control.command('clickWhenEnabled', TASK_PICKER, {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command(
          'waitFor',
          '[data-testid="model-selector-menu"] [data-testid="workbench-harness-selector"]',
          {
            visible: true,
          }
        )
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
        await control.command('setExpanded', TASK_PICKER, { value: 'false', visible: true })
        await control.command('waitFor', '[data-testid="model-selector-menu"]', { visible: false })
        await control.command('waitFor', '[data-testid="workspace-tab-select-fixed-board"]', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
        await control.command('waitFor', scoped('[data-testid="collaboration-platform-root"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await selectCollaborationDomain(control, ACTIVE_WORKBENCH_SELECTOR, 'cloud')

        const click = id => control.command('click', scoped('[data-testid="' + id + '"]'))
        const waitForId = (id, options = {}) =>
          control.command('waitFor', scoped('[data-testid="' + id + '"]'), {
            timeoutMs: uiTimeoutMs,
            ...options,
          })
        const workspaceName = `${WORKSPACE_NAME}-${process.pid}`
        await waitForId('collaboration-workspace-create', {
          visible: true,
        })
        await click('collaboration-workspace-create')
        await waitForId('collaboration-workspace-name-input')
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

        // Historical human-led assignments must remain attachable after the
        // workspace editor switches to agent-rooted collaboration.
        const creator = { kind: 'human', id: String(workspace.created_by_user_id) }
        const workspaceGroupsPath = `/api/v1/workspaces/${workspace.id}/collaboration-groups`
        const historical = await request(workspaceGroupsPath, {
          method: 'POST',
          body: JSON.stringify({ name: WORKSPACE_GROUP_NAME, leader: creator, members: [creator] }),
        })
        await waitForId('collaboration-workspace-starter-configure-agents', { visible: true })
        await click('collaboration-workspace-starter-configure-agents')
        await waitForId('collaboration-workspace-participants-tab-groups', { visible: true })
        await click('collaboration-workspace-participants-tab-groups')
        await control.command(
          'clickWhenEnabled',
          scoped(`[data-testid="collaboration-group-manage-${historical.id}"]`),
          { timeoutMs: uiTimeoutMs }
        )
        await waitForId(`collaboration-group-leader-human-${creator.id}`, { visible: true })
        const workspaceGroup = await waitForApiValue(
          () => request(workspaceGroupsPath),
          response =>
            response.items?.find(candidate => candidate.name === WORKSPACE_GROUP_NAME) ?? null,
          'Creating a Workspace-owned collaboration group did not persist',
          uiTimeoutMs
        )
        assert.equal(workspaceGroup.id, historical.id)
        assert.equal(workspaceGroup.owner_type, 'workspace')
        assert.equal(workspaceGroup.leader.kind, 'human')
        assert.equal(workspaceGroup.leader.id, String(workspace.created_by_user_id))
        await waitForId(`collaboration-group-detail-${workspaceGroup.id}`, {
          text: WORKSPACE_GROUP_NAME,
        })
        await click('collaboration-group-detail-back')
        await waitForId(`collaboration-group-${workspaceGroup.id}`, { text: WORKSPACE_GROUP_NAME })
        await control.command(
          'scrollIntoView',
          scoped(`[data-testid="collaboration-group-${workspaceGroup.id}"]`)
        )
        await capture(control, 'project-automation-01-workspace-collaboration-group.png')

        const projectName = `${PROJECT_NAME}-${process.pid}`
        await click('collaboration-workspace-nav-projects')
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
        await verifyProjectSettingsNavigation(control, scoped, uiTimeoutMs)
        await openProjectTeamRoles(control, ACTIVE_WORKBENCH_SELECTOR, uiTimeoutMs)
        assert.equal(
          Number(
            await control.command(
              'getElementCount',
              scoped('[data-testid="agent-project-teams"] [role="tablist"]')
            )
          ),
          0,
          'Project collaboration teams must open directly without nested participant tabs'
        )
        await waitForId(`collaboration-group-add-${workspaceGroup.id}`)
        await click(`collaboration-group-add-${workspaceGroup.id}`)
        await waitForApiValue(
          () => request(`/api/v1/cloud-projects/${project.id}/collaboration-groups`),
          response => response.items?.some(candidate => candidate.id === workspaceGroup.id),
          'Adding the Workspace collaboration group to the Project did not persist',
          uiTimeoutMs
        )

        await returnToProjectMembers(control, scoped, uiTimeoutMs)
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
            agentDialogSnapshot.testIds.includes('wework-agent-runtime'),
          'Agent creation must show responsibilities, tools and the executor'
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
        await checkCloudDefinition(control, uiTimeoutMs)
        await control.command('fill', '[data-testid="wework-agent-system-prompt"]', {
          value: '负责 Issue 分解、委派与交付验收。按项目约束完成任务并给出可验证证据。',
        })
        await control.command(
          'click',
          '[data-testid="wework-agent-resource-creator-advanced-toggle"]'
        )
        await control.command('click', '[data-testid="wework-agent-capability-mode-manual"]')
        await control.command('clickWhenEnabled', '[data-testid="wework-agent-mcp-add"]')
        await control.command('clickWhenEnabled', '[data-testid="wework-agent-mcp-mode-json"]')
        await control.command('fill', '[data-testid="wework-agent-mcp"]', { value: '{}' })
        await control.command('clickWhenEnabled', '[data-testid="wework-agent-mcp-apply"]')
        await control.command('waitFor', '[data-testid="wework-agent-mcp-editor"] [role="alert"]', {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('clickWhenEnabled', '[data-testid="wework-agent-mcp-cancel"]')
        await control.command('waitFor', '[data-testid="wework-agent-mcp-editor"]', {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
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
        await openSavedCloudDefinition(
          control,
          request,
          ACTIVE_WORKBENCH_SELECTOR,
          projectAgent,
          uiTimeoutMs
        )
        const selectedModel = await selectFirstSavedCloudModel(control, uiTimeoutMs)
        await selectAgentEnvironment(
          control,
          'wework-agent-environment',
          'policy:project_pool',
          uiTimeoutMs,
          true
        )
        await saveCloudAgentEdit(control, uiTimeoutMs)
        await assertSavedCloudRouting(request, projectAgent, selectedModel, {
          mode: 'project_pool',
        })
        assert.equal(projectAgent.canUse, true, 'A newly created Agent must be usable')
        const membersPath = `/api/share/Team/${projectAgent.wegentTeamId}/members`
        const readProjectGrant = async () => {
          const { members } = await request(membersPath)
          assert.equal(
            members.some(member => member.entity_type === 'workspace'),
            false,
            'Project authorization must not expose the Agent to a workspace'
          )
          const grants = members.filter(member => member.entity_type === 'project')
          assert.equal(grants.length, 1, 'Exactly one project must be authorized')
          const [grant] = grants
          assert.equal(grant.entity_id, String(project.id))
          assert.equal(grant.role, 'Developer')
          assert.equal(grant.status, 'approved')
          return grant
        }
        const projectGrant = await readProjectGrant()
        await control.command('waitFor', '[data-testid="wework-agent-resource-creator"]', {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
        await projectAgentAction(control, ACTIVE_WORKBENCH_SELECTOR, projectAgent.id, 'archive')
        await control.command(
          'waitFor',
          scoped('[data-testid="project-agent-unavailable-' + projectAgent.id + '"]'),
          { text: '已停用' }
        )
        await request(`${membersPath}/${projectGrant.id}`, {
          method: 'PUT',
          body: JSON.stringify({ role: 'Reporter' }),
        })
        const unavailable = await request(
          `/api/v1/cloud-projects/${project.id}/chat-agents?include_archived=true`
        )
        assert.equal(unavailable.find(agent => agent.id === projectAgent.id)?.canUse, false)
        await projectAgentAction(control, ACTIVE_WORKBENCH_SELECTOR, projectAgent.id, 'reactivate')
        await waitForApiValue(
          () => request(`/api/v1/cloud-projects/${project.id}/chat-agents`),
          agents => agents.find(agent => agent.id === projectAgent.id && agent.canUse),
          'Explicit Agent reauthorization did not restore project use',
          uiTimeoutMs
        )
        const restoredGrant = await readProjectGrant()
        assert.equal(
          restoredGrant.id,
          projectGrant.id,
          'Reauthorization must update the existing grant'
        )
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
        await waitForId(`project-agent-unavailable-${projectAgent.id}`, { visible: false })
        await openProjectTeamRoles(control, ACTIVE_WORKBENCH_SELECTOR, uiTimeoutMs)
        await click('collaboration-group-open-create')
        await waitForId('collaboration-group-form')
        await control.command('fill', scoped('[data-testid="collaboration-group-name"]'), {
          value: PROJECT_GROUP_NAME,
        })
        await click('collaboration-group-create-add-members')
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
        assert.equal(projectGroup.leader.id, projectAgent.id)
        await waitForId(`collaboration-group-detail-${projectGroup.id}`, {
          text: PROJECT_GROUP_NAME,
        })
        await click('collaboration-group-detail-back')
        await waitForId(`collaboration-group-${projectGroup.id}`, { text: PROJECT_GROUP_NAME })
        await control.command(
          'scrollIntoView',
          scoped(`[data-testid="collaboration-group-${projectGroup.id}"]`)
        )
        await capture(control, 'project-automation-04-project-collaboration-groups.png')
        if (CLOUD_ONLY) {
          assert.ok(cloudDevice?.id, 'The real Cloud Executor device is unavailable')
          await verifyCloudManagerCancellation(control, projectGroup, cloudDevice)
          await waitForId(`collaboration-group-remove-${workspaceGroup.id}`, { visible: true })
        }

        await click(`collaboration-group-remove-${workspaceGroup.id}`)
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-group-delete-dialog"]')
        )
        await click('collaboration-group-delete-cancel')
        assert.ok(
          (await request(`/api/v1/cloud-projects/${project.id}/collaboration-groups`)).items.some(
            group => group.id === workspaceGroup.id
          ),
          'Cancelling removal must preserve the Project association'
        )
        await click(`collaboration-group-remove-${workspaceGroup.id}`)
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
        const workspaceGroups = await request(workspaceGroupsPath)
        assert.ok(
          workspaceGroups.items.some(candidate => candidate.id === workspaceGroup.id),
          'Removing a Workspace collaboration group from a Project deleted the source resource'
        )

        await click(`collaboration-group-remove-${projectGroup.id}`)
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
        await waitForId(`collaboration-group-available-${workspaceGroup.id}`, {
          text: WORKSPACE_GROUP_NAME,
        })
        await control.command(
          'scrollIntoView',
          scoped(`[data-testid="collaboration-group-available-${workspaceGroup.id}"]`)
        )
        await capture(control, 'project-automation-05-project-groups-removed.png')

        await configureAgent(control, {
          leaderId: projectAgent.id,
          name: DELETABLE_GROUP_NAME,
          timeoutMs: uiTimeoutMs,
        })
        const deletableGroup = await waitForApiValue(
          () => request(`/api/v1/cloud-projects/${project.id}/collaboration-groups`),
          response =>
            response.items?.find(candidate => candidate.name === DELETABLE_GROUP_NAME) ?? null,
          'Creating the deletable collaboration group did not persist',
          uiTimeoutMs
        )
        assert.equal(deletableGroup.leader.kind, 'agent')
        assert.equal(deletableGroup.leader.id, projectAgent.id)
        await waitForId(`collaboration-group-detail-${deletableGroup.id}`, {
          text: DELETABLE_GROUP_NAME,
        })
        await click('collaboration-group-detail-delete')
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
        await waitForId(`collaboration-group-${deletableGroup.id}`, { visible: false })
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

        const { agent } = await verifyWorkspaceAgentDisplayNames(control, request, {
          contentSelector: ACTIVE_WORKBENCH_SELECTOR,
          workspaceId: workspace.id,
          displayName: WORKSPACE_AGENT_DISPLAY_NAME,
          renamedDisplayName: WORKSPACE_AGENT_RENAMED_NAME,
          modelName: selectableModels[0].name,
          timeoutMs: uiTimeoutMs,
        })
        await control.command(
          'clickWhenEnabled',
          scoped('[data-testid="collaboration-workspace-participants-tab-groups"]'),
          { timeoutMs: uiTimeoutMs }
        )
        await configureAgent(control, {
          leaderId: agent.team_id,
          name: WORKSPACE_AGENT_RENAMED_NAME,
          collaborator: creator.id,
          timeoutMs: uiTimeoutMs,
        })
        const assignment = await waitForApiValue(
          () => request(workspaceGroupsPath),
          response => response.items?.find(item => item.name === WORKSPACE_AGENT_RENAMED_NAME),
          'The workspace did not persist the agent and collaborator',
          uiTimeoutMs
        )
        assert.equal(assignment.owner_type, 'workspace')
        assert.equal(assignment.leader.kind, 'agent')
        assert.equal(assignment.leader.id, String(agent.team_id))
        assert.ok(
          assignment.members.some(
            member => member.kind === creator.kind && member.id === creator.id
          )
        )
        await waitForId(`collaboration-group-detail-${assignment.id}`, {
          visible: true,
          text: WORKSPACE_AGENT_RENAMED_NAME,
        })
        await capture(control, 'project-automation-08-workspace-agent-collaborators.png')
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
