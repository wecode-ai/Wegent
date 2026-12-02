import { seedStandInRoleFixture } from '../modules/stand-in-role-fixture.mjs'
import { waitForStandInSchedulerCycle } from '../modules/stand-in-flows.mjs'
import { openStandInSettings } from '../modules/stand-in-profile-navigation.mjs'
import { verifyCloudAssignmentReceipts } from '../modules/issue-assignment-receipts.mjs'
import { verifyStandInAssignmentDelivery } from '../modules/stand-in-assignment-delivery.mjs'
import { openProjectStandIn } from '../modules/stand-in-flows.mjs'
import { verifyRemoteStandInProjectScope } from '../modules/stand-in-project-connections.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID } from '../modules/shared.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  assertStandInAccountDevice,
  chooseStandInExecutionDevice,
} from '../modules/stand-in-instance-flows.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  revealCollaborationSidebarElement,
  reloadMainWindow,
  selectCollaborationDomain,
  configureFirstProjectExecutionEnvironment,
  selectCollaborationProjectView,
} from '../modules/workspace-flows.mjs'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const MARKER = `STAND_IN_CLOUD_${process.pid}`

async function until(load, accept, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs
  let latest
  while (Date.now() < deadline) {
    latest = await load()
    const result = accept(latest)
    if (result) return result === true ? latest : result
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  assert.fail(`${message}: ${JSON.stringify(latest)}`)
}

/** Verify independent cloud stand-ins execute on their authorized remote Executor without local leaks. */
export function createDesktopScenario({
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workbenchReadyTimeoutMs,
  captureScreenshot,
  workspacePath,
}) {
  let backendUrl
  let cloudEnvironment
  let authToken
  let socket
  let requests = 0
  let agentRequests = 0
  let assignmentDelivery
  let user
  let project
  let workspace
  let remote
  const request = async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`${backendUrl}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${authToken}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
    const result = await response.json()
    assert.equal(response.ok, true, `${path}: ${JSON.stringify(result)}`)
    return result
  }
  const patchPersonalAssistant = body => request('/v1/personal-assistant', body, 'PATCH')
  const assistantDefinitionInputs = account =>
    account.definitions.map(definition => ({
      roleId: definition.roleId,
      name: definition.team?.metadata?.displayName ?? definition.bot?.metadata?.displayName ?? '',
      prompt: definition.ghost?.spec?.systemPrompt ?? '',
      executionDeviceId: definition.bot?.spec?.execution_policy?.environment_id,
    }))
  const rpc = async (method, params, deviceId = REMOTE_DOCKER_DEVICE_ID) => {
    const ack = await socket.timeout(uiTimeoutMs).emitWithAck('runtime:request', {
      type: 'request',
      id: crypto.randomUUID(),
      method,
      params,
      device_id: deviceId,
      timeout_seconds: uiTimeoutMs / 1000,
    })
    assert.equal(ack.ok, true, `${method}: ${JSON.stringify(ack.error)}`)
    return ack.result
  }
  const settingsParams = () => ({
    projectId: String(project.id),
    userId: user.id,
    projectStore: 'cloud',
  })
  const createIssue = title =>
    request(`/v1/cloud-projects/${project.id}/loop-items`, {
      title,
      description: `${MARKER}，核对后直接回复结果。`,
      assignee_user_id: user.id,
    })
  const bindings = issue => request(`/v1/loop-items/${issue.id}/tasks`)

  return {
    requiresCloudEnvironment: true,
    async prepareCloud(cloud) {
      cloudEnvironment = cloud
      backendUrl = cloud.backendUrl
      authToken = cloud.authToken
      await request('/admin/setup-complete', {})
      user = await request('/users/me')
      workspace = await request('/v1/workspaces', { name: `${MARKER}-空间` })
      project = await request('/v1/cloud-projects', {
        workspace_id: workspace.id,
        name: `${MARKER}-项目`,
        task_provider: 'local',
      })
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      const text = JSON.stringify(body)
      if (text.includes(MARKER) && !['prewarm', 'compaction'].includes(codexRequestKind(body)))
        requests += 1
      if (
        text.includes(`${MARKER}_AGENT`) &&
        !['prewarm', 'compaction'].includes(codexRequestKind(body))
      )
        agentRequests += 1
      const id = `${MARKER}-${Date.now()}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(
        createSse([
          responseCreated(id),
          assistantMessage('任务已核对，请检查结果。'),
          responseCompleted(id),
        ])
      )
      return true
    },
    async verify(control) {
      const { io } = createRequire(
        new URL('../../../../packages/chat-core/package.json', import.meta.url)
      )(process.env.WEWORK_E2E_SOCKET_IO_CLIENT || 'socket.io-client')
      socket = io(`${backendUrl}/wework-runtime`, {
        path: '/socket.io',
        transports: ['websocket'],
        auth: { token: authToken },
        autoConnect: false,
        forceNew: true,
        reconnection: false,
        timeout: uiTimeoutMs,
      })
      try {
        await new Promise((resolve, reject) => {
          socket.once('connect', resolve)
          socket.once('connect_error', reject)
          socket.connect()
        })
        remote = await until(
          () => request('/devices/online'),
          result =>
            result.items.find(
              device => device.device_id === REMOTE_DOCKER_DEVICE_ID && device.status === 'online'
            ),
          workbenchReadyTimeoutMs,
          'Real remote Executor is offline'
        )
        const catalog = await rpc('runtime.runner.catalog', {})
        const model = catalog.models.find(row => row.runtime === 'codex' && row.is_default)
        assert.ok(model, 'Remote Executor has no native default Codex model')
        const localProject = await requestExecutor(
          control,
          'projects.create',
          { name: `${MARKER}-当前电脑项目` },
          uiTimeoutMs
        )
        await ensureExperimentalFeaturesEnabled(control)
        await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
        await selectCollaborationDomain(control, CONTENT, 'cloud')
        await revealCollaborationSidebarElement(
          control,
          `${CONTENT} [data-testid="collaboration-workspace-project-${project.id}"]`
        )
        await control.command(
          'click',
          `${CONTENT} [data-testid="collaboration-workspace-project-${project.id}"]`
        )
        await configureFirstProjectExecutionEnvironment(
          control,
          CONTENT,
          modelResponseTimeoutMs,
          remote.id
        )
        const authorized = await request(`/v1/cloud-projects/${project.id}/execution-environments`)
        assert.ok(
          authorized.items.some(
            row =>
              row.can_use && [row.device_key, row.app_device_id].includes(REMOTE_DOCKER_DEVICE_ID)
          ),
          `Remote device must have an active project authorization: ${JSON.stringify(authorized.items.map(row => ({ device_key: row.device_key, app_device_id: row.app_device_id, can_use: row.can_use, status: row.status })))}`
        )
        await request(`/v1/cloud-projects/${project.id}/chat-agents`, {
          name: '云端助理助手',
          runtime: 'codex',
          system_prompt: `${MARKER}_AGENT`,
          execution_policy: { mode: 'fixed', environment_id: String(remote.id) },
          model_policy: {
            mode: 'fixed',
            model: {
              runtime: model.runtime,
              provider: model.provider,
              model_id: model.model_id,
              source: 'native',
            },
          },
        })
        const historical = await createIssue('启用云端助理前已分配')
        // The real inbox must resolve the stored assigner, without additional inbox lookups.
        const beforeStandIn = await request('/v1/wework-notifications?category=collaboration')
        const historicalNotice = beforeStandIn.items.find(
          row => row.payload.itemId === historical.id
        )
        assert.ok(historicalNotice, 'The human assignment notification must exist')
        assert.equal(historicalNotice.payload.actorName, user.user_name)
        await control.command('click', '[data-testid="wework-notifications-button"]')
        await control.command(
          'click',
          '[data-testid="wework-notifications-category-collaboration"]'
        )
        await control.command('click', '[data-testid="wework-notifications-refresh"]')
        await control.command(
          'waitFor',
          `[data-testid="wework-notification-${historicalNotice.id}"]`,
          { text: user.user_name }
        )
        await captureScreenshot(
          control,
          'assignment-notification-layout.png',
          '[data-testid="wework-notifications-popover"]'
        )
        await control.command('click', '[data-testid="wework-notifications-button"]')
        await selectCollaborationProjectView(control, CONTENT, 'board')
        await control.command('waitFor', `${CONTENT} [data-testid="cloud-board-toolbar"]`, {
          timeoutMs: uiTimeoutMs,
        })
        await seedStandInRoleFixture(
          (method, params) => requestExecutor(control, method, params, uiTimeoutMs),
          user.id
        )
        await openProjectStandIn(control, `${CONTENT} [data-testid="stand-in-open"]`, {
          requirements: false,
        })
        const currentDevice = JSON.parse(
          await control.command('getLocalExecutorStatus', 'body')
        ).deviceId
        assert.ok(currentDevice)
        assert.notEqual(currentDevice, REMOTE_DOCKER_DEVICE_ID)
        // Seed the independent device before its settings are loaded by the renderer.
        await seedStandInRoleFixture(rpc, user.id)
        await rpc('runtime.stand_in.onboarding.complete', {
          userId: user.id,
          weeklyReview: false,
          language: 'zh-CN',
        })
        await control.command('navigate', 'body', { value: '/stand-in' })
        await chooseStandInExecutionDevice(control, REMOTE_DOCKER_DEVICE_ID, uiTimeoutMs, () =>
          assertStandInAccountDevice(
            user.id,
            REMOTE_DOCKER_DEVICE_ID,
            uiTimeoutMs,
            cloudEnvironment
          )
        )
        const remoteDraft = await rpc('runtime.stand_in.get', settingsParams())
        await control.command('navigate', 'body', {
          value: `/stand-in?${new URLSearchParams({ deviceId: REMOTE_DOCKER_DEVICE_ID, profileId: remoteDraft.id, settingsRequest: crypto.randomUUID() })}`,
        })
        await control.command('waitFor', '[data-testid="stand-in-settings"]', {
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', '[data-testid="stand-in-role-name"]', {
          timeoutMs: uiTimeoutMs,
        })
        await verifyRemoteStandInProjectScope(control, localProject.id, String(project.id))
        assert.equal(
          await control.command('getElementCount', '[data-testid="stand-in-agent"]'),
          '0'
        )
        await control.command('waitFor', '[data-testid="stand-in-prompt"]')
        await control.command('fill', '[data-testid="stand-in-prompt"]', { value: MARKER })
        await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
        await control.command('waitFor', '[data-testid="stand-in-settings"]', { visible: false })
        const remoteSettings = await rpc('runtime.stand_in.get', settingsParams())
        assert.equal(remoteSettings.enabled, true)
        assert.equal(Object.hasOwn(remoteSettings, 'agentId'), false)
        assert.equal(Object.hasOwn(remoteSettings, 'agentResourceId'), false)
        assert.equal(Object.hasOwn(remoteSettings, 'agentProject'), false)
        assert.equal(remoteSettings.executionDeviceId, REMOTE_DOCKER_DEVICE_ID)
        const localSettings = await requestExecutor(
          control,
          'runtime.stand_in.get',
          settingsParams(),
          uiTimeoutMs
        )
        assert.equal(
          localSettings.enabled,
          false,
          'Cloud configuration leaked into the desktop Executor'
        )
        await openStandInSettings(control)
        await control.command('clickWhenEnabled', '[data-testid="stand-in-advanced-open"]')
        assert.equal(
          await control.command('getElementCount', '[data-testid="stand-in-device"]'),
          '0'
        )
        await control.command('click', '[data-testid="stand-in-close"]')
        await control.command('waitFor', '[data-testid="stand-in-settings"]', { visible: false })

        const onlineDevices = await request('/devices/online')
        const desktop = onlineDevices.items.find(device =>
          [device.device_id, device.app_device_id].includes(currentDevice)
        )
        assert.ok(desktop, 'The current desktop must be a registered device')
        await request(`/v1/workspaces/${workspace.id}/execution-environments`, {
          device_id: desktop.id,
        })
        await request(`/v1/cloud-projects/${project.id}/execution-environments`, {
          device_id: desktop.id,
        })
        await control.command('navigate', 'body', { value: '/stand-in' })
        await chooseStandInExecutionDevice(control, currentDevice, uiTimeoutMs, () =>
          assertStandInAccountDevice(user.id, currentDevice, uiTimeoutMs, cloudEnvironment)
        )
        await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
        // Secondary role on the old primary device keeps its sidebar badge after @primary migrates.
        await control.command(
          'waitFor',
          `${CONTENT} [data-testid="stand-in-project-${project.id}"]`,
          { timeoutMs: uiTimeoutMs }
        )
        const localEnabled = await requestExecutor(
          control,
          'runtime.stand_in.save',
          {
            ...settingsParams(),
            settings: { ...localSettings, enabled: true, tags: ['local-only'], prompt: MARKER },
          },
          uiTimeoutMs
        )
        const issue = await createIssue('云端设备自动接手')
        const bound = await until(
          () => bindings(issue),
          rows => rows[0],
          modelResponseTimeoutMs,
          'Remote task was not bound'
        )
        assert.equal(bound.device_id, REMOTE_DOCKER_DEVICE_ID)
        await until(
          () => rpc('runtime.tasks.list', { preferCached: true }),
          result =>
            result.workspaces
              .flatMap(workspace => workspace.tasks)
              .find(task => task.taskId === bound.task_id),
          modelResponseTimeoutMs,
          'The bound remote task was not created on its owning Runtime'
        )
        await until(
          () => rpc('runtime.tasks.get', { taskId: bound.task_id }),
          result => {
            assert.notEqual(result.task?.status, 'failed', JSON.stringify(result))
            return result.task?.status === 'done'
          },
          modelResponseTimeoutMs,
          'Remote task did not complete'
        )
        assert.equal(requests, 1)
        assert.equal(
          agentRequests,
          0,
          'The independent remote stand-in must not inherit project agent prompts'
        )

        // Stand-in progress belongs to the original human assignment notification.
        const inbox = await request('/v1/wework-notifications?category=collaboration')
        const assignmentNotification = inbox.items.find(
          row => row.kind === 'issue_dispatch_assignment' && row.payload.itemId === issue.id
        )
        assert.ok(assignmentNotification, 'The cloud assignment must retain its notification')
        await control.command('click', '[data-testid="wework-notifications-button"]')
        await control.command(
          'click',
          '[data-testid="wework-notifications-category-collaboration"]'
        )
        const processing = `[data-testid="notification-processing-${assignmentNotification.id}"]`
        await control.command('waitFor', processing)
        await control.command(
          'waitFor',
          `[data-testid="notification-stand-in-status-${assignmentNotification.id}"]`,
          { text: '处理完毕' }
        )
        assert.equal(await control.command('getElementCount', processing), '1')
        await control.command('waitFor', processing, { text: '助理处理' })
        assert.ok(
          (await control.command('getText', processing)).includes('云端设备自动接手'),
          'Completed stand-in notification must preserve its assignment title'
        )
        await captureScreenshot(
          control,
          'stand-in-notifications-layout.png',
          '[data-testid="wework-notifications-popover"]'
        )
        await control.command('click', '[data-testid="wework-notifications-button"]')

        // Completed cloud notifications open the original Issue, not the Runtime task.
        await control.command('click', '[data-testid="wework-notifications-button"]')
        await control.command(
          'click',
          '[data-testid="wework-notifications-category-collaboration"]'
        )
        const entryTestId =
          assignmentNotification.payload.action === 'create_personal_task'
            ? 'issue-dispatch-notification-create-task'
            : `wework-notification-${assignmentNotification.id}`
        await control.command('click', `${processing} [data-testid="${entryTestId}"]`)
        await control.command('waitFor', `${CONTENT} [data-testid="cloud-todo-detail-title"]`)
        assert.equal(
          await control.command('getValue', `${CONTENT} [data-testid="cloud-todo-detail-title"]`),
          issue.title
        )
        await verifyCloudAssignmentReceipts(control, issue.id, request, captureScreenshot, {
          backendUrl,
          authToken,
          workspaceId: workspace.id,
          database: cloudEnvironment,
        })
        await control.command('click', `${CONTENT} [data-testid="cloud-todo-detail-close"]`)

        // Another device must respect an existing ordinary task binding.
        await requestExecutor(
          control,
          'runtime.stand_in.save',
          {
            ...settingsParams(),
            settings: { ...localEnabled, tags: [] },
          },
          uiTimeoutMs
        )
        // Observe a full configured scheduler interval plus timer jitter.
        await waitForStandInSchedulerCycle()
        assert.equal((await bindings(issue)).length, 1, 'Another device duplicated existing work')
        assert.equal(requests, 1)
        assert.equal(
          (await bindings(historical)).length,
          0,
          'Enabling Stand-in backfilled a historical assignment'
        )
        await reloadMainWindow(control, 'Cloud Stand-in did not survive renderer reload')
        await control.command(
          'waitFor',
          `${CONTENT} [data-testid="stand-in-project-${project.id}"]`
        )
        const latest = await requestExecutor(
          control,
          'runtime.stand_in.get',
          settingsParams(),
          uiTimeoutMs
        )
        await requestExecutor(
          control,
          'runtime.stand_in.save',
          { ...settingsParams(), settings: { ...latest, enabled: false } },
          uiTimeoutMs
        )
        await rpc('runtime.stand_in.save', {
          ...settingsParams(),
          settings: { ...remoteSettings, enabled: false },
        })
        const localRpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
        const localIdentity = await localRpc('runtime.stand_in.device_identity', {})
        assert.ok(
          localIdentity.backendDeviceId,
          'The local App must expose its unique Backend route'
        )
        const projectKey = `local-cloud-receipt-${process.pid}`
        await control.command('seedLocalProject', 'body', {
          value: JSON.stringify({ projectKey, name: projectKey, path: workspacePath }),
        })
        const cloudDevice = onlineDevices.items.find(device => device.device_id === CLOUD_DEVICE_ID)
        assert.ok(cloudDevice, 'The real cloud Executor must be registered')
        assert.equal(cloudDevice.device_type, 'cloud')
        for (const scope of [`workspaces/${workspace.id}`, `cloud-projects/${project.id}`]) {
          await request(`/v1/${scope}/execution-environments`, { device_id: cloudDevice.id })
        }
        const cloudRpc = (method, params) => rpc(method, params, CLOUD_DEVICE_ID)
        await seedStandInRoleFixture(cloudRpc, user.id)
        await cloudRpc('runtime.stand_in.onboarding.complete', {
          userId: user.id,
          weeklyReview: false,
          language: 'zh-CN',
        })
        const context = {
          request,
          params: settingsParams(),
          marker: MARKER,
          uiTimeoutMs,
          modelResponseTimeoutMs,
          until,
        }
        const local = await verifyStandInAssignmentDelivery(
          {
            label: 'local',
            rpc: localRpc,
            deviceId: localIdentity.backendDeviceId,
            workspace: { projectKey, workspacePath, executionMode: 'current_workspace' },
          },
          context
        )
        const cloud = await verifyStandInAssignmentDelivery(
          { label: 'cloud', rpc: cloudRpc, deviceId: CLOUD_DEVICE_ID },
          context
        )
        assignmentDelivery = { local, cloud }

        // Verify stop intent and role retirement clear the sidebar badge and block new intake.
        const projectBadge = `${CONTENT} [data-testid="stand-in-project-${project.id}"]`
        const projectRowSelector = `${CONTENT} [data-testid="collaboration-workspace-project-${project.id}"]`
        const reenabledRemote = await rpc('runtime.stand_in.get', settingsParams())
        await rpc('runtime.stand_in.save', {
          ...settingsParams(),
          settings: { ...reenabledRemote, enabled: true, tags: [] },
        })
        await reloadMainWindow(
          control,
          'Renderer did not reload after re-enabling remote secondary role'
        )
        await control.command('waitFor', projectBadge, { timeoutMs: uiTimeoutMs })

        const stopRequestId = `stop-remote-${process.pid}`
        await patchPersonalAssistant({
          stopIntent: {
            deviceId: REMOTE_DOCKER_DEVICE_ID,
            operation: 'mark',
            requestId: stopRequestId,
            expectedRequestId: null,
          },
        })
        await reloadMainWindow(control, 'Renderer did not reload after stopping remote device')
        await control.command('waitFor', projectRowSelector, { timeoutMs: uiTimeoutMs })
        await control.command('waitFor', projectBadge, { visible: false, timeoutMs: uiTimeoutMs })
        assert.deepEqual(
          (await rpc('runtime.stand_in.list', { userId: user.id })).items,
          [],
          'Stopped remote Executor must not list automatic stand-in projects'
        )
        const requestsBeforeStop = requests
        const stoppedIssue = await createIssue('已停止远端设备不应自动接手')
        await waitForStandInSchedulerCycle()
        assert.equal(
          (await bindings(stoppedIssue)).length,
          0,
          'Stopped remote device must not accept new Issues'
        )
        assert.equal(requests, requestsBeforeStop)
        assert.equal(
          await control.command('getElementCount', projectBadge),
          '0',
          'Stopped remote device must keep its sidebar badge hidden'
        )

        // Retire the secondary role in the cloud account, then clear stopIntent on the device.
        const accountBeforeRetire = (await request('/v1/personal-assistant')).assistant
        assert.ok(accountBeforeRetire, 'Cloud personal assistant account must exist')
        const baseDefinitions = assistantDefinitionInputs(accountBeforeRetire)
        const registered = await patchPersonalAssistant({
          revision: accountBeforeRetire.revision,
          desired: {
            definitions: [
              ...baseDefinitions.filter(entry => entry.roleId !== 'default'),
              {
                roleId: 'default',
                name: 'Remote secondary role',
                prompt: MARKER,
                executionDeviceId: REMOTE_DOCKER_DEVICE_ID,
              },
            ],
          },
        })
        const retired = await patchPersonalAssistant({
          revision: registered.assistant.revision,
          desired: {
            definitions: baseDefinitions.filter(entry => entry.roleId !== 'default'),
          },
        })
        assert.ok(
          retired.assistant.retiredRoleIds.includes('default'),
          'Removing the secondary role definition must record it in retiredRoleIds'
        )
        await patchPersonalAssistant({
          stopIntent: {
            deviceId: REMOTE_DOCKER_DEVICE_ID,
            operation: 'clear',
            requestId: stopRequestId,
          },
        })
        await reloadMainWindow(control, 'Renderer did not reload after retiring secondary role')
        await control.command('waitFor', projectRowSelector, { timeoutMs: uiTimeoutMs })
        await control.command('waitFor', projectBadge, { visible: false, timeoutMs: uiTimeoutMs })
        assert.deepEqual(
          (await rpc('runtime.stand_in.list', { userId: user.id })).items,
          [],
          'Retired secondary role must not be listed on the remote Executor'
        )
        const retiredIssue = await createIssue('已退休次级角色不应自动接手')
        await waitForStandInSchedulerCycle()
        assert.equal(
          (await bindings(retiredIssue)).length,
          0,
          'Retired secondary role must not accept new Issues'
        )
        assert.equal(
          (await bindings(stoppedIssue)).length,
          0,
          'Clearing stopIntent must not let a retired role accept earlier Issues'
        )
        assert.equal(requests, requestsBeforeStop)
        assert.equal(
          await control.command('getElementCount', projectBadge),
          '0',
          'Retired secondary role must keep its sidebar badge hidden'
        )
      } finally {
        socket.disconnect()
      }
    },
    diagnostics() {
      return {
        projectId: project?.id,
        remoteDeviceId: remote?.device_id,
        requests,
        agentRequests,
        assignmentDelivery,
      }
    },
  }
}
