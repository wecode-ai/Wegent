import assert from 'node:assert/strict'
import { waitForSelectorGone } from './harness-app-tabs.mjs'
import { openIssueLinkedTasks } from './issue-linked-tasks.mjs'
import { requestExecutor } from './executor-rpc.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'

/** Reuse the checkpoint's real Issue and completed personal task. */
export async function verifyIssuePersonalTaskPrivacy({
  control,
  request,
  requestJson,
  backendUrl,
  executionTargetId,
  projectId,
  issueId,
  taskId,
  uiTimeoutMs,
}) {
  const userName = `desktop-task-privacy-${process.pid}`
  const password = `isolated-task-privacy-${process.pid}`
  const member = await request('/api/admin/users', {
    method: 'POST',
    body: JSON.stringify({ user_name: userName, password, role: 'user', auth_source: 'password' }),
  })
  await request(`/api/v1/cloud-projects/${projectId}/members`, {
    method: 'POST',
    body: JSON.stringify({ user_id: member.id, role: 'Developer' }),
  })
  const login = await requestJson(null, '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ user_name: userName, password }),
  })
  assert.ok(login.access_token)
  const foreign = await requestJson(login.access_token, `/api/v1/loop-items/${issueId}/tasks`, {
    method: 'POST',
    body: JSON.stringify({
      deviceId: 'privacy-device',
      taskId: 'privacy-task',
      taskTitle: 'Private member task',
    }),
  })
  const own = await request(`/api/v1/loop-items/${issueId}/tasks`)
  assert.ok(!own.some(binding => String(binding.task_user_id) === String(member.id)))
  const binding = own.find(candidate => candidate.task_id === taskId)
  assert.ok(binding, 'The checkpoint must supply its completed personal task')
  const address = { deviceId: binding.device_id, taskId: binding.task_id }
  const transcriptRequest = {
    ...address,
    projectSession: { projectId: String(projectId), issueId },
  }
  await request('/api/runtime-work/transcript', {
    method: 'POST',
    body: JSON.stringify(transcriptRequest),
  })
  const memberBindings = await requestJson(
    login.access_token,
    `/api/v1/loop-items/${issueId}/tasks`
  )
  assert.deepEqual(
    memberBindings.map(binding => String(binding.task_user_id)),
    [String(member.id)]
  )
  const snapshot = await request(`/api/v1/cloud-projects/${projectId}/board-snapshot`)
  assert.ok(!snapshot.task_bindings.some(binding => String(binding.id) === String(foreign.id)))
  const denied = await fetch(`${backendUrl}/api/runtime-work/transcript`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${login.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(transcriptRequest),
  })
  assert.equal(
    denied.status,
    404,
    'Issue membership must not authorize another users personal transcript'
  )
  await control.command('openWeworkScheme', 'body', {
    value: `wework://boards/${projectId}/issues/${issueId}`,
  })
  await control.command('waitFor', `${CONTENT} [data-testid="cloud-todo-detail"]`)
  await openIssueLinkedTasks(control)
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        `${CONTENT} [data-testid="cloud-todo-open-task-conversation-${foreign.id}"]`
      )
    ),
    0
  )

  const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
  const openTask = `${CONTENT} [data-testid="cloud-todo-open-task-conversation-${binding.id}"]`
  assert.equal((await rpc('runtime.tasks.archive', address)).accepted, true)
  try {
    assert.equal((await rpc('runtime.tasks.get', address)).code, 'task_archived')
    await control.command('scrollIntoView', openTask)
    await control.command('click', openTask)
    await control.command('waitFor', '[data-testid="transient-notice"]', {
      text: '该任务已归档，请先在归档任务中恢复后再查看。',
    })
    assert.equal(
      Number(await control.command('getElementCount', `${CONTENT} [data-testid="ai-chat-modal"]`)),
      0
    )
  } finally {
    assert.equal((await rpc('runtime.archived_conversations.unarchive', address)).accepted, true)
  }
  assert.equal((await rpc('runtime.tasks.get', address)).success, true)
  await control.command('click', openTask)
  await control.command('waitFor', `${CONTENT} [data-testid="ai-chat-modal"]`)
  await verifyPersonalRuntimeReferences(
    control,
    request,
    path => requestJson(login.access_token, path),
    projectId,
    executionTargetId
  )
}

