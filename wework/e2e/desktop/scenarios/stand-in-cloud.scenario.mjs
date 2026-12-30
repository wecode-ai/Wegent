import { createCloudActionConfirmation } from '../modules/stand-in-cloud-action-confirmation.mjs'
import { execFile } from 'node:child_process'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { writeFile } from 'node:fs/promises'
import { verifyArchivedStandInNotification } from '../modules/stand-in-archived-notification.mjs'
import { seedStandInRoleFixture } from '../modules/stand-in-role-fixture.mjs'
import {
  openProjectStandIn,
  sendStandInNotificationFollowUp,
  waitForStandInSchedulerCycle,
} from '../modules/stand-in-flows.mjs'
import { openStandInSettings } from '../modules/stand-in-profile-navigation.mjs'
import { verifyCloudAssignmentReceipts } from '../modules/issue-assignment-receipts.mjs'
import { createStandInAssignmentFirstReview } from '../modules/stand-in-assignment-first-review.mjs'
import {
  createReciprocalDelegation,
  runReciprocalDelegation,
} from '../modules/stand-in-reciprocal-delegation.mjs'
import { verifyStandInAssignmentDelivery } from '../modules/stand-in-assignment-delivery.mjs'
import { measureResourceUsage } from '../resource-usage.mjs'
import { verifyRemoteStandInProjectScope } from '../modules/stand-in-project-connections.mjs'
import { createRemoteControlAuthProbe } from '../modules/remote-control-auth.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import {
  CLOUD_DEVICE_ID,
  REMOTE_DOCKER_DEVICE_ID,
  processIsAlive,
  waitForExecutorRuntimeEvidence,
} from '../modules/shared.mjs'
import { withTimeout } from '../modules/wait.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { standInDelegationRecovery } from '../modules/stand-in-delegation-recovery.mjs'
import { createStandInIssueCloudFollowup } from '../modules/stand-in-issue-cloud-followup.mjs'
import {
  assertStandInAccountDevice,
  chooseStandInExecutionDevice,
  verifyStandInDeviceTurn,
} from '../modules/stand-in-instance-flows.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  revealCollaborationSidebarElement,
  reloadMainWindow,
  selectCollaborationDomain,
  configureFirstProjectExecutionEnvironment,
  selectCollaborationProjectView,
  currentRuntimeTaskFromDebugSnapshot,
  waitForWorkbenchDebugState,
} from '../modules/workspace-flows.mjs'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  delegatedTaskResultEvents,
  latestModelInputText,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const run = promisify(execFile)
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const MARKER = `STAND_IN_CLOUD_${process.pid}`

const NOTIFICATION_FOLLOW_UP = MARKER + '_NOTIFICATION_FOLLOW_UP'
const NOTIFICATION_REPLY = '云端原任务已收到追问。'
const REVERSE_WORKER_ROLE = 'reciprocal-desktop-worker'
const REVERSE_WORKER_TITLE = '本机反向验收'
const REVERSE_WORKER_MESSAGE = '请在本机执行反向验收，并委派给云端整理与复核。'
const REVERSE_OWNER_ROLE = 'reciprocal-cloud-owner'
const REVERSE_OWNER_TITLE = '云端验收发起人'
const REVERSE_REQUEST = '在云端发起跨设备反向验收。'
const REVERSE_WORKER_RESULT = '本机核验完成，云端清单与复核均通过。'
const REVERSE_FINAL = '云端原会话已收到反向验收结果。'
async function captureAssignmentResources(snapshotResourceUsage) {
  const startedAt = new Date().toISOString()
  const startedAtMs = performance.now()
  const counters = await snapshotResourceUsage()
  const finishedAtMs = performance.now()
  const timing = {
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(finishedAtMs - startedAtMs),
  }
  return { counters, timing, startedAtMs, finishedAtMs }
}

