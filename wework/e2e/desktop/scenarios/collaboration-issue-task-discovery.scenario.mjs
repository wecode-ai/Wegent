import { openIssueLinkedTasks, openIssueSection } from '../modules/issue-linked-tasks.mjs'
import { revealCollaborationSidebarElement } from '../modules/collaboration-sidebar-navigation.mjs'
import assert from 'node:assert/strict'
import {
  handlePersonalHomeModel,
  openCollaborationIssueCreation,
  verifyCollaborationPersonalHome,
  verifyPersonalHomeStartWork,
} from '../modules/collaboration-personal-home.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'
import { verifyIssueTranscriptTransfer } from '../modules/issue-transcript-transfer.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'

import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { waitForSnapshot } from '../modules/conversation-layout.mjs'
import {
  reloadMainWindow,
  inCollaborationSidebar,
  selectCollaborationProjectView,
  selectCollaborationDomain,
  waitForWorkbenchDebugState,
} from '../modules/workspace-flows.mjs'
import { ACTIVE_WORKSPACE, selectDesktopView } from '../modules/workbench-navigation.mjs'
import {
  createSingleRootLocalProject,
  DEFAULT_STEP_TIMEOUT_MS,
  selectE2EModel,
} from '../modules/shared.mjs'
import {
  assistantMessage,
  createSse,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const TITLE = `Issue AI assistance ${process.pid}`
const OTHER_APP_ID = `issue-other-app-${process.pid}`
const COMPLETION = 'ISSUE_APP_RECORD_COMPLETE'
const scoped = selector => `${CONTENT} ${selector}`

async function measureComposerProjectSelector(control, mode) {
  const panel = scoped(`[role="tabpanel"][aria-labelledby$="-${mode}-tab"]:not([inert])`)
  const projectId = 'collaboration-issue-project-trigger'
  const editorId = 'project-chat-composer-content'
  const selector = `${panel} :is([data-testid="${projectId}"], [data-testid="${editorId}"])`
  const metrics = JSON.parse(
    await control.command('getElementMetrics', selector, { value: 'includeText' })
  )
  const project = metrics.find(item => item.testId === projectId)
  const content = metrics.find(item => item.testId === editorId)
  assert.ok(
    project?.height > 0 && content?.height > 0,
    `${mode}: composer controls must be visible`
  )
  assert.ok(
    project.bottom <= content.top + 1,
    `${mode}: project selector must sit above the editor`
  )
  return project.height
}

export function createDesktopScenario({
  workbenchReadyTimeoutMs,
  modelResponseTimeoutMs,
  workspacePath,
  captureScreenshot,
  codexSqliteHome,
  executorHome,
}) {
  let cloud
  let proxy
  let environment
  let workspace
  let currentApp
  let localProjectCreated = false
  const fixtures = []
  const modelRequests = []
  let homeModelRequests = 0
  const appEnvironment = {}
  const request = async (path, values, method = values ? 'POST' : 'GET') => {
    const response = await fetch(`${cloud.backendUrl}${path}`, {
      method,
      ...(values ? { body: JSON.stringify(values) } : {}),
      headers: { Authorization: `Bearer ${cloud.authToken}`, 'Content-Type': 'application/json' },
    })
    const body = await response.json()
    assert.equal(response.ok, true, `${path}: ${JSON.stringify(body)}`)
    return body
  }
  async function addWorkspaceEnvironment(device) {
    await request(`/api/v1/workspaces/${workspace.id}/execution-environments`, {
      device_id: device.id,
    })
  }
  async function prepareIssue(device, label, owner) {
    let project = await request('/api/v1/cloud-projects', {
      name: label,
      workspace_id: workspace.id,
    })
    await request(`/api/v1/cloud-projects/${project.id}/execution-environments`, {
      device_id: device.id,
    })
    project = await request(`/api/v1/cloud-projects/${project.id}`)
    project = await request(
      `/api/v1/cloud-projects/${project.id}/execution-environment/initialize`,
      { device_id: device.id, version: project.version }
    )
    const preparation = project.execution_environment.devices[device.execution_target_id]
    assert.equal(preparation.status, 'ready', preparation.error)
    const issue = await request(`/api/v1/cloud-projects/${project.id}/loop-items`, { title: label })
    const assigned = await request(`/api/v1/loop-items/${issue.id}/assignments`, {
      target_type: 'human',
      target_id: String(owner.id),
      notify_target: false,
    })
    const started = await request(
      `/api/v1/loop-items/${issue.id}`,
      { version: assigned.issue.version, status: 'in_progress' },
      'PATCH'
    )
    assert.equal(started.status, 'in_progress')
    assert.equal(started.human_task_binding.assignmentId, assigned.assignment.id)
    const fixture = { project, issue, device }
    fixtures.push(fixture)
    return fixture
  }
  async function runAssistance(control, fixture, { selectPlugin = false } = {}) {
    const { project, issue, device } = fixture
    await control.command(
      'click',
      scoped(`[data-testid="collaboration-workspace-project-${project.id}"]`)
    )
    await control.command('waitFor', scoped('[data-testid="cloud-project-header-title"]'), {
      text: project.name,
    })
    // Await the real catalog before sending; elapsed startup time cannot hide this regression.
    await selectCollaborationProjectView(control, CONTENT, 'manage')
    await control.command(
      'click',
      scoped('[data-testid="collaboration-project-settings-environments"]')
    )
    await control.command(
      'waitFor',
      scoped(`[data-testid="collaboration-project-execution-environment-${device.id}"]`)
    )
    await selectCollaborationProjectView(control, CONTENT, 'board')
    await control.command('clickWhenEnabled', scoped(`[data-testid="cloud-todo-card-${issue.id}"]`))
    await openIssueLinkedTasks(control, scoped)
    await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-create-task"]'))
    const panel = scoped('[data-testid="work-item-new-task-chat-panel"]')
    const composer = `${panel} [data-testid="chat-message-input"]`
    await control.command('waitFor', composer)
    // This fixture responds through the Responses protocol, including in Issue composers.
    await selectE2EModel(control, undefined, undefined, panel)
    if (selectPlugin) {
      await control.command('fill', composer, { value: '/' })
      const plugin = '[data-testid="slash-command-option-app-plugin-wework-space"]'
      await control.command('waitFor', plugin, { visible: true })
      await control.command('click', plugin)
      await control.command('waitFor', composer + ' [data-composer-plugin-name="wework-space"]', {
        visible: true,
      })
    }
    // Mounting the composer does not imply its asynchronous model selection is ready.
    await control.command('waitFor', `${panel} [data-testid="send-message-button"]`, {
      enabled: true,
    })
    await control.command('press', composer, { key: 'Enter' })
    await control.command(
      'waitFor',
      scoped('[data-testid="ai-chat-modal"] [data-testid="message-assistant"]'),
      {
        text: COMPLETION,
        timeoutMs: modelResponseTimeoutMs,
      }
    )
    assert.doesNotMatch(
      await control.command('getText', scoped('[data-testid="ai-chat-modal"]')),
      /executor-not-found:|ambiguous-executor-identity:/
    )
    const bindings = await request(`/api/v1/loop-items/${issue.id}/tasks`)
    assert.equal(bindings.length, 1, 'AI assistance must create exactly one bound task')
    const boundDeviceId = bindings[0].device_id ?? bindings[0].deviceId
    assert.ok(boundDeviceId, 'The task binding must expose its device identity')
    assert.equal(
      boundDeviceId,
      currentApp.execution_target_id,
      'Human AI assistance must run on the current computer, regardless of the project environment'
    )
    assert.equal(
      (await request(`/api/v1/loop-items/${issue.id}`)).status,
      'in_progress',
      'AI assistance must not submit or accept the human Issue'
    )
    await control.command('click', scoped('[data-testid="ai-chat-modal-close"]'))
    await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-detail-close"]'))
    return bindings[0]
  }
  async function verifyCrossProjectChild(control, parent, { project, issue: child }) {
    const timeoutMs = 5000
    const id = name => `[data-testid="${name}"]`
    const click = selector => control.command('clickWhenEnabled', selector, { timeoutMs })
    const title = scoped(id('cloud-todo-detail-title'))
    const children = scoped(id('cloud-todo-toggle-children'))
    const childRow = scoped(id(`cloud-todo-open-child-task-${child.id}`))
    const parentLink = scoped(id('issue-parent-link'))
    const assertChild = async parentId => {
      const saved = await request(`/api/v1/loop-items/${child.id}`)
      assert.equal(saved.parent_id, parentId)
      assert.equal(saved.cloud_project_id, String(project.id), 'Linking must preserve ownership')
    }

    assert.notEqual(String(project.id), parent.cloud_project_id)
    await click(scoped(id('issue-hierarchy-link-child')))
    await click(id(`issue-link-project-${project.id}`))
    await click(id(`issue-link-child-${child.id}`))
    await click(id('issue-link-confirm'))
    await openIssueSection(control, children)
    await control.command('waitFor', childRow, { text: child.title, timeoutMs })
    await assertChild(parent.id)

    await click(childRow)
    await control.command('waitFor', parentLink, { text: parent.id, timeoutMs })
    await control.command('waitFor', scoped(id('cloud-project-header-title')), {
      text: project.name,
      timeoutMs,
    })
    assert.equal(await control.command('getValue', title), child.title)
    await click(parentLink)
    await openIssueSection(control, children)
    await control.command('waitFor', childRow, { text: child.title, timeoutMs })
    assert.equal(await control.command('getValue', title), parent.title)

    await click(scoped(id(`issue-unlink-child-${child.id}`)))
    await click(id('issue-unlink-confirm'))
    await waitForValue(
      () => control.command('getElementCount', children),
      count => count === '0',
      'Unlinking the last child must remove the empty sub-Issue section',
      timeoutMs
    )
    await assertChild(null)
  }
  async function runLocalTask(control) {
    await selectDesktopView(control, 'task', DEFAULT_STEP_TIMEOUT_MS)
    if (!localProjectCreated) {
      await createSingleRootLocalProject(control, workspacePath, 'duplicate-app-local-task')
      localProjectCreated = true
    } else {
      await control.command('markElementWithText', '[data-testid^="project-row-"]', {
        text: 'duplicate-app-local-task',
        value: 'duplicate-app-project',
      })
      const project = '[data-e2e-anchor-id="duplicate-app-project"]'
      await control.command('hover', project)
      await control.command('click', `${project} [data-testid="project-new-conversation-button"]`)
    }
    const pane = '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
    const composer = `${pane} [data-testid="chat-message-input"][contenteditable="true"]`
    await control.command('waitFor', composer)
    await control.command('clickWhenEnabled', `${pane} [data-testid="execution-mode-button"]`)
    await control.command(
      'clickWhenEnabled',
      '[data-testid="execution-mode-current-workspace-button"]'
    )
    await selectE2EModel(control)
    await control.command('fill', composer, { value: 'LOCAL_DUPLICATE_APP_IDENTITY' })
    await control.command('press', composer, { key: 'Enter' })
    const result = await waitForSnapshot(
      control,
      snapshot =>
        /executor-not-found:|ambiguous-executor-identity:/.test(snapshot.text) ||
        snapshot.text.includes(COMPLETION),
      'The local task did not complete after refreshing App registrations',
      modelResponseTimeoutMs,
      pane
    )
    await captureScreenshot(
      control,
      `duplicate-app-local-task-${fixtures.length ? 'conflict' : 'registered'}.png`,
      pane
    )
    assert.doesNotMatch(result.text, /executor-not-found:|ambiguous-executor-identity:/)
    assert.ok(result.testIds.includes('message-assistant'))
  }
  async function waitForCurrentRegistration(control) {
    await reloadMainWindow(control, 'The registered runtime did not reload the workbench')
    await waitForWorkbenchDebugState(
      control,
      snapshot =>
        snapshot.workbench?.cloudWorkStatus?.checks?.devices === 'available' &&
        snapshot.workbench?.devices?.some(
          device =>
            device.device_type === 'local' &&
            device.runtime_instance_id === currentApp.runtime_instance_id
        ),
      'The registered local runtime did not refresh the real cloud device catalog',
      workbenchReadyTimeoutMs
    )
  }
  async function openIssueWorkspace(control) {
    await ensureExperimentalFeaturesEnabled(control)
    await reloadMainWindow(
      control,
      'The workbench did not reload after enabling experimental features'
    )
    // The control bridge reconnects before the renderer has mounted navigation.
    await control.command('waitFor', `${ACTIVE_WORKSPACE} [data-testid="desktop-views"]`, {
      visible: true,
      timeoutMs: workbenchReadyTimeoutMs,
    })
    await selectDesktopView(control, 'board', DEFAULT_STEP_TIMEOUT_MS)
    await selectCollaborationDomain(control, CONTENT, 'cloud')
    await control.command(
      'waitFor',
      scoped(
        `[data-testid="collaboration-workspace-tree-${workspace.id}"] .collaboration-workspace-identity`
      ),
      { timeoutMs: workbenchReadyTimeoutMs }
    )
    await control.command(
      'click',
      scoped(
        `[data-testid="collaboration-workspace-tree-${workspace.id}"] .collaboration-workspace-identity`
      )
    )
  }
  async function verifyDraftRecovery(control, project, otherProject) {
    await openCollaborationIssueCreation(control, scoped)
    await control.command('click', scoped('[data-testid="collaboration-issue-project-trigger"]'))
    await control.command('click', `[data-testid="collaboration-issue-project-${project.id}"]`)
    const recordProjectHeight = await measureComposerProjectSelector(control, 'record')
    await control.command('click', scoped('[data-testid="personal-home-new-issue"]'))
    assert.equal(
      await measureComposerProjectSelector(control, 'task'),
      recordProjectHeight,
      'Record Issue and Create Task must use the same project selector height'
    )
    const prompt = `Personal home start work recover ${Date.now()}`
    await control.command('fill', scoped('[data-testid="personal-home-task-content"]'), {
      value: prompt,
    })
    const previousRule = proxy.rule
    const modelCount = homeModelRequests
    const createPath = `/api/v1/cloud-projects/${project.id}/loop-items`
    let issueId
    proxy.rule = (entry, request) =>
      entry.method === 'POST' && /^\/api\/v1\/loop-items\/[^/]+\/tasks$/.test(entry.path)
        ? 'disconnect'
        : previousRule(entry, request)
    try {
      await control.command('clickWhenEnabled', scoped('[data-testid="personal-home-start-task"]'))
      await control.command('waitFor', scoped('[data-testid="personal-home-task-draft"]'))
      await control.command('waitFor', scoped('[data-testid="personal-home-start-task"]'), {
        enabled: true,
      })
      issueId = await control.command(
        'getAttribute',
        scoped('[data-testid="personal-home-task-draft"]'),
        { value: 'data-issue-id' }
      )
      assert.ok(issueId)
      const failed = await request(`/api/v1/loop-items/${issueId}`)
      assert.equal(failed.description, prompt)
      assert.notEqual(
        failed.status,
        'in_progress',
        'Rejected work must not mark its Issue as started'
      )
      assert.deepEqual(await request(`/api/v1/loop-items/${issueId}/tasks`), [])
      assert.equal(
        homeModelRequests,
        modelCount,
        'Binding rejection must happen before model execution'
      )
    } finally {
      proxy.rule = previousRule
    }
    await control.command('click', scoped('[data-testid="collaboration-issue-project-trigger"]'))
    await control.command('click', `[data-testid="collaboration-issue-project-${otherProject.id}"]`)
    await control.command('waitFor', scoped('[data-testid="personal-home-task-content"]'), {
      text: prompt,
    })
    assert.equal(
      Number(
        await control.command('getElementCount', scoped('[data-testid="personal-home-task-draft"]'))
      ),
      0,
      "A new project must not reuse another project's prepared Issue"
    )
    await control.command('click', scoped('[data-testid="collaboration-issue-project-trigger"]'))
    await control.command('click', `[data-testid="collaboration-issue-project-${project.id}"]`)
    await control.command('waitFor', scoped('[data-testid="personal-home-task-draft"]'), {
      text: prompt,
    })
    assert.equal(
      await control.command('getAttribute', scoped('[data-testid="personal-home-task-draft"]'), {
        value: 'data-issue-id',
      }),
      issueId,
      'Returning to a project must restore its own prepared Issue'
    )
    const creates = proxy.requests.filter(
      entry => entry.method === 'POST' && entry.path === createPath
    ).length
    await revealCollaborationSidebarElement(
      control,
      inCollaborationSidebar('[data-testid="collaboration-primary-agents"]')
    )
    await control.command(
      'click',
      inCollaborationSidebar('[data-testid="collaboration-primary-agents"]')
    )
    await control.command('waitFor', scoped('[data-testid="collaboration-agents-page"]'))
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          scoped('[data-testid="personal-home-task-content"]')
        )
      ),
      0,
      'Leaving home must really unmount the failed task composer'
    )
    await openCollaborationIssueCreation(control, scoped)
    await control.command('click', scoped('[data-testid="personal-home-new-issue"]'))
    await control.command('waitFor', scoped('[data-testid="personal-home-task-content"]'), {
      text: prompt,
    })
    assert.equal(
      await control.command('getAttribute', scoped('[data-testid="personal-home-task-draft"]'), {
        value: 'data-issue-id',
      }),
      issueId
    )
    await control.command('clickWhenEnabled', scoped('[data-testid="personal-home-start-task"]'))
    await control.command('waitFor', scoped('[data-testid="ai-chat-modal"]'), {
      text: 'Personal home task complete',
      timeoutMs: modelResponseTimeoutMs,
    })
    await waitForValue(
      async () => request(`/api/v1/loop-items/${issueId}/tasks`),
      items => items.length === 1,
      'The original Issue must own exactly one resumed task',
      workbenchReadyTimeoutMs
    )
    assert.equal(
      proxy.requests.filter(entry => entry.method === 'POST' && entry.path === createPath).length,
      creates,
      'Reopening and retrying must not create a second Issue'
    )
    await control.command('click', scoped('[data-testid="ai-chat-modal-close"]'))
    await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-detail-close"]'))
    console.log(
      `[desktop-e2e] PASS draft-recovery: Issue ${issueId} survived a real binding transport failure and composer unmount without duplicate creation`
    )
  }
  return {
    requiresCloudEnvironment: true,
    appEnvironment,
    async prepareCloud(value) {
      cloud = value
      proxy = await new TransportFaultProxy(cloud.backendUrl).start()
      appEnvironment.WEWORK_E2E_CLOUD_BACKEND_URL = proxy.url
      await request('/api/admin/setup-complete', {})
      workspace = await request('/api/v1/workspaces', { name: TITLE })
    },
    setCloudEnvironment(value) {
      environment = value
    },
    async handleHttp(request, response, url) {
      if (await handlePersonalHomeModel(request, response, url)) {
        homeModelRequests += 1
        return true
      }
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      modelRequests.push(body)
      const id = `issue-app-record-${modelRequests.length}`
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(
        createSse([responseCreated(id), assistantMessage(COMPLETION), responseCompleted(id)])
      )
      return true
    },
    async verify(control) {
      const localApp = await environment.waitForConnectedAppDevice()
      currentApp = localApp
      console.log('[executor-identity] Registered local Executor; refreshing the cloud catalog')
      await waitForCurrentRegistration(control)
      await runLocalTask(control)
      // Large-history transport needs one unambiguous device; identity conflicts are tested below.
      const owner = await request('/api/users/me')
      await addWorkspaceEnvironment(localApp)
      const history = await prepareIssue(localApp, `${TITLE} large history`, owner)
      await openIssueWorkspace(control)
      const binding = await runAssistance(control, history, { selectPlugin: true })
      await verifyIssueTranscriptTransfer({
        control,
        request,
        fixture: history,
        binding,
        codexSqliteHome,
        executorHome,
        timeoutMs: workbenchReadyTimeoutMs,
        scope: scoped,
        proxy,
      })
      console.log(
        '[executor-identity] Local task completed; registering a conflicting installation'
      )
      await environment.startDuplicateAppDeviceIdentity()
      await environment.startGeneratedRemoteDevice({
        deviceId: OTHER_APP_ID,
        deviceName: 'Other Wework installation',
        deviceType: 'app',
      })
      const otherApp = await environment.waitForDeviceType(OTHER_APP_ID, 'app')
      assert.notEqual(otherApp.runtime_instance_id, localApp.runtime_instance_id)
      assert.match(otherApp.execution_target_id, /^app-record-\d+$/)
      await addWorkspaceEnvironment(otherApp)
      const local = await prepareIssue(localApp, `${TITLE} local`, owner)
      const other = await prepareIssue(otherApp, `${TITLE} other`, owner)
      console.log(
        '[executor-identity] Independent App registrations ready; sending another local task'
      )
      await waitForCurrentRegistration(control)
      await runLocalTask(control)
      console.log(
        '[executor-identity] Local task completed with duplicate addresses; checking Issue assistance'
      )
      await openIssueWorkspace(control)
      await runAssistance(control, local)
      await runAssistance(control, other)
      await verifyCollaborationPersonalHome(control, {
        scoped,
        project: local.project,
        issue: local.issue,
      })
      await verifyPersonalHomeStartWork(control, {
        scoped,
        project: local.project,
        viewerId: owner.id,
      })
      await verifyDraftRecovery(control, local.project, other.project)
      const standalone = await request('/api/v1/cloud-projects', {
        name: `${TITLE} default workspace`,
      })
      assert.ok(
        standalone.workspace_id,
        'Cloud project creation must resolve the default workspace'
      )
      const standaloneIssue = await request(`/api/v1/cloud-projects/${standalone.id}/loop-items`, {
        title: 'Default workspace project personal work',
        assignee_user_id: owner.id,
        notify_assignee: false,
      })
      await reloadMainWindow(control, 'The standalone project catalog did not reload')
      await control.command(
        'waitFor',
        inCollaborationSidebar('[data-testid="collaboration-primary-home"]')
      )
      await control.command(
        'click',
        inCollaborationSidebar('[data-testid="collaboration-primary-home"]')
      )
      await control.command(
        'waitFor',
        scoped(`[data-testid="personal-home-issue-${standaloneIssue.id}"]`)
      )
      await control.command(
        'click',
        scoped(`[data-testid="personal-home-issue-${standaloneIssue.id}"]`)
      )
      await control.command('waitFor', scoped('[data-testid="personal-home-open-in-project"]'))
      await control.command('click', scoped('[data-testid="personal-home-open-in-project"]'))
      await control.command('waitFor', scoped('[data-testid="cloud-todo-detail-title"]'))
      assert.equal(
        await control.command('getValue', scoped('[data-testid="cloud-todo-detail-title"]')),
        standaloneIssue.title
      )
      assert.equal(
        Number(await control.command('getElementCount', scoped('[data-testid="personal-home"]'))),
        0,
        'Opening in a standalone project must leave the personal-home surface'
      )
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            scoped('[data-testid="collaboration-platform-opening-project"]')
          )
        ),
        0,
        'An authorized project in the default workspace must finish opening'
      )
      assert.deepEqual(
        await request(`/api/v1/loop-items/${standaloneIssue.id}/tasks`),
        [],
        'Recording a standalone Issue must not launch a task'
      )
      console.log(
        `[desktop-e2e] PASS default-workspace-project: personal Issue ${standaloneIssue.id} opened in project ${standalone.id} without a task`
      )
      await verifyCrossProjectChild(control, standaloneIssue, other)
    },
    diagnostics() {
      return {
        currentApp: currentApp && {
          deviceId: currentApp.device_id,
          runtimeInstanceId: currentApp.runtime_instance_id,
          executionTarget: currentApp.execution_target_id,
        },
        fixtures: fixtures.map(({ issue, device }) => ({
          issueId: issue.id,
          executionTarget: device.execution_target_id,
        })),
        modelRequestCount: modelRequests.length,
        transportRequests: proxy?.requests,
      }
    },
    async cleanup() {
      await proxy?.stop()
    },
  }
}