// Reuse the checkpoint's accounts and registered App. Keep all writes in the
// isolated project after its last task so defaults cannot affect dispatch.
async function verifyPersonalRuntimeReferences(
  control,
  request,
  otherRequest,
  projectId,
  executionTargetId
) {
  const profiles = '/api/v1/runtime-profiles'
  const catalog = '/api/v1/runtime-profile-projects'
  const resources = await request('/api/v1/resources')
  const app = resources.execution_environments.find(
    device => device.device_key === executionTargetId && device.status === 'online'
  )
  assert.ok(app, 'Missing registered desktop execution target')
  const create = () =>
    request(profiles, {
      method: 'POST',
      body: JSON.stringify({
        name: 'Shared name',
        executionEnvironment: 'local',
        executionDeviceId: app.device_key,
        model: 'example',
      }),
    })
  const first = await create()
  const second = await create()
  assert.notEqual(first.id, second.id)
  const listed = await request(profiles)
  for (const { id } of [first, second]) {
    const row = listed.find(profile => profile.id === id)
    assert.equal(row.executionDeviceId, app.device_key)
    assert.equal(row.deviceStatus, 'online')
    assert.equal(row.lastUsedAt, null)
  }
  await request(`/api/v1/cloud-projects/${projectId}/runtime-default`, {
    method: 'PUT',
    body: JSON.stringify({ runtimeProfileId: first.id }),
  })
  const readDefault = async read =>
    (await read(catalog)).find(project => project.id === String(projectId)).runtimeProfileId
  assert.equal(await readDefault(request), first.id)
  assert.equal(await readDefault(otherRequest), null)
  assert.ok(!(await otherRequest(profiles)).some(profile => profile.id === first.id))
  const remove = (id, version) =>
    request(`${profiles}/${id}?version=${version}`, { method: 'DELETE' })
  await assert.rejects(remove(first.id, first.version), /HTTP 409/)
  await assert.rejects(remove(second.id, second.version + 1), /HTTP 409/)
  await confirmRuntimeDeletion(control, request, first.id, second.id)
  const remaining = await request(profiles)
  assert.ok(remaining.some(profile => profile.id === first.id))
  assert.ok(!remaining.some(profile => profile.id === second.id))
}

async function confirmRuntimeDeletion(control, request, kept, removed) {
  const selector = testId => `[data-testid="${testId}"]`
  const click = testId => control.command('clickWhenEnabled', selector(testId), { timeoutMs: 5000 })
  const row = id => selector(`runtime-profile-${id}`)
  const open = async () => {
    await click(`runtime-profile-delete-${removed}`)
    const dialog = '[role="alertdialog"]'
    await control.command('waitFor', dialog, { timeoutMs: 3000 })
    const text = await control.command('getText', dialog)
    assert.ok(text.includes(removed.slice(-6)), 'Confirmation must identify the selected Runtime')
  }
  await click('ai-chat-modal-close')
  await click('cloud-todo-detail-close')
  await click('workbench-settings-button')
  await click('settings-nav-runtimes')
  await control.command('waitFor', row(kept), { timeoutMs: 8000 })
  await open()
  await click('runtime-profile-confirm-delete-cancel-button')
  await waitForSelectorGone(control, '[role="alertdialog"]', 3000)
  const afterCancel = await request('/api/v1/runtime-profiles')
  for (const id of [kept, removed]) assert.ok(afterCancel.some(item => item.id === id))
  await open()
  await click('runtime-profile-confirm-delete')
  await waitForSelectorGone(control, row(removed), 5000)
  assert.equal(Number(await control.command('getElementCount', row(kept))), 1)
}
