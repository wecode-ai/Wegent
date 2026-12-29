import { standInRoleFixture } from '../modules/stand-in-role-fixture.mjs'
import assert from 'node:assert/strict'
import { assignmentFixtureOwner } from '../modules/stand-in-onboarding-fixture.mjs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { verifyRoundStandInAssignment } from '../modules/stand-in-round-assignment.mjs'
import { verifyOrphanStandInRecovery } from '../modules/stand-in-orphan-binding-recovery.mjs'
import { verifyStandInStartupRecovery } from '../modules/stand-in-startup-recovery.mjs'
import { verifyStandInWorkspaceRecovery } from '../modules/stand-in-workspace-recovery.mjs'
import { sendStandInNotificationFollowUp } from '../modules/stand-in-flows.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  waitForWorkbenchDebugState,
} from '../modules/workspace-flows.mjs'
import {
  assistantMessage,
  codexRequestMetadata,
  createSse,
  latestModelInputText,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const RESULT = 'Reassignment work completed.'
const ROLE_NAME = 'Reassignment reviewer'
const ADDRESS_CHANGE_PROMPT = 'Reply in the same conversation after the connection changes.'
const ADDRESS_CHANGE_REPLY = 'The existing Issue conversation replied.'

export function createDesktopScenario({
  uiTimeoutMs,
  modelResponseTimeoutMs,
  resultDir,
  executorHome,
}) {
  let cloud, user, other, otherToken, project, environment, settings
  const evidence = []
  let heldResponse
  async function verifyBusyRedelivery(issue, taskId, threadId, rpc) {
    const path = `/v1/loop-items/${issue.id}`
    const redeliver = async () => {
      const { version } = await request(path)
      return request(
        path,
        { version, assignee_user_id: user.id, notify_assignee: true, redeliver: true },
        cloud.authToken,
        'PATCH'
      )
    }
    assert.ok(threadId)
    const gate = { ...Promise.withResolvers(), threadId, started: false }
    heldResponse = gate
    let assignmentId
    try {
      const first = await redeliver()
      await until(
        () => rpc('runtime.tasks.get', { taskId }),
        ({ task }) =>
          gate.started &&
          task?.running === true &&
          task.threadId === threadId &&
          task.runtimeHandle.origin.assignmentId === first.human_task_binding.assignmentId,
        'The first redelivery did not reach the model on the existing task'
      )
      assignmentId = (await redeliver()).human_task_binding.assignmentId
      await until(
        () => request(`${path}/assignments`),
        ({ items }) => {
          const row = items.find(item => item.id === assignmentId)
          assert.notEqual(row?.dispatch_receipt?.state, 'failed', 'Busy turn reported as failed')
          if (row?.dispatch_receipt?.reasonCode !== 'stand_in_busy') return false
          assert.equal(row.dispatch_receipt.state, 'queued')
          assert.ok(!row.stand_in_received_at, 'Waiting must not acknowledge execution')
          return true
        },
        'The second redelivery did not queue behind the running turn'
      )
    } finally {
      heldResponse = undefined
      gate.resolve()
    }
    await until(
      () => rpc('runtime.tasks.get', { taskId }),
      ({ task }) =>
        task?.runtimeHandle.origin.assignmentId === assignmentId && task.status === 'done',
      'Queued redelivery did not complete automatically on the original task'
    )
    await record('busy-redelivery-completed', issue)
  }
  async function request(path, body, token = cloud.authToken, method = body ? 'POST' : 'GET') {
    const response = await fetch(`${cloud.backendUrl}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
    const text = await response.text()
    assert.ok(
      response.ok,
      `${path}: ${response.status} ${text}; requestVersion=${body?.version ?? 'none'}`
    )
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
  async function record(stage, issue, knownTasks) {
    const detail = await request(`/v1/loop-items/${issue.id}`)
    const assignments = await request(`/v1/loop-items/${issue.id}/assignments`)
    const tasks = knownTasks ?? (await request(`/v1/loop-items/${issue.id}/tasks`))
    const row = {
      stage,
      issueId: issue.id,
      version: detail.version,
      assignee: detail.assignee_user_id,
      identity: detail.human_task_binding,
      assignments,
      tasks,
    }
    evidence.push(row)
    await writeFile(
      join(resultDir, 'reassignment-evidence.json'),
      JSON.stringify(evidence, null, 2)
    )
    console.log('[stand-in-assignment-recovery]', JSON.stringify(row))
    return detail
  }
  async function expectPublicResults(issue, count) {
    await until(
      () => request(`/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`),
      rows => rows.filter(row => row.body === RESULT && row.author === ROLE_NAME).length === count,
      `Expected ${count} persisted public result(s) before continuing the assignment flow`
    )
  }
  async function verifyExplicitOwnerAssignment() {
    const path = `/v1/cloud-projects/${project.id}/loop-items`
    const { cursor } = await request('/v1/stand-in-issue-events')
    const created = await request(path, { title: 'Explicitly delegate to the default owner' })
    assert.equal(String(created.assignee_user_id), String(user.id))
    const assign = version =>
      request(`${path}/${created.id}/assign`, {
        version,
        assigneeType: 'user',
        assigneeId: String(user.id),
      })
    const assigned = await assign(created.version)
    const identity = assigned.human_task_binding.assignmentId
    assert.ok(identity)
    await expectPublicResults(created, 1)
    const current = await request(`/v1/loop-items/${created.id}`)
    const repeated = await assign(current.version)
    assert.equal(repeated.human_task_binding.assignmentId, identity)
    const feed = await request(`/v1/stand-in-issue-events?after=${cursor}`)
    const assignments = feed.events
      .map(event => event.payload)
      .filter(payload => payload.itemId === created.id && payload.assignmentId)
    assert.deepEqual(
      assignments.map(payload => payload.assignmentId),
      [identity]
    )
    const notices = await request('/v1/wework-notifications?category=collaboration')
    assert.ok(!notices.items.some(row => row.payload.assignmentId === identity))
  }
  async function verifyRepliesAfterAddressChange(control, rpc, issue, binding, original) {
    const profile = JSON.parse(
      await control.command('getLocalStorageItem', 'body', { value: 'wework.cloudConnection' })
    )
    const alias = new URL(cloud.backendUrl)
    assert.equal(alias.hostname, '127.0.0.1')
    alias.hostname = 'localhost'
    assert.notEqual(alias.origin, original.runtimeHandle.origin.backendUrl)
    const applyProfile = async next => {
      await control.command('setAppPreferences', 'body', {
        value: JSON.stringify({ cloudConnection: next }),
      })
      const readyCount = control.readyCount
      await control.command('reloadMainWindow', 'body')
      await control.awaitReadyAfter(readyCount)
      await until(
        () => rpc('executor.backend.status', {}),
        value => value.connected === true && value.backend_url === next.backendUrl,
        'The device did not register at the changed backend address'
      )
    }
    const taskId = binding.task_id
    const saved = await rpc('runtime.tasks.permissions.set', {
      userId: user.id,
      taskId,
      taskPermissions: { permissionMode: 'read-only' },
    })
    assert.equal(saved.taskPermissions.permissionMode, 'read-only')
    const waitForTurn = async previous => {
      const value = await until(
        () => rpc('runtime.tasks.get', { taskId }),
        ({ task }) => {
          assert.notEqual(task?.status, 'failed', 'The existing Issue reply failed to execute')
          const latest = task?.executionState?.latestTurnId
          return task?.status === 'done' && latest && latest !== previous
        },
        'Expected a new completed turn in the existing Issue conversation'
      )
      assert.equal(value.task.threadId, original.threadId)
      return value.task.executionState.latestTurnId
    }
    try {
      await applyProfile({
        ...profile,
        backendUrl: alias.origin,
        apiBaseUrl: `${alias.origin}/api`,
        webUrl: alias.origin,
      })
      await control.command('openWeworkScheme', 'body', {
        value: `wework://tasks/${encodeURIComponent(binding.device_id)}/${encodeURIComponent(taskId)}`,
      })
      await waitForWorkbenchDebugState(
        control,
        snapshot =>
          currentRuntimeTaskFromDebugSnapshot(snapshot)?.taskId === taskId &&
          snapshot.workbench?.composer?.scopeKey?.endsWith(`:${taskId}`),
        'The existing Issue conversation did not open after reconnecting',
        uiTimeoutMs
      )
      await sendStandInNotificationFollowUp(
        control,
        '[data-workspace-tab-content][aria-hidden="false"]',
        ADDRESS_CHANGE_PROMPT
      )
      const manualTurn = await waitForTurn(original.executionState.latestTurnId)
      await until(
        () => request(`/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`),
        rows => rows.some(row => row.body === ADDRESS_CHANGE_REPLY && row.author === ROLE_NAME),
        'The manual reply must reach the original Issue'
      )

      const current = await request(`/v1/loop-items/${issue.id}`)
      const redelivery = await request(
        `/v1/loop-items/${issue.id}`,
        {
          version: current.version,
          assignee_user_id: user.id,
          notify_assignee: true,
          redeliver: true,
        },
        cloud.authToken,
        'PATCH'
      )
      await waitForTurn(manualTurn)
      await expectPublicResults(issue, 4)
      const bindings = await request(`/v1/loop-items/${issue.id}/tasks`)
      assert.deepEqual(
        bindings.map(row => row.task_id),
        [taskId]
      )
      assert.equal(bindings[0].assignment_id, redelivery.human_task_binding.assignmentId)
      await record('manual-and-automatic-replies-after-address-change', issue, bindings)
    } finally {
      await applyProfile(profile)
    }
  }
  return {
    requiresCloudEnvironment: true,
    async prepareCloud(value) {
      cloud = value
      user = await assignmentFixtureOwner(cloud, uiTimeoutMs)
      const workspace = await request('/v1/workspaces', { name: 'Reassignment reproduction' })
      project = await request('/v1/cloud-projects', {
        workspace_id: workspace.id,
        name: 'Reassignment reproduction',
        task_provider: 'local',
      })
      other = await request('/admin/users', {
        user_name: `reassignment-member-${process.pid}`,
        password: 'reassignment-e2e-only',
        role: 'user',
        auth_source: 'password',
      })
      otherToken = (
        await request('/auth/login', {
          user_name: other.user_name,
          password: 'reassignment-e2e-only',
        })
      ).access_token
      for (const path of [
        `/v1/workspaces/${workspace.id}/members`,
        `/v1/cloud-projects/${project.id}/members`,
      ]) {
        await request(path, { user_id: other.id, role: 'Developer' })
      }
    },
    setCloudEnvironment(value) {
      environment = value
    },
    async handleHttp(req, response, url) {
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      // The same role's background chat can reach the model before the Issue turn.
      if (heldResponse && codexRequestMetadata(body)?.thread_id === heldResponse.threadId) {
        heldResponse.started = true
        await heldResponse.promise
      }
      const reply = latestModelInputText(body).includes(ADDRESS_CHANGE_PROMPT)
        ? ADDRESS_CHANGE_REPLY
        : RESULT
      const id = `reassignment-${Date.now()}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), assistantMessage(reply), responseCompleted(id)]))
      return true
    },
    async verify(control) {
      await environment.waitForConnectedAppDevice()
      const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
      const params = { projectId: String(project.id), userId: user.id, projectStore: 'cloud' }
      const personal = await rpc('runtime.stand_in.personal.get', { userId: user.id })
      const initial = standInRoleFixture(personal.executionDeviceId)
      settings = await rpc('runtime.stand_in.personal.save', {
        userId: user.id,
        settings: {
          ...personal,
          roles: [
            {
              ...initial,
              id: 'recovery-reviewer',
              name: ROLE_NAME,
              enabled: true,
              prompt: 'Handle this reassigned Issue.',
              collaboration: {
                ...initial.collaboration,
                enabled: true,
                allProjects: false,
                projects: [{ id: String(project.id), store: 'cloud' }],
                tags: [],
                policy: { automatic: false, askBeforeAct: false },
              },
            },
          ],
        },
      })
      await verifyOrphanStandInRecovery({
        cloud,
        request,
        rpc,
        project,
        user,
        settings,
        until,
        control,
        executorHome,
        resultDir,
        timeoutMs: modelResponseTimeoutMs,
      })
      await verifyStandInStartupRecovery({
        executorHome,
        request,
        rpc,
        project,
        user,
        settings,
        until,
        control,
        resultDir,
        timeoutMs: modelResponseTimeoutMs,
      })
      let issue = await request(`/v1/cloud-projects/${project.id}/loop-items`, {
        title: 'Process me, transfer away, then transfer back',
        assignee_user_id: user.id,
      })
      await control.command('click', '[data-testid="wework-notifications-button"]')
      await control.command('click', '[data-testid="wework-notifications-category-collaboration"]')
      const refresh = async () => {
        await control.command('click', '[data-testid="wework-notifications-refresh"]')
        await control.command(
          'waitFor',
          '[data-testid="wework-notifications-refresh"]:not([disabled])'
        )
      }
      await refresh()
      const inbox = await request('/v1/wework-notifications?category=collaboration')
      const notice = inbox.items.find(row => row.payload.itemId === issue.id)
      assert.ok(notice)
      assert.deepEqual(await request(`/v1/loop-items/${issue.id}/tasks`), [])
      const start = `[data-testid="notification-stand-in-start-${notice.id}"]`
      await control.command('waitFor', start)
      await control.command('click', start)
      const firstBindings = await until(
        () => request(`/v1/loop-items/${issue.id}/tasks`),
        rows => rows.length === 1,
        'Initial assignment did not start'
      )
      const firstTask = firstBindings[0].task_id
      const firstConversation = await until(
        () => rpc('runtime.tasks.get', { taskId: firstTask }),
        value => {
          assert.notEqual(value.task?.status, 'failed', JSON.stringify(value))
          return value.task?.status === 'done'
        },
        'Initial task did not finish'
      )
      assert.equal(
        firstConversation.task.runtimeHandle.origin.standInId,
        'recovery-reviewer',
        'Manual delegation used an unconfigured identity'
      )
      assert.ok(
        firstConversation.task.threadId,
        'Initial work must have a real native conversation'
      )
      // Native completion precedes the separate public-comment transaction.
      await expectPublicResults(issue, 1)
      issue = await record('first-completed', issue)
      const firstIdentity = issue.human_task_binding
      await rpc('runtime.stand_in.personal.save', {
        userId: user.id,
        settings: {
          ...settings,
          roles: settings.roles.map(role => ({
            ...role,
            collaboration: {
              ...role.collaboration,
              policy: { automatic: true, askBeforeAct: false },
            },
          })),
        },
      })
      issue = await request(`/v1/loop-items/${issue.id}`)
      issue = await request(`/v1/cloud-projects/${project.id}/loop-items/${issue.id}/assign`, {
        version: issue.version,
        assigneeType: 'user',
        assigneeId: String(other.id),
      })
      issue = await record('assigned-to-other', issue)
      issue = await request(
        `/v1/cloud-projects/${project.id}/loop-items/${issue.id}/assign`,
        {
          version: issue.version,
          assigneeType: 'user',
          assigneeId: String(user.id),
        },
        otherToken
      )
      issue = await record('assigned-back-to-me', issue)
      assert.notEqual(
        issue.human_task_binding?.assignmentId,
        firstIdentity.assignmentId,
        'Returning to the same user reused the old assignment ID'
      )
      assert.notEqual(
        issue.human_task_binding?.humanAssignmentId,
        firstIdentity.humanAssignmentId,
        'Returning to the same user reused the old stand-in identity'
      )
      await refresh()
      const secondBindings = await until(
        () => request(`/v1/loop-items/${issue.id}/tasks`),
        rows =>
          rows.length === 1 &&
          rows[0].human_assignment_id === issue.human_task_binding.humanAssignmentId,
        'Reassignment back to me did not bind the fresh grant to the existing conversation'
      )
      const secondTask = secondBindings[0].task_id
      assert.equal(secondTask, firstTask, 'Reassignment must retain the Issue conversation')
      const secondConversation = await until(
        () => rpc('runtime.tasks.get', { taskId: secondTask }),
        value => {
          assert.notEqual(value.task?.status, 'failed', JSON.stringify(value))
          return (
            value.task?.status === 'done' &&
            value.task.executionState?.latestTurnId !==
              firstConversation.task.executionState?.latestTurnId
          )
        },
        'Second task did not finish'
      )
      assert.equal(
        secondConversation.task.threadId,
        firstConversation.task.threadId,
        'Reassignment must retain native history'
      )
      assert.ok(firstConversation.task.executionState?.latestTurnId)
      assert.ok(secondConversation.task.executionState?.latestTurnId)
      await expectPublicResults(issue, 2)
      const pendingPath = `/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`
      const beforePending = await request(`/v1/loop-items/${issue.id}`)
      const pending = await request(pendingPath, {
        body: 'TOOL_GENERATED_PENDING_RESULT',
        assistant_source: {
          device_id: secondBindings[0].device_id,
          task_id: secondTask,
          requires_confirmation: true,
        },
      })
      assert.equal(pending.generation_source, 'ai')
      assert.equal(pending.publication_source, 'ai')
      assert.equal(pending.confirmation_state, 'pending')
      const observerPending = (await request(pendingPath, undefined, otherToken)).find(
        row => row.id === pending.id
      )
      assert.equal(observerPending?.generation_source, 'ai')
      assert.equal(observerPending?.confirmation_state, 'pending')
      assert.equal((await request(`/v1/loop-items/${issue.id}`)).status, beforePending.status)
      const manual = await rpc('runtime.stand_in.run', { ...params, issueId: issue.id })
      assert.equal(
        manual.taskId,
        secondTask,
        'Manual delegation must resolve the second assignment'
      )
      await record('second-completed-and-manual-resolved', issue)

      // Explicit redelivery to the current owner must trigger one new native turn automatically.
      const beforeRedelivery = await request(`/v1/loop-items/${issue.id}`)
      const secondIdentity = beforeRedelivery.human_task_binding
      issue = await request(
        `/v1/loop-items/${issue.id}`,
        {
          version: beforeRedelivery.version,
          assignee_user_id: user.id,
          notify_assignee: true,
          redeliver: true,
        },
        cloud.authToken,
        'PATCH'
      )
      const thirdIdentity = issue.human_task_binding
      assert.equal(issue.id, beforeRedelivery.id)
      assert.equal(issue.assignee_user_id, beforeRedelivery.assignee_user_id)
      assert.ok(thirdIdentity?.assignmentId && thirdIdentity.humanAssignmentId)
      assert.notEqual(thirdIdentity.assignmentId, secondIdentity.assignmentId)
      assert.notEqual(thirdIdentity.humanAssignmentId, secondIdentity.humanAssignmentId)
      await record('explicitly-redelivered', issue)
      await refresh()
      const thirdBindings = await until(
        () => request(`/v1/loop-items/${issue.id}/tasks`),
        rows =>
          rows.length === 1 && rows[0].human_assignment_id === thirdIdentity.humanAssignmentId,
        'Explicit redelivery did not bind the new grant to the existing assistant conversation'
      )
      assert.equal(thirdBindings[0].task_id, secondTask)
      assert.equal(thirdBindings[0].assignment_id, thirdIdentity.assignmentId)
      const thirdConversation = await until(
        () => rpc('runtime.tasks.get', { taskId: secondTask }),
        value => {
          assert.notEqual(value.task?.status, 'failed', JSON.stringify(value))
          const turnId = value.task?.executionState?.latestTurnId
          return (
            value.task?.status === 'done' &&
            Boolean(turnId) &&
            turnId !== secondConversation.task.executionState.latestTurnId
          )
        },
        'Explicit redelivery did not complete a new native turn'
      )
      assert.equal(thirdConversation.task.threadId, secondConversation.task.threadId)
      assert.equal(thirdConversation.task.runtimeHandle.origin.standInId, 'recovery-reviewer')
      assert.equal(thirdConversation.task.runtimeHandle.origin.trigger, 'assignment')
      assert.equal(
        thirdConversation.task.runtimeHandle.origin.assignmentId,
        thirdIdentity.assignmentId
      )
      assert.equal(
        thirdConversation.task.runtimeHandle.origin.humanAssignmentId,
        thirdIdentity.humanAssignmentId
      )
      await expectPublicResults(issue, 3)
      await until(
        () => request(`/v1/loop-items/${issue.id}/assignments`),
        value =>
          value.items.some(
            row => row.id === thirdIdentity.assignmentId && row.stand_in_received_at
          ),
        'Explicit redelivery did not acknowledge the new assignment receipt'
      )
      await record('redelivered-and-completed', issue)
      await verifyRepliesAfterAddressChange(
        control,
        rpc,
        issue,
        thirdBindings[0],
        thirdConversation.task
      )

      await verifyBusyRedelivery(issue, secondTask, thirdConversation.task.threadId, rpc)
      await verifyExplicitOwnerAssignment()
      await verifyRoundStandInAssignment({
        cloud,
        request,
        rpc,
        project,
        user,
        until,
        record,
      })
      await verifyStandInWorkspaceRecovery({
        request,
        rpc,
        project,
        user,
        until,
        control,
        resultDir,
      })
      console.log(
        '[stand-in-assignment-recovery] PASS: same Issue processed after transfer back and explicit redelivery'
      )
    },
    diagnostics() {
      return { projectId: project?.id, evidence }
    },
  }
}
