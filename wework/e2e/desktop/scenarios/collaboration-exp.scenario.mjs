import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createCloudProjectFixture } from '../modules/cloud-checkpoint-flows.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  CLOUD_DEVICE_ID,
  CLOUD_MULTIMODAL_VISION_CASE,
  DEFAULT_STEP_TIMEOUT_MS,
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import { initializeFixtureAssistant } from '../modules/stand-in-onboarding-fixture.mjs'
import { waitForClosedStartupSplash } from '../modules/native-window-state.mjs'
import { runtimeTransportGates } from '../modules/runtime-transport-gates.mjs'
import { waitForCompletedRuntimeTaskThread } from '../modules/runtime-task-evidence.mjs'
import {
  verifyCollaborationExpIssueCreateAndEdit,
  verifyCollaborationExpNotificationTab,
  verifyCollaborationExpPrivateMessage,
} from '../modules/collaboration-exp-issue-flows.mjs'
import { verifyCollaborationExpViewports } from '../modules/collaboration-exp-viewport-flows.mjs'
import {
  openAssistantDashboard,
  verifyAssistantEntrySingleton,
  verifyAssistantPreferenceGate,
} from '../modules/collaboration-exp-assistant-entry.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'
import { finishStandInOnboarding } from '../modules/stand-in-instance-flows.mjs'
import {
  createSse,
  delegatedTaskResultEvents,
  readRequestBody,
  responseCompleted,
  responseCreated,
  streamingTextEvents,
} from '../modules/response-protocol.mjs'
import {
  COLLABORATION_EXP_RHYTHM_MARKER,
  COLLABORATION_EXP_RHYTHM_ROLE,
  createCollaborationExpRhythmFixture,
} from '../modules/collaboration-exp-rhythm.mjs'

const ACTIVE = '[data-workspace-tab-content][aria-hidden="false"]'
const APP = `${ACTIVE} [data-testid="collaboration-exp-app"]`
const ASSISTANT = `${ACTIVE} [data-testid="stand-in-experience"]`
const TAB = '[data-testid="workspace-tab-select-fixed-collaboration-exp"]'
const PROMPT = 'COLLABORATION_EXP_NATIVE_PRIVATE_CONVERSATION'
const DRAFT = 'COLLABORATION_EXP_UNSENT_PRIVATE_DRAFT'
const UNRELATED = 'COLLABORATION_EXP_OTHER_NATIVE_TURN_MUST_STAY_PRIVATE'
const ORDINARY = 'COLLABORATION_EXP_ORDINARY_ASSISTANT_QUESTION'
const PRIVATE_MESSAGE = 'COLLABORATION_EXP_PRIVATE_ORDINARY_NO_SHARED_WRITE'
const PUBLIC = 'COLLABORATION_EXP_EXPLICIT_EDITED_SHARED_CONCLUSION'
const PRIVATE_INPUT = `${APP} [data-testid="collaboration-exp-private-conversation"] [data-testid="chat-message-input"]`
const testId = id => `${APP} [data-testid=${JSON.stringify(id)}]`

export const COLLABORATION_EXP_USER_STORIES = [
  'default-off-preserves-baseline-and-makes-no-targeted-business-requests',
  'deliberate-beta-toggle-and-fixed-tab-survive-reload',
  'assistant-waits-for-preferences-and-keeps-one-instance-across-retry-reload-and-navigation',
  'local-and-cloud-issues-keep-their-canonical-source',
  'project-notifications-and-deep-links-reuse-one-experiment-tab',
  'assistant-tasks-project-timeline-private-discussion-work-in-three-viewports',
  'reduced-motion-keeps-real-team-and-task-rhythm-states-readable-without-layout-shifts',
  'ordinary-assistant-question-creates-no-project-issue',
  'demo-create-cancels-without-writes-and-persists-native-standalone-and-cloud-project-issues',
  'native-issue-details-edit-the-same-canonical-issue-and-refresh-the-timeline',
  'source-discussion-shows-only-the-proven-owned-native-turn',
  'ordinary-private-message-preserves-canonical-issue-status-and-shared-comments',
  'edited-conclusion-publishes-exactly-once-and-rechecks-current-permission',
  'remote-task-conclusion-publishes-once-and-preserves-private-draft',
  'private-unsent-draft-and-query-survive-reload-and-native-restart',
  'disable-and-reenable-retain-experiment-data-and-old-collaboration',
]

