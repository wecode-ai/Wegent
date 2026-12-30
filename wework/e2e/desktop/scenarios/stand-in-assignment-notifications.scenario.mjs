import assert from 'node:assert/strict'
import { assignmentFixtureOwner } from '../modules/stand-in-onboarding-fixture.mjs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import { verifyArchivedStandInNotification } from '../modules/stand-in-archived-notification.mjs'
import { setAssignmentNotification } from '../modules/issue-save-notification-flows.mjs'
import {
  openCollaborationNotifications,
  waitForStandInSchedulerCycle,
} from '../modules/stand-in-flows.mjs'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  delegatedTaskResultEvents,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const INBOX_BUTTON = '[data-testid="wework-notifications-button"]'
const MARKER = `STAND_IN_NOTIFICATION_${process.pid}`

export function createDesktopScenario({ uiTimeoutMs, modelResponseTimeoutMs }) {
  let cloud
  let environment
  let user
  let project
  let deviceId
  let settings
  let unmatched
  let matching
  let modelRequests = 0
  const assignmentCounts = {}

  async function request(path, body) {
    const response = await fetch(`${cloud.backendUrl}/api${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${cloud.authToken}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
    const text = await response.text()
    assert.ok(response.ok, `${path}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : null
  }

  async function until(load, accept, message) {
    const deadline = Date.now() + modelResponseTimeoutMs
    let latest
    while (Date.now() < deadline) {
      latest = await load()
      if (accept(latest)) return latest
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    assert.fail(`${message}: ${JSON.stringify(latest)}`)
  }

  async function countAssignments(issue) {
    const log = await readFile(
      join(dirname(environment.backendLogPath), 'backend-rs-logs', 'api.log'),
      'utf8'
    )
    const count = log
      .split('\n')
      .filter(line => line.includes(`[API] GET /api/v1/loop-items/${issue.id}/assignments `)).length
    assignmentCounts[issue.id] = count
    return count
  }

  async function refreshInbox(control) {
    // Assignment completion can outlive the popover opened by an earlier step.
    const expanded = await control.command('getAttribute', INBOX_BUTTON, { value: 'aria-expanded' })
    if (expanded === 'false') await openCollaborationNotifications(control)
    await control.command('clickWhenEnabled', '[data-testid="wework-notifications-refresh"]')
    await control.command('waitFor', '[data-testid="wework-notifications-refresh"]:not([disabled])')
  }

  async function verifySelfReassignment(control) {
    const issue = await request(`/v1/cloud-projects/${project.id}/loop-items`, {
      title: `${MARKER} self reassignment`,
      assignee_user_id: user.id,
      tags: ['fanout'],
      notify_assignee: false,
    })
    const tasksPath = `/v1/loop-items/${issue.id}/tasks`
    const content = '[data-workspace-tab-content][aria-hidden="false"]'
    const card = `${content} [data-testid="cloud-todo-card-${issue.id}"]`
    const detail = `${content} [data-testid="collaboration-issue-detail"]`
    const picker = `${detail} [data-testid="cloud-todo-detail-assignee"]`
    const history = `${detail} [data-testid="issue-history"]`
    await control.command('click', INBOX_BUTTON)
    await control.command('openWeworkScheme', 'body', { value: `wework://boards/${project.id}` })
    // Finish native window activation before opening the Issue and its blur-sensitive picker.
    await control.command('waitFor', card, { visible: true })
    if (process.platform === 'darwin') await control.command('blurMainWindow', 'body')
    await control.command('clickWhenEnabled', card)
    await control.command('clickWhenEnabled', `${picker}[data-value="user:${user.id}"]`)
    await control.command(
      'clickWhenEnabled',
      '[data-testid="cloud-todo-detail-assignee-option-empty"]'
    )
    await control.command('waitFor', `${history} [data-testid="cloud-task-assignment-event-1"]`)
    assert.equal((await request(`/v1/loop-items/${issue.id}`)).assignee_user_id, null)
    assert.deepEqual(
      await request(tasksPath),
      [],
      'Silent initial assignment must not start a task'
    )

    await control.command('clickWhenEnabled', picker)
    await setAssignmentNotification(control, true)
    await control.command(
      'clickWhenEnabled',
      `[data-testid="cloud-todo-detail-assignee-option-user:${user.id}"]`
    )
    await control.command('waitFor', `${history} [data-testid="cloud-task-assignment-event-2"]`)
    const reassigned = await request(`/v1/loop-items/${issue.id}`)
    assert.equal(String(reassigned.assignee_user_id), String(user.id))
    const rows = await until(
      () => request(tasksPath),
      rows => rows.length === 1 && rows[0].stand_in_pending === false,
      'Notified self-reassignment did not start an assistant task'
    )
    const [binding] = rows
    assert.equal(binding.human_assignment_id, reassigned.human_task_binding.humanAssignmentId)
    assert.equal(binding.device_id, deviceId)
    await until(
      () => requestExecutor(control, 'runtime.tasks.get', { taskId: binding.task_id }, uiTimeoutMs),
      result => {
        assert.notEqual(result.task?.status, 'failed', JSON.stringify(result))
        return result.task?.status === 'done'
      },
      'The self-reassigned assistant task did not complete'
    )
    await control.command('clickWhenEnabled', `${detail} [data-testid="cloud-todo-detail-close"]`)
    await control.command('waitFor', detail, { visible: false })
  }

  return {
    requiresCloudEnvironment: true,
    async prepareCloud(value) {
      cloud = value
      user = await assignmentFixtureOwner(cloud, uiTimeoutMs)
      const workspace = await request('/v1/workspaces', { name: MARKER })
      project = await request('/v1/cloud-projects', {
        workspace_id: workspace.id,
        name: MARKER,
        task_provider: 'local',
      })
    },
    setCloudEnvironment(value) {
      environment = value
    },
    async handleHttp(req, response, url) {
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      const resultEvents = delegatedTaskResultEvents(body)
      if (resultEvents) {
        const resultId = `${MARKER}-result-${Date.now()}`
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([responseCreated(resultId), ...resultEvents, responseCompleted(resultId)])
        )
        return true
      }
      if (
        JSON.stringify(body).includes(MARKER) &&
        !['prewarm', 'compaction'].includes(codexRequestKind(body))
      ) {
        modelRequests += 1
      }
      const id = `${MARKER}-${Date.now()}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(
        createSse([responseCreated(id), assistantMessage(MARKER), responseCompleted(id)])
      )
      return true
    },
    async verify(control) {
      const device = await environment.waitForConnectedAppDevice()
      deviceId = device.execution_target_id
      assert.ok(deviceId, 'The real App must expose its unique Backend execution route')
      const params = { projectId: String(project.id), userId: user.id, projectStore: 'cloud' }
      const initial = await requestExecutor(control, 'runtime.stand_in.get', params, uiTimeoutMs)
      settings = await requestExecutor(
        control,
        'runtime.stand_in.save',
        {
          ...params,
          settings: { ...initial, enabled: true, prompt: MARKER, tags: ['match'] },
        },
        uiTimeoutMs
      )
      unmatched = await request(`/v1/cloud-projects/${project.id}/loop-items`, {
        title: `${MARKER} unmatched`,
        assignee_user_id: user.id,
        tags: ['other'],
      })
      await refreshInbox(control)
      const inbox = await request('/v1/wework-notifications?category=collaboration')
      const notice = inbox.items.find(row => row.payload.itemId === unmatched.id)
      assert.ok(notice, 'The real assignment notification must be stored')
      await control.command('waitFor', `[data-testid="wework-notification-${notice.id}"]`)
      // Observe a complete configured scheduler cycle, including timer jitter.
      await waitForStandInSchedulerCycle()
      assert.equal(await countAssignments(unmatched), 0, 'Unmatched work must not poll assignments')
      assert.deepEqual(await request(`/v1/loop-items/${unmatched.id}/tasks`), [])
      assert.equal(modelRequests, 0)

      matching = await request(`/v1/cloud-projects/${project.id}/loop-items`, {
        title: `${MARKER} matching`,
        assignee_user_id: user.id,
        tags: ['match'],
      })
      await refreshInbox(control)
      const rows = await until(
        () => request(`/v1/loop-items/${matching.id}/tasks`),
        rows => rows.length === 1,
        'The received notification did not start a stand-in'
      )
      const binding = rows[0]
      assert.equal(binding.device_id, deviceId)
      await until(
        () =>
          requestExecutor(control, 'runtime.tasks.get', { taskId: binding.task_id }, uiTimeoutMs),
        result => {
          assert.notEqual(result.task?.status, 'failed', JSON.stringify(result))
          return result.task?.status === 'done'
        },
        'The notification-triggered task did not complete'
      )
      const expectedRows = rows.map(row => ({ ...row, stand_in_pending: false }))
      await until(
        () => request(`/v1/loop-items/${matching.id}/tasks`),
        actual => actual.length === 1 && actual[0].stand_in_pending === false,
        'The completed task must no longer be a reservation'
      )
      await until(
        () => countAssignments(matching),
        count => count > 0,
        'Assignment validation was not logged'
      )
      assert.equal(await countAssignments(matching), 1, 'Dispatch must validate assignments once')
      for (let index = 0; index < 3; index += 1) await refreshInbox(control)
      await waitForStandInSchedulerCycle()
      assert.equal(await countAssignments(matching), 1, 'Inbox refresh repeated assignment queries')
      assert.equal(await countAssignments(unmatched), 0)
      assert.equal(modelRequests, 1, 'Inbox refresh duplicated stand-in execution')
      assert.deepEqual(await request(`/v1/loop-items/${matching.id}/tasks`), expectedRows)

      await control.command('click', INBOX_BUTTON)
      await reloadMainWindow(control, 'Notification replay did not recover after reload')
      await control.command('waitFor', INBOX_BUTTON)
      await refreshInbox(control)
      await waitForStandInSchedulerCycle()
      assert.equal(await countAssignments(matching), 1, 'Reload must reuse the existing task')
      assert.equal(await countAssignments(unmatched), 0)
      assert.equal(modelRequests, 1)
      assert.deepEqual(await request(`/v1/loop-items/${matching.id}/tasks`), expectedRows)
      await verifyArchivedStandInNotification({
        control,
        request,
        projectId: String(project.id),
        issueId: matching.id,
        taskId: binding.task_id,
        userId: user.id,
        uiTimeoutMs,
      })
      await requestExecutor(
        control,
        'runtime.stand_in.save',
        {
          ...params,
          settings: { ...settings, enabled: false },
        },
        uiTimeoutMs
      )

      // Several matching roles must still produce one automatic task per assignment.
      let personal = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: user.id },
        uiTimeoutMs
      )
      const template = personal.roles.find(role => role.id === settings.id)
      assert.ok(template?.collaboration.enabled, 'The project role must retain its intake scope')
      const roleIds = ['fanout-review', 'fanout-docs']
      personal = await requestExecutor(
        control,
        'runtime.stand_in.personal.save',
        {
          userId: user.id,
          settings: {
            ...personal,
            roles: [
              ...personal.roles,
              ...roleIds.map(id => ({
                ...template,
                id,
                name: id,
                enabled: true,
                prompt: `${MARKER} ${id}`,
                version: 0,
                collaboration: {
                  ...template.collaboration,
                  projectTagFilters: [{ id: String(project.id), store: 'cloud', tags: ['fanout'] }],
                },
              })),
            ],
          },
        },
        uiTimeoutMs
      )
      const fanout = await request(`/v1/cloud-projects/${project.id}/loop-items`, {
        title: `${MARKER} independent stand-ins`,
        assignee_user_id: user.id,
        tags: ['fanout'],
      })
      await refreshInbox(control)
      const fanoutBindings = await until(
        () => request(`/v1/loop-items/${fanout.id}/tasks`),
        rows => {
          assert.ok(rows.length <= 1, 'One automatic assignment created duplicate executions')
          return rows.length === 1
        },
        'One matching assistant must bind the assignment task'
      )
      assert.equal(new Set(fanoutBindings.map(row => row.task_id)).size, 1)
      assert.equal(new Set(fanoutBindings.map(row => row.human_assignment_id)).size, 1)
      const owners = []
      for (const binding of fanoutBindings) {
        assert.equal(binding.device_id, deviceId)
        await until(
          () =>
            requestExecutor(control, 'runtime.tasks.get', { taskId: binding.task_id }, uiTimeoutMs),
          result => {
            assert.notEqual(result.task?.status, 'failed', JSON.stringify(result))
            return result.task?.status === 'done'
          },
          'An independently dispatched stand-in did not complete'
        )
        const transcript = await requestExecutor(
          control,
          'runtime.tasks.transcript',
          { taskId: binding.task_id, limit: 1 },
          uiTimeoutMs
        )
        owners.push(transcript.origin.standInId)
      }
      assert.deepEqual(owners, [roleIds[0]])
      const completedBindings = await until(
        () => request(`/v1/loop-items/${fanout.id}/tasks`),
        rows => rows.length === 1 && rows[0].stand_in_pending === false,
        'The reservation must become a real task after successful Runtime creation'
      )
      assert.deepEqual(
        completedBindings,
        fanoutBindings.map(binding => ({ ...binding, stand_in_pending: false }))
      )
      await until(
        () => countAssignments(fanout),
        count => count > 0,
        'Fan-out validation was not logged'
      )
      assert.equal(await countAssignments(fanout), 1, 'Fan-out must share assignment validation')
      assert.equal(
        modelRequests,
        2,
        'One selected role must execute once without AI role selection'
      )
      await refreshInbox(control)
      await waitForStandInSchedulerCycle()
      assert.equal(await countAssignments(fanout), 1)
      assert.equal(modelRequests, 2, 'Inbox refresh must not replay the selected role')
      assert.deepEqual(await request(`/v1/loop-items/${fanout.id}/tasks`), completedBindings)
      await verifySelfReassignment(control)
      await requestExecutor(
        control,
        'runtime.stand_in.personal.save',
        {
          userId: user.id,
          settings: {
            ...personal,
            roles: personal.roles.map(role => ({ ...role, enabled: false })),
          },
        },
        uiTimeoutMs
      )
    },
    diagnostics() {
      return {
        projectId: project?.id,
        deviceId,
        unmatched: unmatched?.id,
        matching: matching?.id,
        assignmentCounts,
        modelRequests,
      }
    },
  }
}