function measureAssignmentResources(before, after) {
  const { digests, ...usage } = measureResourceUsage(before.counters, after.counters)
  return {
    durationMs: Math.round(after.startedAtMs - before.finishedAtMs),
    ...usage,
    topDigestsByStatements: digests.toSorted((a, b) => b.statements - a.statements).slice(0, 10),
    topDigestsByRowsExamined: digests
      .toSorted((a, b) => b.rowsExamined - a.rowsExamined)
      .slice(0, 10),
  }
}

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
  resultDir,
}) {
  let backendUrl
  let cloudEnvironment
  let runtimeCloud
  let snapshotResourceUsage
  let assignmentPlanDatabaseUrl
  let remoteExecutorRuntimeLogPath
  let restartDesktopApp
  let reverseWorkerRequests = 0
  const reverseDispatchReady = Promise.withResolvers()
  const reverseDispatchDecision = Promise.withResolvers()
  let authToken
  let deviceKey
  let socket
  let requests = 0
  let agentRequests = 0
  let assignmentDelivery
  let assignmentFirstReviews
  const assignmentFirstReview = createStandInAssignmentFirstReview(workspacePath)
  const reverseReciprocal = createReciprocalDelegation(REVERSE_WORKER_RESULT, REVERSE_FINAL, {
    owner: { roleId: REVERSE_OWNER_ROLE, title: REVERSE_OWNER_TITLE },
    worker: {
      roleId: REVERSE_WORKER_ROLE,
      title: REVERSE_WORKER_TITLE,
      message: REVERSE_WORKER_MESSAGE,
    },
    message: REVERSE_REQUEST,
    beforeWorkerDispatch() {
      reverseDispatchReady.resolve()
      return reverseDispatchDecision.promise
    },
  })
  const reverseRecovery = standInDelegationRecovery()
  const issueCloudFollowup = createStandInIssueCloudFollowup()
  let reverseWorkerDeviceId
  let actionConfirmation
  let user
  let project
  let workspace
  let remote
  const remoteControlAuth = createRemoteControlAuthProbe()
  const request = async (path, body, token = authToken, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`${backendUrl}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
    const result = await response.json()
    assert.equal(response.ok, true, `${path}: ${JSON.stringify(result)}`)
    return result
  }
  const patchPersonalAssistant = body => request('/v1/personal-assistant', body, authToken, 'PATCH')
  const assistantDefinitionInputs = account =>
    account.definitions.map(definition => ({
      roleId: definition.roleId,
      name: definition.team?.metadata?.displayName ?? definition.bot?.metadata?.displayName ?? '',
      prompt: definition.ghost?.spec?.systemPrompt ?? '',
      executionDeviceId: definition.bot?.spec?.execution_policy?.environment_id,
    }))
  const requestAck = (method, params, deviceId = REMOTE_DOCKER_DEVICE_ID) =>
    socket.timeout(uiTimeoutMs).emitWithAck('runtime:request', {
      type: 'request',
      id: crypto.randomUUID(),
      method,
      params,
      device_id: deviceId,
      timeout_seconds: uiTimeoutMs / 1000,
    })
  const rpc = async (method, params, deviceId) => {
    const ack = await requestAck(method, params, deviceId)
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

  async function openCompletedAssignmentNotification(control, issue) {
    const inbox = await request('/v1/wework-notifications?category=collaboration')
    const notice = inbox.items.find(
      row => row.kind === 'issue_dispatch_assignment' && row.payload.itemId === issue.id
    )
    assert.ok(notice, 'The cloud assignment must retain its notification')
    await control.command('click', '[data-testid="wework-notifications-button"]')
    await control.command('click', '[data-testid="wework-notifications-category-collaboration"]')
    const processing = `[data-testid="notification-processing-${notice.id}"]`
    await control.command('waitFor', processing)
    await control.command('waitFor', `[data-testid="notification-stand-in-status-${notice.id}"]`, {
      text: '处理完毕',
      timeoutMs: modelResponseTimeoutMs,
    })
    assert.equal(await control.command('getElementCount', processing), '1')
    await control.command('waitFor', processing, { text: '助理处理' })
    assert.ok(
      (await control.command('getText', processing)).includes(issue.title),
      'Completed stand-in notification must preserve its assignment title'
    )
    return { notice, processing }
  }

  return {
    requiresCloudEnvironment: true,
    backendEnv: { WEGENT_E2E_TRACE_ASSIGNMENT_HISTORY: '1' },
    reviewApproval: body => assignmentFirstReview.reviewApproval(body),
    async prepareCloud(cloud) {
      cloudEnvironment = cloud
      backendUrl = cloud.backendUrl
      authToken = cloud.authToken
      await request('/admin/setup-complete', {})
      user = await request('/users/me')
      const credential = await request('/api-keys', { name: MARKER })
      assert.ok(
        credential.key?.startsWith('wg-'),
        'Cloud Issue fixture requires a personal API key'
      )
      deviceKey = credential.key
      workspace = await request('/v1/workspaces', { name: `${MARKER}-空间` })
      project = await request('/v1/cloud-projects', {
        workspace_id: workspace.id,
        name: `${MARKER}-项目`,
        task_provider: 'local',
      })
    },
    setCloudEnvironment(cloud) {
      runtimeCloud = cloud
      assignmentPlanDatabaseUrl = cloud.databaseUrl
      snapshotResourceUsage = () => cloud.snapshotResourceUsage()
      remoteExecutorRuntimeLogPath = cloud.remoteExecutorRuntimeLogPath
      actionConfirmation = createCloudActionConfirmation(
        join(cloud.runtimeWorkspaceRoot, 'cloud-stand-in-confirmation')
      )
    },
    setRestartDesktopApp(restart) {
      restartDesktopApp = restart
    },
    prepareRemoteEnvironment({ appEnvironment, dockerEnvironment }) {
      // Use another HTTP entry point to the same backend while keeping the Socket endpoint.
      const remoteBackend = new URL(appEnvironment.WEGENT_BACKEND_URL)
      remoteBackend.hostname = 'localhost'
      assert.notEqual(remoteBackend.origin, new URL(backendUrl).origin)
      appEnvironment.WEGENT_BACKEND_URL = remoteBackend.origin
      appEnvironment.WEGENT_AUTH_TOKEN = deviceKey
      dockerEnvironment.WEGENT_AUTH_TOKEN = deviceKey
    },
    async cleanup() {
      reverseDispatchDecision.resolve(false)
      reverseRecovery.release()
      reverseReciprocal.release()
      if (process.env.GITHUB_ACTIONS !== 'true' || !project || !user) return
      // The runner finalizes the resource budget before scenario cleanup.
      try {
        assert.ok(
          assignmentPlanDatabaseUrl,
          'The assignment plan requires the isolated CI database'
        )
        const { stdout } = await run(
          'uv',
          [
            'run',
            '--no-sync',
            'python',
            join(repoRoot, 'wework/e2e/desktop/support/assignment-history-query-plan.py'),
            String(project.id),
            String(user.id),
          ],
          {
            cwd: join(repoRoot, 'backend'),
            env: {
              ...process.env,
              PYTHONPATH: [join(repoRoot, 'backend'), repoRoot, process.env.PYTHONPATH]
                .filter(Boolean)
                .join(delimiter),
              WEWORK_E2E_DATABASE_URL: assignmentPlanDatabaseUrl,
            },
            timeout: 20_000,
          }
        )
        await writeFile(join(resultDir, 'assignment-history-query-plan.json'), stdout)
      } catch (error) {
        const stderr = typeof error.stderr === 'string' ? error.stderr : ''
        const exception = stderr.match(/^([\w.]+(?:Error|Exception)):\s*(?:\((\d+),)?/m)
        const frames = [...stderr.matchAll(/assignment-history-query-plan\.py", line (\d+),/g)]
        console.warn('[assignment-history-query-plan] capture failed', {
          code: error.code,
          signal: error.signal,
          exception: exception?.[1],
          databaseErrorCode: exception?.[2],
          helperLine: frames.at(-1)?.[1],
        })
      }
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      const input = Array.isArray(body.input) ? body.input : []
      const latest = JSON.stringify(input.filter(item => item.role === 'user').at(-1) ?? '')
      if (latest.includes(REVERSE_WORKER_MESSAGE)) reverseWorkerRequests++
      const reply = (response, resultEvents) => {
        const resultId = `${MARKER}-result-${crypto.randomUUID()}`
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([responseCreated(resultId), ...resultEvents, responseCompleted(resultId)])
        )
      }
      if (await remoteControlAuth.handleMobileModel(body, response, reply)) return true
      if (
        await reverseRecovery.handleModel(
          body,
          latest,
          response,
          reply,
          REVERSE_WORKER_ROLE,
          reverseWorkerDeviceId
        )
      )
        return true
      const resultEvents =
        issueCloudFollowup.model(body, latest) ??
        (await reverseReciprocal.handleModel(body, latest)) ??
        delegatedTaskResultEvents(body)
      if (resultEvents) {
        reply(response, resultEvents)
        return true
      }
      const text = JSON.stringify(body)
      if (text.includes(MARKER) && !['prewarm', 'compaction'].includes(codexRequestKind(body)))
        requests += 1
      if (
        text.includes(`${MARKER}_AGENT`) &&
        !['prewarm', 'compaction'].includes(codexRequestKind(body))
      )
        agentRequests += 1
      const actionEvents = actionConfirmation?.respond(body)
      const id = `${MARKER}-${Date.now()}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(
        createSse([
          responseCreated(id),
          ...(remoteControlAuth.respond(body) ??
            assignmentFirstReview.respond(body) ??
            actionEvents ?? [
              assistantMessage(
                latestModelInputText(body).includes(NOTIFICATION_FOLLOW_UP)
                  ? NOTIFICATION_REPLY
                  : '任务已核对，请检查结果。'
              ),
            ]),
          responseCompleted(id),
        ])
      )
      return true
    },
    async verify(control) {
      async function openCloudProject() {
        await control.command(
          'clickWhenEnabled',
          '[data-testid="workspace-tab-select-fixed-board"]',
          { timeoutMs: uiTimeoutMs }
        )
        await selectCollaborationDomain(control, CONTENT, 'cloud')
        const projectSelector = `${CONTENT} [data-testid="collaboration-workspace-project-${project.id}"]`
        await revealCollaborationSidebarElement(control, projectSelector, uiTimeoutMs)
        await control.command('click', projectSelector)
        await control.command('waitFor', `${projectSelector}[aria-current="page"]`, {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
      }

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
        const projects = await request('/v1/cloud-projects', undefined, deviceKey)
        assert.ok(
          projects.items.some(row => String(row.id) === String(project.id)),
          'The cloud Executor could not discover an authorized project'
        )
        const model = catalog.models.find(row => row.runtime === 'codex' && row.is_default)
        assert.ok(model, 'Remote Executor has no native default Codex model')
        const localProject = await requestExecutor(
          control,
          'projects.create',
          { name: `${MARKER}-当前电脑项目` },
          uiTimeoutMs
        )
        await ensureExperimentalFeaturesEnabled(control)
        await openCloudProject()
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
        const { cursor } = await request('/v1/stand-in-issue-events', undefined, deviceKey)
        const issue = await createIssue('云端设备自动接手')
        const feed = await request(
          `/v1/stand-in-issue-events?after=${cursor}`,
          undefined,
          deviceKey
        )
        assert.ok(
          feed.events.some(event => event.payload.itemId === issue.id),
          'The cloud Executor credential could not read its new Issue assignment'
        )
        const bound = await until(
          () => bindings(issue),
          rows => rows[0],
          modelResponseTimeoutMs,
          'Remote task was not bound'
        )
        assert.equal(bound.device_id, REMOTE_DOCKER_DEVICE_ID)
        const collaborators = await request(
          `/v1/loop-items/${issue.id}/collaborators`,
          undefined,
          deviceKey
        )
        assert.ok(
          collaborators.some(row => row.user_id === user.id),
          'The cloud Executor could not read Issue participation'
        )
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

        const { notice: assignmentNotification, processing } =
          await openCompletedAssignmentNotification(control, issue)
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
          control,
          request,
          params: settingsParams(),
          marker: MARKER,
          uiTimeoutMs,
          modelResponseTimeoutMs,
          until,
        }
        const localExecutor = {
          label: 'local',
          rpc: localRpc,
          deviceId: localIdentity.backendDeviceId,
          workspace: { projectKey, workspacePath, executionMode: 'current_workspace' },
        }
        const cloudExecutor = { label: 'cloud', rpc: cloudRpc, deviceId: CLOUD_DEVICE_ID }
        reverseWorkerDeviceId = localIdentity.backendDeviceId
        const reverseRole = `${CONTENT} [data-testid="stand-in-overview-role-${REVERSE_OWNER_ROLE}"]`
        const reverseConversation = `${CONTENT} [data-testid="stand-in-conversation"]`
        const openReverseConversation = async () => {
          await control.command(
            'clickWhenEnabled',
            '[data-testid="workspace-tab-select-fixed-task"]',
            { timeoutMs: uiTimeoutMs }
          )
          await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]', {
            timeoutMs: uiTimeoutMs,
          })
          await control.command('clickWhenEnabled', reverseRole, { timeoutMs: uiTimeoutMs })
          const selectedRole = `${reverseRole}[aria-current="page"]`
          await control.command('scrollIntoView', selectedRole, {
            visible: true,
            timeoutMs: uiTimeoutMs,
          })
          await control.command('waitFor', selectedRole, {
            visible: true,
            timeoutMs: uiTimeoutMs,
          })
        }
        const executorLogPath = join(resultDir, 'executor.log')
        await runReciprocalDelegation({
          delegation: reverseReciprocal,
          fixture: {
            local: localRpc,
            cloud: cloudRpc,
            account: body =>
              body ? patchPersonalAssistant(body) : request('/v1/personal-assistant'),
            userId: user.id,
          },
          verification: {
            accountGrant: roleId =>
              request(`/v1/personal-assistant?roleId=${encodeURIComponent(roleId)}`),
            userId: user.id,
            localLogPath: join(resultDir, 'executor.log'),
            remoteLogPath: remoteExecutorRuntimeLogPath,
            timeoutMs: modelResponseTimeoutMs,
          },
          evidencePath: join(resultDir, 'stand-in-reverse-reciprocal-delegation-evidence.json'),
          async start() {
            try {
              await openReverseConversation()
              const input = `${reverseConversation} [data-testid="chat-message-input"]`
              await control.command('waitFor', input, { timeoutMs: uiTimeoutMs })
              await control.command('fill', input, { value: REVERSE_REQUEST })
              await control.command(
                'clickWhenEnabled',
                `${reverseConversation} [data-testid="send-message-button"]`,
                { timeoutMs: uiTimeoutMs }
              )
              const parent = `stand-in-chat-${user.id}-role-${REVERSE_OWNER_ROLE}`
              await withTimeout(
                reverseDispatchReady.promise,
                modelResponseTimeoutMs,
                'The Cloud owner did not prepare its first worker dispatch'
              )
              const sourcePid = runtimeCloud.remoteExecutor.pid
              const previousPid = (
                await waitForExecutorRuntimeEvidence(control, executorLogPath)
              ).processIds.at(-1)
              assert.ok(processIsAlive(previousPid))
              assert.ok(processIsAlive(sourcePid))
              const localApp = (await runtimeCloud.devices()).find(
                device =>
                  device.device_type === 'app' &&
                  device.execution_target_id === localIdentity.backendDeviceId
              )
              assert.ok(
                localApp?.device_id,
                'The reciprocal worker must have a registered App record'
              )
              assert.equal(localApp.status, 'online')
              const readCloudOwner = async () =>
                (await cloudRpc('runtime.tasks.get', { taskId: parent })).task
              const { threadId } = await readCloudOwner()
              assert.ok(threadId, 'The Cloud owner must have a native thread before delegating')
              let worker
              let modelRequestsWhileOffline
              const startedAt = performance.now()
              await restartDesktopApp({
                async afterStop() {
                  assert.equal(processIsAlive(previousPid), false)
                  const offline = await runtimeCloud.waitForDeviceStatus(
                    localApp.device_id,
                    'offline',
                    executorLogPath
                  )
                  assert.equal(offline.id, localApp.id)
                  assert.equal(offline.execution_target_id, localIdentity.backendDeviceId)
                  assert.equal(runtimeCloud.remoteExecutor.pid, sourcePid)
                  assert.ok(processIsAlive(sourcePid))
                  reverseDispatchDecision.resolve(true)
                  worker = await until(
                    () =>
                      cloudRpc('runtime.stand_in.role_task.branches', {
                        userId: user.id,
                        taskId: parent,
                      }),
                    ({ items }) =>
                      items.find(
                        branch =>
                          branch.title === REVERSE_WORKER_TITLE &&
                          branch.parentTaskId === parent &&
                          branch.deviceId === localIdentity.backendDeviceId &&
                          branch.status === 'waiting_for_device'
                      ),
                    uiTimeoutMs,
                    'The reciprocal worker did not wait for the offline local Executor'
                  )
                  assert.ok(worker.taskId, 'The queued worker must have a durable task ID')
                  assert.ok(worker.root, 'The queued worker must have a durable delegation root')
                  modelRequestsWhileOffline = reverseWorkerRequests
                  assert.equal(
                    modelRequestsWhileOffline,
                    0,
                    'The offline worker must not run the model'
                  )
                },
              })
              const currentPid = (
                await waitForExecutorRuntimeEvidence(control, executorLogPath)
              ).processIds.at(-1)
              assert.notEqual(currentPid, previousPid)
              assert.ok(processIsAlive(currentPid))
              const online = await runtimeCloud.waitForDeviceStatus(
                localApp.device_id,
                'online',
                executorLogPath
              )
              assert.equal(online.id, localApp.id)
              assert.equal(online.execution_target_id, localIdentity.backendDeviceId)
              assert.equal(runtimeCloud.remoteExecutor.pid, sourcePid)
              assert.ok(processIsAlive(sourcePid))
              assert.equal((await readCloudOwner()).threadId, threadId)
              const restartDurationMs = Math.round(performance.now() - startedAt)
              await openReverseConversation()
              await writeFile(
                join(resultDir, 'stand-in-reverse-reciprocal-offline-evidence.json'),
                JSON.stringify(
                  {
                    parent,
                    threadId,
                    worker,
                    previousPid,
                    currentPid,
                    sourcePid,
                    registeredAppId: localApp.device_id,
                    modelRequestsWhileOffline,
                    restartDurationMs,
                  },
                  null,
                  2
                )
              )
              return { parent, intermediate: worker.taskId, intermediateRoot: worker.root }
            } finally {
              reverseDispatchDecision.resolve(false)
            }
          },
          async waitForOwnerResult() {
            await reverseReciprocal.waitForOwnerResult(modelResponseTimeoutMs)
            await control.command('waitFor', reverseConversation, {
              text: REVERSE_FINAL,
              timeoutMs: modelResponseTimeoutMs,
            })
          },
          async afterVerify({ parent }) {
            const evidence = await reverseRecovery.verify({
              target: localRpc,
              targetLogPath: join(resultDir, 'executor.log'),
              userId: user.id,
              timeoutMs: modelResponseTimeoutMs,
              readBranches: () =>
                cloudRpc('runtime.stand_in.role_task.branches', {
                  userId: user.id,
                  taskId: parent,
                }),
              async start(message) {
                const address = await reverseReciprocal.startOwner(user.id, message)
                assert.equal(address.deviceId, CLOUD_DEVICE_ID)
                assert.equal(address.taskId, parent)
              },
              retry: branch =>
                cloudRpc('runtime.stand_in.role_task.retry', {
                  userId: user.id,
                  taskId: parent,
                  root: branch.root,
                  branchTaskId: branch.taskId,
                  attempt: branch.attempt,
                }),
              async waitForOwnerReplies(replies) {
                // Each result requires a separate remote turn. Read the Cloud transcript
                // only after the owner has received both results.
                await reverseRecovery.waitForOwnerResults(modelResponseTimeoutMs)
                const history = await until(
                  () => cloudRpc('runtime.tasks.transcript', { taskId: parent, limit: 30 }),
                  ({ messages }) =>
                    replies.every(text =>
                      messages.some(
                        entry =>
                          entry.role === 'assistant' &&
                          entry.status === 'done' &&
                          entry.content === text
                      )
                    ),
                  uiTimeoutMs,
                  'The original Cloud owner must persist the review and rework replies'
                )
                assert.equal(history.taskId, parent)
              },
            })
            await writeFile(
              join(resultDir, 'stand-in-reverse-delegation-recovery-evidence.json'),
              JSON.stringify({ parent, ...evidence }, null, 2)
            )
          },
        })
        await control.command(
          'clickWhenEnabled',
          '[data-testid="workspace-tab-select-fixed-board"]',
          { timeoutMs: uiTimeoutMs }
        )
        const beforeLocal = await captureAssignmentResources(snapshotResourceUsage)
        const local = await verifyStandInAssignmentDelivery(localExecutor, context)
        const between = await captureAssignmentResources(snapshotResourceUsage)
        const cloud = await verifyStandInAssignmentDelivery(cloudExecutor, context)
        const afterCloud = await captureAssignmentResources(snapshotResourceUsage)
        await writeFile(
          join(resultDir, 'stand-in-assignment-delivery-resource-usage.json'),
          `${JSON.stringify(
            {
              counterScope: 'Shared MySQL schema and Redis instance, including background work',
              workload: {
                projectStore: context.params.projectStore,
                projectId: context.params.projectId,
                userId: context.params.userId,
                steps: [
                  'Read the default Codex model and enable stand-in for one tag',
                  'Assign one Issue and verify the execution binding and receipt',
                  'Confirm the public result and finalize one Delivery',
                  'Refresh the completion receipt and disable stand-in',
                ],
              },
              samples: {
                beforeLocal: beforeLocal.timing,
                between: between.timing,
                afterCloud: afterCloud.timing,
              },
              local: {
                transport: 'desktop local Runtime HTTP',
                workspaceMode: localExecutor.workspace.executionMode,
                ...local,
                ...measureAssignmentResources(beforeLocal, between),
              },
              cloud: {
                transport: 'backend Socket.IO device RPC',
                workspaceMode: 'device default',
                ...cloud,
                ...measureAssignmentResources(between, afterCloud),
              },
            },
            null,
            2
          )}\n`,
          'utf8'
        )
        // Keep the follow-up and its settings changes outside the assignment measurements.
        const assignmentSettings = await localRpc('runtime.stand_in.get', context.params)
        await localRpc('runtime.stand_in.save', {
          ...context.params,
          settings: { ...assignmentSettings, enabled: true },
        })
        try {
          await issueCloudFollowup.verify(local, {
            userId: user.id,
            projectId: project.id,
            bindings,
            control,
            cloudRpc,
            localRpc,
            uiTimeoutMs,
            modelResponseTimeoutMs,
            request,
            resultDir,
            until,
          })
        } finally {
          const current = await localRpc('runtime.stand_in.get', context.params)
          await localRpc('runtime.stand_in.save', {
            ...context.params,
            settings: { ...current, enabled: assignmentSettings.enabled },
          })
        }
        await openCloudProject()
        const cloudIssue = await request(`/v1/loop-items/${cloud.issueId}`)
        const detailTitle = `${CONTENT} [data-testid="cloud-todo-detail-title"]`
        await selectCollaborationProjectView(control, CONTENT, 'board')
        await control.command(
          'clickWhenEnabled',
          `${CONTENT} [data-testid="cloud-todo-card-${cloud.issueId}"]`,
          {
            timeoutMs: uiTimeoutMs,
          }
        )
        await control.command('waitFor', detailTitle, { visible: true, timeoutMs: uiTimeoutMs })
        assert.equal(await control.command('getValue', detailTitle), cloudIssue.title)
        await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-task"]')
        await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
        await chooseStandInExecutionDevice(control, CLOUD_DEVICE_ID, uiTimeoutMs, () =>
          assertStandInAccountDevice(user.id, CLOUD_DEVICE_ID, uiTimeoutMs, cloudEnvironment)
        )
        await control.command(
          'clickWhenEnabled',
          '[data-testid="workspace-tab-select-fixed-board"]'
        )
        await control.command('waitFor', detailTitle, { visible: true, timeoutMs: uiTimeoutMs })
        assert.equal(await control.command('getValue', detailTitle), cloudIssue.title)
        assert.deepEqual(
          (await bindings(cloudIssue)).map(row => [row.device_id, row.task_id]),
          [[CLOUD_DEVICE_ID, cloud.taskId]],
          'Returning from the assistant must preserve the original cloud Issue execution'
        )
        const { notice } = await openCompletedAssignmentNotification(control, cloudIssue)
        assert.ok(notice.payload.humanAssignmentId, 'The notification must identify its assignment')
        const { items } = await cloudRpc('runtime.stand_in.assignment_tasks', {
          userId: user.id,
          assignments: [
            {
              projectId: String(project.id),
              itemId: String(cloudIssue.id),
              humanAssignmentId: String(notice.payload.humanAssignmentId),
            },
          ],
        })
        assert.deepEqual(
          items.map(item => [item.taskId, item.status]),
          [[cloud.taskId, 'done']]
        )
        assert.equal(
          await control.command(
            'getElementCount',
            `[data-testid="notification-stand-in-start-${notice.id}"]`
          ),
          '0',
          'The completed cloud execution must not offer to start a duplicate personal task'
        )
        await control.command('click', '[data-testid="wework-notifications-button"]')
        const before = (await cloudRpc('runtime.tasks.get', { taskId: cloud.taskId })).task
        assert.ok(before.threadId, 'The assigned cloud task must already have a native thread')
        // Dispatch native notification activation with the same task deep link used by the host.
        const taskLink = [cloud.deviceId, cloud.taskId].map(encodeURIComponent).join('/')
        await control.command('activateSystemNotification', 'body', {
          value: 'wework://tasks/' + taskLink,
        })
        await waitForWorkbenchDebugState(
          control,
          snapshot => {
            const current = currentRuntimeTaskFromDebugSnapshot(snapshot)
            return current?.taskId === cloud.taskId && current.deviceId === cloud.deviceId
          },
          'The notification did not open the original task on its cloud executor',
          uiTimeoutMs
        )
        await sendStandInNotificationFollowUp(control, CONTENT, NOTIFICATION_FOLLOW_UP)
        await control.command('waitFor', CONTENT + ' [data-testid="message-assistant"]', {
          text: NOTIFICATION_REPLY,
          timeoutMs: modelResponseTimeoutMs,
        })
        const { threadId } = await verifyStandInDeviceTurn(
          cloudRpc,
          cloud.taskId,
          NOTIFICATION_FOLLOW_UP,
          NOTIFICATION_REPLY,
          CLOUD_DEVICE_ID,
          modelResponseTimeoutMs
        )
        assert.equal(
          threadId,
          before.threadId,
          'The follow-up must reuse the original cloud thread'
        )
        assert.deepEqual(
          (await bindings(cloudIssue)).map(row => [row.device_id, row.task_id]),
          [[cloud.deviceId, cloud.taskId]],
          'Following up after a notification must keep the original Issue binding'
        )
        await remoteControlAuth.verify({
          request,
          rpc,
          cloudRpc,
          until,
          timeoutMs: modelResponseTimeoutMs,
          userId: user.id,
          projectId: project.id,
          workspacePath,
          expectedRemoteModelId: model.model_id,
          transcriptTask: cloud,
          expectedReply: NOTIFICATION_REPLY,
        })
        const requestsBeforeArchive = agentRequests
        await verifyArchivedStandInNotification({
          control,
          request,
          projectId: String(project.id),
          issueId: cloudIssue.id,
          taskId: cloud.taskId,
          userId: user.id,
          uiTimeoutMs,
          assignmentNotice: notice,
          rpc: cloudRpc,
          async readArchiveCode(taskId) {
            const ack = await requestAck('runtime.tasks.get', { taskId }, cloud.deviceId)
            assert.equal(
              ack.ok,
              false,
              'The owning cloud executor must reject opening the archived task'
            )
            return ack.error?.code
          },
        })
        assert.deepEqual(
          (await bindings(cloudIssue)).map(row => [row.device_id, row.task_id]),
          [[cloud.deviceId, cloud.taskId]],
          'The archived notification must retain the original cloud Issue binding'
        )
        assert.equal(agentRequests, requestsBeforeArchive, 'The archived assignment ran again')
        assignmentDelivery = { local, cloud }
        assignmentFirstReviews = {
          cloud: await assignmentFirstReview.verify(
            {
              ...cloudExecutor,
              peer: localExecutor,
              async readMissingTaskCode(taskId) {
                const ack = await requestAck('runtime.tasks.get', { taskId }, CLOUD_DEVICE_ID)
                assert.equal(ack.ok, false, 'The owning cloud executor must reject a missing task')
                return ack.error?.code
              },
            },
            context
          ),
        }
        await writeFile(
          join(resultDir, 'stand-in-assignment-first-review-evidence.json'),
          JSON.stringify(assignmentFirstReviews, null, 2)
        )
        const commandModes = {
          cloud: await assignmentFirstReview.verifyCommandModes(cloudExecutor, context),
        }
        await writeFile(
          join(resultDir, 'stand-in-assignment-command-modes-evidence.json'),
          JSON.stringify(commandModes, null, 2)
        )
        await actionConfirmation.verify({
          control,
          rpc: cloudRpc,
          userId: user.id,
          deviceId: cloud.deviceId,
          projectId: String(project.id),
          uiTimeoutMs,
          modelResponseTimeoutMs,
        })

        // Verify stop intent and role retirement clear the sidebar badge and block new intake.
        await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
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

        // Verify project assistant modal surfaces partial read failure with retry and writes cross-device.
        await control.command('click', projectRowSelector)
        await control.command('waitFor', `${CONTENT} [data-testid="stand-in-open"]`, {
          timeoutMs: uiTimeoutMs,
        })
        const accountForPopover = (await request('/v1/personal-assistant')).assistant
        assert.ok(accountForPopover, 'Cloud personal assistant account must exist')
        const popoverBaseDefinitions = assistantDefinitionInputs(accountForPopover)
        const probeRoleId = 'cross-device-probe'
        const withUnreachableProbe = await patchPersonalAssistant({
          revision: accountForPopover.revision,
          desired: {
            definitions: [
              ...popoverBaseDefinitions.filter(entry => entry.roleId !== probeRoleId),
              {
                roleId: probeRoleId,
                name: 'Cross Device Probe',
                prompt: MARKER,
                executionDeviceId: `unreachable-probe-${process.pid}`,
              },
            ],
          },
        })
        await control.command('clickWhenEnabled', `${CONTENT} [data-testid="stand-in-open"]`)
        await control.command('waitFor', '[data-testid="stand-in-project-setup"]', {
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', '[data-testid="stand-in-project-assistant-@primary"]', {
          timeoutMs: uiTimeoutMs,
        })
        await control.command(
          'waitFor',
          `[data-testid="stand-in-project-assistant-${probeRoleId}"]`,
          { timeoutMs: uiTimeoutMs }
        )
        await control.command('waitFor', '[data-testid="stand-in-dialog"] [role="alert"]', {
          timeoutMs: uiTimeoutMs,
        })
        try {
          await control.command('waitFor', '[data-testid="stand-in-reload"]', {
            timeoutMs: uiTimeoutMs,
          })
        } catch (error) {
          const alert = await control
            .command('getText', '[data-testid="stand-in-dialog"] [role="alert"]')
            .catch(() => 'no alert present')
          throw new Error(`Project assistant retry control missing; alert: ${alert}`, {
            cause: error,
          })
        }
        const unreachableToggle = `[data-testid="stand-in-project-toggle-${probeRoleId}"][disabled]`
        // Read the disabled toggle in the same DOM observation that finds it.
        const unreachableToggles = JSON.parse(
          await control.command('getElementMetrics', unreachableToggle, {
            value: JSON.stringify({ waitForMatch: true }),
            visible: true,
            timeoutMs: uiTimeoutMs,
          })
        )
        assert.equal(
          unreachableToggles.length,
          1,
          'Assistant on an unreachable device must have its project toggle disabled'
        )
        await control.command('clickWhenEnabled', '[data-testid="stand-in-reload"]')
        await patchPersonalAssistant({
          revision: withUnreachableProbe.assistant.revision,
          desired: {
            definitions: [
              ...popoverBaseDefinitions.filter(entry => entry.roleId !== probeRoleId),
              {
                roleId: probeRoleId,
                name: 'Cross Device Probe',
                prompt: MARKER,
                executionDeviceId: REMOTE_DOCKER_DEVICE_ID,
              },
            ],
          },
        })
        // Live account updates may resolve the error before the retry button can be clicked.
        await control.command('clickIfPresent', '[data-testid="stand-in-reload"]')
        await control.command('waitFor', '[data-testid="stand-in-dialog"] [role="alert"]', {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
        await control.command(
          'clickWhenEnabled',
          `[data-testid="stand-in-project-toggle-${probeRoleId}"]`
        )
        await control.command(
          'waitFor',
          `[data-testid="stand-in-project-toggle-${probeRoleId}"][data-checked]:not([disabled])`,
          { timeoutMs: uiTimeoutMs }
        )
        await control.command('waitFor', `${CONTENT} [data-testid="stand-in-enabled"]`, {
          timeoutMs: uiTimeoutMs,
        })
        const remoteAfterToggleOn = await rpc(
          'runtime.stand_in.personal.get',
          { userId: user.id },
          REMOTE_DOCKER_DEVICE_ID
        )
        const remoteProbeOn = remoteAfterToggleOn.roles.find(row => row.id === probeRoleId)
        assert.ok(
          remoteProbeOn,
          'Cross-device toggle must materialize the role on its remote device'
        )
        assert.equal(remoteProbeOn.enabled, true)
        assert.ok(
          remoteProbeOn.collaboration.projects.some(
            item => item.id === String(project.id) && item.store === 'cloud'
          ),
          'Cross-device toggle must connect the cloud project on the remote device'
        )
        const localAfterRemoteToggle = await requestExecutor(
          control,
          'runtime.stand_in.personal.get',
          { userId: user.id },
          uiTimeoutMs
        )
        assert.equal(
          localAfterRemoteToggle.roles.some(row => row.id === probeRoleId && row.enabled),
          false,
          'Cross-device toggle must not leak onto the local desktop Executor'
        )
        await control.command(
          'clickWhenEnabled',
          `[data-testid="stand-in-project-toggle-${probeRoleId}"]`
        )
        await control.command(
          'waitFor',
          `[data-testid="stand-in-project-toggle-${probeRoleId}"][aria-checked="false"]:not([disabled])`,
          { timeoutMs: uiTimeoutMs }
        )
        const remoteAfterToggleOff = await rpc(
          'runtime.stand_in.personal.get',
          { userId: user.id },
          REMOTE_DOCKER_DEVICE_ID
        )
        const remoteProbeOff = remoteAfterToggleOff.roles.find(row => row.id === probeRoleId)
        assert.equal(
          remoteProbeOff?.collaboration?.projects?.some(
            item => item.id === String(project.id) && item.store === 'cloud'
          ) ?? false,
          false,
          'Cross-device toggle off must disconnect the cloud project on the remote device'
        )
        await control.command('clickWhenEnabled', '[data-testid="stand-in-close"]')
        await control.command('waitFor', '[data-testid="stand-in-dialog"]', {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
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
        assignmentFirstReviews,
      }
    },
  }
}