/** Real executor, native conversation, local storage and cloud APIs; only model HTTP is synthetic. */
export function createDesktopScenario({
  workspacePath,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
  modelResponseTimeoutMs,
  captureScreenshot: captureSurface,
  restartDesktopApp,
  resultDir,
  electronUserDataDirectory,
}) {
  // Full viewport evidence includes portalled dialogs as well as the native conversation composer.
  const captureScreenshot = (control, name) =>
    captureSurface(control, name, 'body', { surface: 'primary-view' })
  let cloud
  let cloudRuntime
  let cloudProject
  let cloudIssue
  let localProject
  let localIssue
  let secondIssue
  let conversation
  let cloudUser
  let workspace
  let ownerToken
  let sourceMessage
  let heldPrivateResponse
  let heldRhythmResponse
  let rhythmModelCalls = 0
  function finishRhythmResponse() {
    if (!heldRhythmResponse) return
    const { response, finish } = heldRhythmResponse
    if (!response.writableEnded) response.end(createSse(finish))
    heldRhythmResponse = undefined
  }
  function finishPrivateResponse() {
    if (!heldPrivateResponse) return
    const { response, finish } = heldPrivateResponse
    if (!response.writableEnded) response.end(createSse(finish))
    heldPrivateResponse = undefined
  }
  async function request(path, body, options = {}) {
    const response = await fetch(`${cloud.backendUrl}${path}`, {
      method: options.method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        Authorization: `Bearer ${options.token ?? cloud.authToken}`,
        'Content-Type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
    const text = await response.text()
    assert.ok(response.ok, `${path}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : null
  }
  const route = issue =>
    `/collaboration-exp?${new URLSearchParams({
      view: 'tasks',
      relevance: 'all',
      projectStore: 'local',
      projectId: localProject.id,
      projectScope: JSON.stringify(['local', localProject.id]),
      ...(issue ? { issueId: issue.id } : {}),
      future: 'keep',
    })}`
  const click = (control, selector) =>
    control.command('clickWhenEnabled', selector, { visible: true })
  async function assertSingleton(control, project, issue, store, expectedScope) {
    await control.command('waitFor', APP, { timeoutMs: workbenchReadyTimeoutMs })
    await control.command('waitFor', testId('collaboration-exp-pane-header-timeline'), {
      text: issue.title,
    })
    await control.command('waitFor', testId('collaboration-exp-timeline'))
    const snapshot = JSON.parse(await control.command('snapshot', APP))
    const params = new URL(snapshot.location).searchParams
    assert.equal(params.get('projectStore'), store)
    assert.equal(params.get('projectId'), String(project.id))
    assert.equal(params.get('issueId'), String(issue.id))
    assert.equal(params.get('future'), 'keep')
    if (expectedScope !== undefined) assert.equal(params.get('projectScope'), expectedScope)
    assert.equal(Number(await control.command('getElementCount', TAB)), 1)
  }
  async function assertNoOverflow(control, selector, width) {
    const [metrics] = JSON.parse(await control.command('getElementMetrics', selector))
    assert.ok(metrics?.width > 0, `${selector} must be visible`)
    assert.ok(metrics.viewportWidth <= width + 1)
    assert.ok(metrics.scrollWidth <= metrics.clientWidth + 1, `${selector} overflowed horizontally`)
  }
  async function openPrivate(control, taskId = conversation.taskId) {
    const discussion = testId(`collaboration-exp-task-discussion-${taskId}`)
    await control.command(
      'waitFor',
      `${testId('collaboration-exp-timeline')}[data-read-state="ready"][aria-busy="false"]`,
      { visible: true }
    )
    await control.command('scrollIntoView', discussion)
    await click(control, discussion)
    await control.command('waitFor', PRIVATE_INPUT, { visible: true })
  }
  return {
    requiresCloudEnvironment: true,
    requiresRemoteExecutor: true,
    async prepareCloud(environment) {
      cloud = environment
      await request('/api/admin/setup-complete', {})
      cloudUser = await request('/api/users/me')
      const ownerName = `collaboration-exp-owner-${process.pid}`
      const password = 'collaboration-exp-permission-fixture'
      await request('/api/admin/users', {
        user_name: ownerName,
        password,
        role: 'user',
        auth_source: 'password',
      })
      ownerToken = (await request('/api/auth/login', { user_name: ownerName, password }))
        .access_token
      workspace = await request(
        '/api/v1/workspaces',
        { name: `Collaboration exp ${process.pid}` },
        { token: ownerToken }
      )
      await request(
        `/api/v1/workspaces/${workspace.id}/members`,
        { user_id: cloudUser.id, role: 'Developer' },
        { token: ownerToken }
      )
      cloudProject = await request(
        `/api/v1/workspaces/${workspace.id}/projects`,
        {
          name: `Collaboration exp cloud ${process.pid}`,
          task_provider: 'local',
          visibility: 'private',
        },
        { token: ownerToken }
      )
      cloudIssue = await request(`/api/v1/cloud-projects/${cloudProject.id}/loop-items`, {
        title: `Collaboration exp cloud Issue ${process.pid}`,
        assignee_user_id: cloudUser.id,
      })
    },
    setCloudEnvironment(environment) {
      cloudRuntime = environment
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      const resultEvents = delegatedTaskResultEvents(body)
      if (resultEvents) {
        const resultId = `collaboration-exp-result-${Date.now()}`
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.end(
          createSse([responseCreated(resultId), ...resultEvents, responseCompleted(resultId)])
        )
        return true
      }
      const marker = [
        COLLABORATION_EXP_RHYTHM_MARKER,
        PRIVATE_MESSAGE,
        ORDINARY,
        UNRELATED,
        PROMPT,
      ].find(value => JSON.stringify(body).includes(value))
      if (!marker) return false
      const events = streamingTextEvents(
        `collaboration-exp-${Date.now()}`,
        `${marker}_COMPLETE`,
        'final_answer'
      )
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (marker === PRIVATE_MESSAGE) {
        assert.equal(heldPrivateResponse, undefined)
        response.write(createSse(events.start))
        heldPrivateResponse = { response, finish: events.finish }
        return true
      }
      if (marker === COLLABORATION_EXP_RHYTHM_MARKER) {
        assert.equal(
          ++rhythmModelCalls,
          1,
          'The rhythm extension must use only one native model turn'
        )
        assert.equal(heldRhythmResponse, undefined, 'One controlled native turn is sufficient')
        response.write(createSse(events.start))
        heldRhythmResponse = { response, finish: events.finish }
        return true
      }
      response.end(createSse(events.start) + createSse(events.finish))
      return true
    },
    async verify(control) {
      const { deviceId: localDeviceId } = JSON.parse(
        await control.command('getLocalExecutorStatus', 'body')
      )
      await initializeFixtureAssistant(cloud.backendUrl, cloud.authToken, localDeviceId)
      const initialPreferences = JSON.parse(await control.command('getAppPreferences', 'body'))
      let previousSize
      const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
      const gates = runtimeTransportGates(control)
      const rhythm = createCollaborationExpRhythmFixture(rpc, modelResponseTimeoutMs)
      const comments = () =>
        rpc('todos.comment.list', { project_id: localProject.id, task_id: localIssue.id })
      const localIssueIdentities = async () => {
        const projects = await rpc('projects.list', {})
        const issues = await Promise.all(
          projects.map(async project =>
            (await rpc('todos.list', { project_id: project.id })).map(
              issue => `${project.id}:${issue.id}`
            )
          )
        )
        return issues.flat().sort()
      }
      const nativeTaskIdentities = async () => {
        const work = JSON.parse(await control.command('getLocalRuntimeWork', 'body'))
        return Object.values(work.workspaces ?? {})
          .flatMap(workspace => workspace.tasks ?? [])
          .map(task => task.taskId ?? task.task_id)
          .sort()
      }
      try {
        await control.command('setAppPreferences', 'body', {
          value: JSON.stringify({
            collaborationExperienceEnabled: false,
            fixedWorkspaceTabs: [
              { id: 'fixed-task', kind: 'task' },
              { id: 'fixed-board', kind: 'board' },
              { id: 'fixed-agent', kind: 'agent' },
            ],
            startupWorkspaceTabId: 'fixed-task',
          }),
        })
        localProject = await rpc('projects.create', {
          name: `Collaboration exp local ${process.pid}`,
        })
        localIssue = await rpc('todos.create', {
          project_id: localProject.id,
          todo: {
            title: `Collaboration exp local Issue ${process.pid}`,
            description: 'Canonical local task timeline',
          },
        })
        secondIssue = await rpc('todos.create', {
          project_id: localProject.id,
          todo: { title: `Collaboration exp notification Issue ${process.pid}` },
        })
        const baseline = await rpc('todos.get', {
          project_id: localProject.id,
          task_id: localIssue.id,
        })
        for (const method of [
          'todos.list',
          'todos.get',
          'todos.comment.list',
          'todos.comment.create',
        ]) {
          await gates.arm({
            id: `flag-off-${method}`,
            kind: 'request',
            name: method,
            where: [
              {
                path:
                  method === 'todos.comment.create'
                    ? 'params.comment.project_id'
                    : 'params.project_id',
                equals: localProject.id,
              },
            ],
            hold: false,
          })
        }
        await control.command('navigate', 'body', { value: '/settings' })
        await control.command('waitFor', '[data-testid="general-settings-page"]', {
          timeoutMs: workbenchReadyTimeoutMs,
        })
        assert.equal(
          Number(
            await control.command(
              'getElementCount',
              '[data-testid="general-fixed-tab-add"] option[value="fixed-collaboration-exp"]'
            )
          ),
          0
        )
        assert.equal(Number(await control.command('getElementCount', TAB)), 0)
        await control.command('openWeworkScheme', 'body', {
          value: `wework://collaboration-exp?projectStore=local&projectId=${localProject.id}&issueId=${localIssue.id}`,
        })
        const absent = JSON.parse(
          await control.command('sampleElementPresence', '[data-testid="collaboration-exp-app"]', {
            value: '500',
          })
        )
        assert.equal(absent.observed, false)
        assert.equal(await control.command('getRoute', 'body'), '/settings')
        for (const method of [
          'todos.list',
          'todos.get',
          'todos.comment.list',
          'todos.comment.create',
        ])
          assert.equal(
            await gates.read(`flag-off-${method}`),
            null,
            `Disabled experiment requested ${method}`
          )
        assert.deepEqual(
          await rpc('todos.get', { project_id: localProject.id, task_id: localIssue.id }),
          baseline
        )
        await gates.reset()
        await control.command('navigate', 'body', { value: '/todo' })
        assert.equal(await control.command('getRoute', 'body'), '/todo')
        await control.command('activateSystemNotification', 'body', {
          value: `wework://boards/local/${encodeURIComponent(localProject.id)}/issues/${encodeURIComponent(localIssue.id)}`,
        })
        await control.command('waitFor', `${ACTIVE} [data-testid="collaboration-issue-detail"]`, {
          text: localIssue.title,
        })
        assert.equal(Number(await control.command('getElementCount', TAB)), 0)

        await click(control, '[data-testid="workspace-tab-select-fixed-task"]')
        // Selecting a fixed tab restores its retained route, including the notification's board.
        await control.command('navigate', 'body', { value: '/' })
        await control.command('waitFor', `${ACTIVE} ${ACTIVE_WORKBENCH_SELECTOR}`, {
          visible: true,
        })
        assert.equal(await control.command('getRoute', 'body'), '/')
        await createSingleRootLocalProject(
          control,
          workspacePath,
          'Collaboration exp native conversation'
        )
        await selectE2EModel(control)
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: PROMPT })
        await click(control, `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`)
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
          { text: `${PROMPT}_COMPLETE`, timeoutMs: modelResponseTimeoutMs }
        )
        const debug = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
        conversation = debug.workbench.currentRuntimeTask
        assert.ok(conversation?.deviceId && conversation.taskId)
        await waitForCompletedRuntimeTaskThread(control, conversation.taskId, uiTimeoutMs)
        const transcript = await rpc('runtime.tasks.transcript', { taskId: conversation.taskId })
        assert.equal(transcript.success, true)
        const sourceTurn = transcript.turns.at(-1)
        assert.ok(sourceTurn?.id, 'The source must use an actual persisted native turn')
        sourceMessage = await rpc('todos.comment.create', {
          comment: {
            project_id: localProject.id,
            task_id: localIssue.id,
            sender_type: 'user',
            sender_id: '0',
            sender_name: 'local',
            content: 'Discuss the first native result',
            metadata: {
              runtime_address: { deviceId: conversation.deviceId, taskId: conversation.taskId },
              runtime_turn_id: sourceTurn.id,
            },
          },
        })
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: UNRELATED })
        await click(control, `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`)
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
          {
            text: `${UNRELATED}_COMPLETE`,
            timeoutMs: modelResponseTimeoutMs,
          }
        )
        await waitForCompletedRuntimeTaskThread(control, conversation.taskId, uiTimeoutMs)
        const continued = await rpc('runtime.tasks.transcript', { taskId: conversation.taskId })
        assert.ok(
          continued.turns.length >= 2,
          'Privacy needs a real unrelated turn in the same conversation'
        )
        const foreignMessage = await rpc('todos.comment.create', {
          comment: {
            project_id: localProject.id,
            task_id: localIssue.id,
            sender_type: 'user',
            sender_id: '42',
            sender_name: 'Another participant',
            content: 'Other participant source',
            metadata: {
              runtime_address: { deviceId: conversation.deviceId, taskId: conversation.taskId },
              runtime_turn_id: sourceTurn.id,
            },
          },
        })
        await rpc('todos.bind', {
          project_id: localProject.id,
          item_id: localIssue.id,
          task: {
            deviceId: conversation.deviceId,
            taskId: conversation.taskId,
            taskTitle: 'Existing private task',
          },
        })

        await ensureExperimentalFeaturesEnabled(control)
        await control.command('navigate', 'body', { value: '/settings' })
        const toggle = '[data-testid="general-collaboration-experience-toggle"]'
        await control.command('waitFor', toggle)
        await control.command('scrollIntoView', toggle)
        await control.command('waitFor', toggle, { visible: true })
        await click(control, toggle)
        await control.command('waitFor', `${toggle}[aria-checked="true"]`)
        const addFixedTab = '[data-testid="general-fixed-tab-add"]'
        await control.command('scrollIntoView', addFixedTab)
        await control.command('setExpanded', addFixedTab, { value: 'true' })
        const listboxId = await control.command('getAttribute', addFixedTab, {
          value: 'aria-controls',
        })
        assert.ok(listboxId, 'The add-tab control must own its option list')
        await control.command(
          'clickWhenEnabled',
          `[id="${listboxId}"] [role="option"][data-value="fixed-collaboration-exp"]`
        )
        await control.command('waitFor', TAB)
        await control.command('navigate', 'body', { value: route(localIssue) })
        await assertSingleton(control, localProject, localIssue, 'local')
        assert.equal(
          Number(
            await control.command(
              'getElementCount',
              testId(
                `collaboration-exp-node-discussion-${foreignMessage.message_id}-${conversation.taskId}`
              )
            )
          ),
          0
        )
        await click(
          control,
          testId(
            `collaboration-exp-node-discussion-${sourceMessage.message_id}-${conversation.taskId}`
          )
        )
        await control.command('waitFor', testId('collaboration-exp-private-conversation'), {
          text: `${PROMPT}_COMPLETE`,
          timeoutMs: workbenchReadyTimeoutMs,
        })
        const sourceHistory = await control.command(
          'getText',
          testId('collaboration-exp-private-conversation')
        )
        assert.ok(
          !sourceHistory.includes(UNRELATED),
          'A source discussion must hide all unrelated native turns'
        )
        const [historyViewport] = JSON.parse(
          await control.command(
            'getElementMetrics',
            `${testId('collaboration-exp-private-conversation')} [data-testid="right-workspace-chat-scroll-area"]`
          )
        )
        assert.ok(historyViewport?.height > 0, 'Historical messages need a real visible viewport')
        assert.equal(Number(await control.command('getElementCount', PRIVATE_INPUT)), 0)
        assert.equal(
          Number(
            await control.command('getElementCount', testId('collaboration-exp-conclusion-form'))
          ),
          0
        )
        const originalDiscussion = new URL(
          JSON.parse(await control.command('snapshot', APP)).location
        ).searchParams.get('discussion')
        const originalNativeTasks = await nativeTaskIdentities()
        await click(control, testId('collaboration-exp-private-continue'))
        await control.command('waitFor', PRIVATE_INPUT, { visible: true })
        const continuedRoute = new URL(JSON.parse(await control.command('snapshot', APP)).location)
          .searchParams
        assert.equal(continuedRoute.get('nodeId'), null)
        assert.equal(continuedRoute.get('discussion'), originalDiscussion)
        assert.deepEqual(await nativeTaskIdentities(), originalNativeTasks)
        await click(control, testId('collaboration-exp-pane-header-discussion-back'))

        await control.command('activateSystemNotification', 'body', {
          value: `wework://boards/local/${encodeURIComponent(localProject.id)}/issues/${encodeURIComponent(secondIssue.id)}`,
        })
        await assertSingleton(
          control,
          localProject,
          secondIssue,
          'local',
          JSON.stringify(['local', localProject.id])
        )
        await verifyCollaborationExpNotificationTab({
          control,
          conversation,
          appSelector: APP,
          tabSelector: TAB,
          click,
          uiTimeoutMs,
        })
        await control.command('openWeworkScheme', 'body', {
          value: `wework://boards/${cloudProject.id}/issues/${encodeURIComponent(cloudIssue.id)}`,
        })
        await assertSingleton(
          control,
          cloudProject,
          cloudIssue,
          'backend',
          JSON.stringify(['local', localProject.id])
        )
        await control.command('waitFor', APP, { text: cloudIssue.title })
        const contributions = JSON.parse(
          await control.command('getAttribute', '[data-testid="wework-dsh-root"]', {
            value: 'data-wework-dsh-slots',
          })
        )
        assert.ok(contributions['wework.route'].includes('collaboration-experience.root'))
        const actualCloudIssue = await request(`/api/v1/loop-items/${cloudIssue.id}`)
        assert.equal(actualCloudIssue.title, cloudIssue.title)
        const device = await cloudRuntime.waitForConnectedAppDevice()
        await request(`/api/v1/loop-items/${cloudIssue.id}/tasks`, {
          deviceId: device.execution_target_id,
          taskId: conversation.taskId,
          taskTitle: 'Canonical cloud private reference',
        })
        await control.command('navigate', 'body', { value: route(localIssue) })
        await control.command('navigate', 'body', {
          value: `/collaboration-exp?view=tasks&relevance=all&projectStore=backend&projectId=${cloudProject.id}&issueId=${cloudIssue.id}&future=keep`,
        })
        await control.command(
          'waitFor',
          `${testId(`collaboration-exp-task-group-${actualCloudIssue.status}`)} [data-testid=${JSON.stringify(`collaboration-exp-task-${cloudIssue.id}`)}]`
        )
        assert.equal(actualCloudIssue.assignee_user_id, cloudUser.id)
        await control.command('waitFor', testId(`collaboration-exp-task-${cloudIssue.id}`), {
          text: actualCloudIssue.assignee_name ?? String(cloudUser.id),
        })
        const cloudBindings = await request(`/api/v1/loop-items/${cloudIssue.id}/tasks`)
        assert.equal(cloudBindings.length, 1)
        assert.equal(cloudBindings[0].task_id, conversation.taskId)
        assert.equal(cloudBindings[0].task_user_id, cloudUser.id)
        await openPrivate(control)
        await request(
          `/api/v1/workspaces/${workspace.id}/members/${cloudUser.id}`,
          { role: 'Viewer' },
          { token: ownerToken, method: 'PATCH' }
        )
        assert.equal(
          (await request(`/api/v1/cloud-projects/${cloudProject.id}`)).access_role,
          'Viewer'
        )
        const cloudComments = await request(
          `/api/v1/cloud-projects/${cloudProject.id}/loop-items/${cloudIssue.id}/activity-comments`
        )
        await click(control, testId('collaboration-exp-conclusion-open'))
        await control.command('fill', testId('collaboration-exp-conclusion-text'), {
          value: PUBLIC,
        })
        await click(control, testId('collaboration-exp-conclusion-publish'))
        await control.command(
          'waitFor',
          `${testId('collaboration-exp-conclusion-form')} [role="alert"]`
        )
        assert.match(
          await control.command(
            'getText',
            `${testId('collaboration-exp-conclusion-form')} [role="alert"]`
          ),
          /permission|权限|无权发表评论/i
        )
        assert.equal(
          await control.command('getValue', testId('collaboration-exp-conclusion-text')),
          PUBLIC
        )
        assert.deepEqual(
          await request(
            `/api/v1/cloud-projects/${cloudProject.id}/loop-items/${cloudIssue.id}/activity-comments`
          ),
          cloudComments
        )
        await request(
          `/api/v1/workspaces/${workspace.id}/members/${cloudUser.id}`,
          { role: 'Developer' },
          { token: ownerToken, method: 'PATCH' }
        )
        assert.equal(
          (await rpc('todos.get', { project_id: localProject.id, task_id: localIssue.id })).title,
          localIssue.title
        )

        await click(control, '[data-testid="workspace-tab-select-fixed-task"]')
        await control.command('navigate', 'body', { value: '/' })
        await createCloudProjectFixture(control, workspacePath)
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: PROMPT })
        await click(control, `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`)
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
          {
            text: `${PROMPT}_COMPLETE`,
            timeoutMs: modelResponseTimeoutMs,
          }
        )
        const remote = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
          .workbench.currentRuntimeTask
        assert.equal(remote.deviceId, CLOUD_DEVICE_ID)
        await cloudRuntime.waitForRuntimeTask({ ...remote, workspacePath })
        await request(`/api/v1/loop-items/${cloudIssue.id}/tasks`, {
          deviceId: remote.deviceId,
          taskId: remote.taskId,
          taskTitle: 'Remote private discussion',
        })
        await click(control, TAB)
        await control.command('navigate', 'body', {
          value: `/collaboration-exp?view=tasks&relevance=all&projectStore=backend&projectId=${cloudProject.id}&issueId=${cloudIssue.id}&future=keep`,
        })
        await openPrivate(control, remote.taskId)
        await control.command('waitFor', testId('collaboration-exp-private-conversation'), {
          text: `${PROMPT}_COMPLETE`,
          timeoutMs: uiTimeoutMs,
        })
        // Verify PrivateDiscussionPane registers its remote conversation device for feedback export.
        await click(control, '[data-testid="topnav-feedback-button"]')
        await click(control, '[data-testid="task-feedback-manual-button"]')
        await control.command('waitFor', '[data-testid="task-feedback-remote-device-select"]', {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(
          await control.command(
            'getAttribute',
            '[data-testid="task-feedback-remote-device-select"]',
            { value: 'data-value' }
          ),
          CLOUD_DEVICE_ID,
          'Remote private discussion pane must auto-preselect its conversation cloud device'
        )
        await click(control, '[data-testid="task-feedback-close-button"]')
        await control.command('waitFor', '[data-testid="task-feedback-dialog-overlay"]', {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('fill', PRIVATE_INPUT, { value: DRAFT })
        await click(control, testId('collaboration-exp-conclusion-open'))
        await control.command('fill', testId('collaboration-exp-conclusion-text'), {
          value: PUBLIC,
        })
        await click(control, testId('collaboration-exp-conclusion-publish'))
        const publishedCloud = await waitForValue(
          () =>
            request(
              `/api/v1/cloud-projects/${cloudProject.id}/loop-items/${cloudIssue.id}/activity-comments`
            ),
          rows => rows.some(row => row.body === PUBLIC) && rows,
          'Explicit remote conclusion did not reach the shared Issue',
          uiTimeoutMs
        )
        assert.equal(publishedCloud.filter(row => row.body === PUBLIC).length, 1)
        for (const secret of [DRAFT, PROMPT])
          assert.ok(!JSON.stringify(publishedCloud.map(row => row.body)).includes(secret))
        assert.equal(
          await control.command('getValueWhenReady', PRIVATE_INPUT, { visible: true }),
          DRAFT
        )

        await verifyCollaborationExpIssueCreateAndEdit({
          control,
          localProject,
          cloudProject,
          cloudUser,
          rpc,
          request,
          captureScreenshot,
          resultDir,
          uiTimeoutMs,
          appSelector: APP,
          testId,
          click,
        })

        await verifyAssistantPreferenceGate(
          control,
          join(electronUserDataDirectory, 'app-preferences.json')
        )
        await control.command('navigate', 'body', { value: '/collaboration-exp?view=assistant' })
        await control.command(
          'clickWhenEnabled',
          '[data-testid="stand-in-welcome-advanced"][aria-label="设置我的助理"]'
        )
        const onboardingModel = '[data-testid="stand-in-onboarding-model"]'
        await control.command('waitFor', onboardingModel, { visible: true })
        const redirected = JSON.parse(await control.command('snapshot', 'body')).location
        assert.ok(new URL(redirected).pathname.endsWith('/stand-in'))
        await control.command(
          'waitFor',
          `${onboardingModel} [data-testid="model-selector-button"]`,
          {
            text: CLOUD_MULTIMODAL_VISION_CASE.mainLabel,
          }
        )
        await finishStandInOnboarding(control)
        await verifyAssistantEntrySingleton(control, () =>
          rpc('runtime.stand_in.binding', { operation: 'get' })
        )

        await control.command('navigate', 'body', { value: '/' })
        await click(control, `${ACTIVE} [data-testid="personal-stand-in-button"]`)
        const assistantInput = `${ASSISTANT} [data-testid="collaboration-exp-assistant-input"]`
        await openAssistantDashboard(control)
        const assistantLocation = JSON.parse(await control.command('snapshot', 'body')).location
        assert.ok(new URL(assistantLocation).pathname.endsWith('/stand-in'))
        await control.command('navigate', 'body', {
          value: '/collaboration-exp?view=assistant&profileId=missing-assistant',
        })
        await control.command('waitFor', `${ACTIVE} [data-testid="stand-in-route-error"]`)
        await click(control, `${ACTIVE} [data-testid="stand-in-route-return"]`)
        await openAssistantDashboard(control)
        const beforeLocal = await localIssueIdentities()
        const beforeCloud = await request(`/api/v1/cloud-projects/${cloudProject.id}/loop-items`)
        const beforeShared = await comments()
        await control.command('fill', assistantInput, { value: ORDINARY })
        await click(control, `${ASSISTANT} [data-testid="collaboration-exp-assistant-send"]`)
        await control.command(
          'waitFor',
          `${ASSISTANT} [data-testid="collaboration-exp-assistant-conversation"]`,
          {
            text: `${ORDINARY}_COMPLETE`,
            timeoutMs: modelResponseTimeoutMs,
          }
        )
        assert.deepEqual(
          await localIssueIdentities(),
          beforeLocal,
          'Ordinary assistant questions must not create project Issues'
        )
        assert.deepEqual(
          await request(`/api/v1/cloud-projects/${cloudProject.id}/loop-items`),
          beforeCloud
        )
        assert.deepEqual(
          await comments(),
          beforeShared,
          'Ordinary assistant conversation must remain private'
        )

        const { runningIssue, address: runningAddress } = await rhythm.prepare(
          localProject,
          secondIssue,
          cloudUser.id
        )
        assert.equal(
          runningAddress.deviceId,
          localDeviceId,
          'The local Issue must keep its owning desktop when a remote Executor is available'
        )
        const profile = await rpc('runtime.stand_in.personal.get', { userId: cloudUser.id })
        assert.equal(profile.userId, cloudUser.id, 'The rhythm role must keep its account owner')
        const role = profile.roles.find(role => role.id === COLLABORATION_EXP_RHYTHM_ROLE)
        assert.ok(role, 'The running role must persist in the owning desktop profile')
        assert.deepEqual(
          { name: role.name, prompt: role.prompt, deviceId: role.executionDeviceId },
          {
            name: 'Integration assistant',
            prompt: COLLABORATION_EXP_RHYTHM_MARKER,
            deviceId: runningAddress.deviceId,
          },
          'Dispatch must preserve the saved native role definition and execution device'
        )

        const logPath = join(resultDir, 'app.log')
        const logOffset = (await readFile(logPath, 'utf8')).length
        await verifyCollaborationExpViewports({
          control,
          localProject,
          localIssue,
          runningIssue,
          runningAddress,
          uiTimeoutMs,
          route,
          testId,
          click,
          assertSingleton,
          openPrivate,
          nativeTaskIdentities,
          localIssueIdentities,
          captureScreenshot,
          assertNoOverflow,
          appSelector: APP,
          activeSelector: ACTIVE,
          privateInput: PRIVATE_INPUT,
          draft: DRAFT,
          onWindowSizeCaptured: value => {
            previousSize ??= value
          },
        })
        finishRhythmResponse()
        await rhythm.assertCompleted(control)
        await verifyCollaborationExpPrivateMessage({
          control,
          conversation,
          localProject,
          localIssue,
          cloudIssue,
          cloudProject,
          rpc,
          request,
          comments,
          nativeTaskIdentities,
          uiTimeoutMs,
          modelResponseTimeoutMs,
          privateInput: PRIVATE_INPUT,
          privateMessage: PRIVATE_MESSAGE,
          testId,
          click,
          hasHeldPrivateResponse: () => Boolean(heldPrivateResponse),
          finishPrivateResponse,
        })
        await control.command('fill', PRIVATE_INPUT, { value: DRAFT })
        assert.doesNotMatch(
          (await readFile(logPath, 'utf8')).slice(logOffset),
          /\[renderer-(?:warning|error)\]/,
          'The three-viewport main path must emit no renderer warnings or errors'
        )
        const beforePublish = await comments()
        await click(control, testId('collaboration-exp-conclusion-open'))
        await control.command('fill', testId('collaboration-exp-conclusion-text'), {
          value: PUBLIC,
        })
        await gates.arm({
          id: 'publish-fresh-issue',
          kind: 'request',
          name: 'todos.get',
          where: [{ path: 'params.task_id', equals: localIssue.id }],
        })
        await click(control, testId('collaboration-exp-conclusion-publish'))
        await gates.wait('publish-fresh-issue')
        await control.command('submit', testId('collaboration-exp-conclusion-form'))
        assert.deepEqual(
          await comments(),
          beforePublish,
          'Publication must wait for its fresh permission check'
        )
        await gates.release('publish-fresh-issue')
        const published = await waitForValue(
          comments,
          rows => rows.filter(row => row.content === PUBLIC).length === 1 && rows,
          'One explicit conclusion must reach the original Issue',
          uiTimeoutMs
        )
        assert.equal(published.length, beforePublish.length + 1)
        const conclusion = published.find(row => row.content === PUBLIC)
        assert.equal(conclusion.generation_source, 'ai')
        assert.equal(conclusion.publication_source, 'human')
        assert.equal(conclusion.confirmation_state, 'authorized')
        const shared = JSON.stringify(published)
        for (const secret of [DRAFT, UNRELATED, `${PROMPT}_COMPLETE`, ORDINARY, PRIVATE_MESSAGE])
          assert.ok(!shared.includes(secret), 'Publication must contain only the edited conclusion')
        assert.equal(await control.command('getValue', PRIVATE_INPUT), DRAFT)
        await gates.reset()
        const selected = new URL(JSON.parse(await control.command('snapshot', APP)).location)
          .searchParams
        assert.ok(selected.get('discussion'))
        await reloadMainWindow(control, 'Restore experiment project, Issue and private draft')
        await control.command('waitFor', PRIVATE_INPUT, {
          visible: true,
          timeoutMs: workbenchReadyTimeoutMs,
        })
        assert.equal(await control.command('getValue', PRIVATE_INPUT), DRAFT)
        await assertSingleton(control, localProject, localIssue, 'local')
        assert.equal(
          new URL(JSON.parse(await control.command('snapshot', APP)).location).searchParams.get(
            'discussion'
          ),
          selected.get('discussion')
        )
        await control.command('setAppPreferences', 'body', {
          value: JSON.stringify({ startupWorkspaceTabId: 'fixed-collaboration-exp' }),
        })
        assert.ok(
          restartDesktopApp,
          'The collaboration experience checkpoint requires a real Electron restart'
        )
        await restartDesktopApp()
        await waitForClosedStartupSplash(control)
        await control.command('waitFor', PRIVATE_INPUT, {
          visible: true,
          timeoutMs: workbenchReadyTimeoutMs,
        })
        await assertSingleton(control, localProject, localIssue, 'local')
        assert.equal(await control.command('getValue', PRIVATE_INPUT), DRAFT)
        const restored = new URL(JSON.parse(await control.command('snapshot', APP)).location)
          .searchParams
        for (const key of [
          'view',
          'projectScope',
          'projectStore',
          'projectId',
          'issueId',
          'discussion',
          'future',
        ])
          assert.equal(restored.get(key), selected.get(key), `Restart lost ${key}`)

        await control.command('setAppPreferences', 'body', {
          value: JSON.stringify({ collaborationExperienceEnabled: false }),
        })
        await reloadMainWindow(control, 'Roll back collaboration experience preview')
        assert.equal(Number(await control.command('getElementCount', TAB)), 0)
        assert.equal(
          Number(await control.command('getElementCount', '[data-testid="collaboration-exp-app"]')),
          0
        )
        await click(control, '[data-testid="workspace-tab-select-fixed-board"]')
        assert.equal(await control.command('getRoute', 'body'), '/todo')
        await control.command('navigate', 'body', {
          value: `/todo?projectStore=local&projectId=${localProject.id}&itemId=${localIssue.id}`,
        })
        const legacyDetail = `${ACTIVE} [data-testid="collaboration-issue-detail"]`
        const legacyActivity = `${legacyDetail} [data-testid="cloud-task-activity-${localIssue.id}"]`
        const legacyConclusion = `${legacyActivity} [data-testid="task-activity-content-${conclusion.message_id}"]`
        const scroller = `${legacyDetail} [data-testid="cloud-todo-detail-scroll"]`
        const scrollMetrics = `${scroller}, ${legacyConclusion}`
        // The activity view can remount between commands. Measure and scroll on the same match.
        const beforeScroll = await control.command('scrollIntoViewAsUser', legacyConclusion, {
          visible: true,
          text: PUBLIC,
          value: JSON.stringify({ beforeScrollMetrics: scrollMetrics }),
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        try {
          await control.command('waitFor', legacyConclusion, {
            visible: true,
            text: PUBLIC,
            timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
          })
        } catch (error) {
          const afterScroll = await control
            .command('getElementMetrics', scrollMetrics)
            .catch(() => 'unavailable')
          throw new Error(
            `Published conclusion was not visible after scrolling. Before: ${beforeScroll}; after: ${afterScroll}`,
            { cause: error }
          )
        }
        assert.equal((await comments()).filter(row => row.content === PUBLIC).length, 1)
        assert.equal((await rpc('todos.bindings', { task_id: localIssue.id })).length, 1)
        await control.command('setAppPreferences', 'body', {
          value: JSON.stringify({ collaborationExperienceEnabled: true }),
        })
        await control.command('scrollIntoView', TAB)
        await click(control, TAB)
        await control.command('waitFor', PRIVATE_INPUT, { visible: true })
        assert.equal(await control.command('getValue', PRIVATE_INPUT), DRAFT)
      } catch (error) {
        const diagnostics = await Promise.allSettled([
          control.command('getWorkbenchDebugSnapshot', 'body').then(value => {
            const snapshot = JSON.parse(value)
            const previewEvents = (snapshot.logs ?? []).filter(entry =>
              entry.args?.some(
                argument =>
                  typeof argument === 'string' && argument.includes('collaboration-exp-preview-')
              )
            )
            return writeFile(
              join(resultDir, 'collaboration-exp-preview-diagnostics.json'),
              JSON.stringify(previewEvents, null, 2)
            )
          }),
          control
            .command('snapshot', 'body')
            .then(value =>
              writeFile(join(resultDir, 'collaboration-exp-failure-before-cleanup.json'), value)
            ),
          captureScreenshot(control, 'collaboration-exp-failure-before-cleanup.png', 'body'),
        ])
        for (const result of diagnostics)
          if (result.status === 'rejected')
            console.error('Cannot capture experiment failure', result.reason)
        throw error
      } finally {
        finishPrivateResponse()
        finishRhythmResponse()
        try {
          await rhythm.cleanup()
        } finally {
          await gates.reset()
          await control.command('setReducedMotion', 'body', { value: 'system' })
          if (workspace && cloudUser)
            await request(
              `/api/v1/workspaces/${workspace.id}/members/${cloudUser.id}`,
              { role: 'Developer' },
              { token: ownerToken, method: 'PATCH' }
            )
          if (previousSize)
            await control.command('setMainWindowSize', 'body', { value: previousSize })
          await control.command('setAppPreferences', 'body', {
            value: JSON.stringify({
              collaborationExperienceEnabled: initialPreferences.collaborationExperienceEnabled,
              experimentalFeaturesEnabled: initialPreferences.experimentalFeaturesEnabled,
              fixedWorkspaceTabs: initialPreferences.fixedWorkspaceTabs,
              startupWorkspaceTabId: initialPreferences.startupWorkspaceTabId,
              appearanceMode: initialPreferences.appearanceMode,
            }),
          })
        }
      }
    },
    diagnostics() {
      return { localProject, localIssue, secondIssue, cloudProject, cloudIssue, conversation }
    },
  }
}
