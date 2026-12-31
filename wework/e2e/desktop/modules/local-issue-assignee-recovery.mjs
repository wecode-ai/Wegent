import assert from 'node:assert/strict'

import { selectNativeRunner } from './local-template-runner.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { selectWorkspaceIssueAgent, waitForValue } from './workspace-agent-setup.mjs'

/** Cancel real runtime selection after binding, then retry the same Issue and resource. */
export async function verifyLocalIssueAssigneeRecovery(
  control,
  { contentSelector, project, source, mode, marker, completion, timeoutMs, executionTimeoutMs }
) {
  const scoped = selector => `${contentSelector} ${selector}`
  const rpc = (method, params) => requestExecutor(control, method, params, timeoutMs)
  assert.equal(source.execution_policy?.mode, 'fixed', 'Recovery needs a configured runner')
  assert.equal(source.model_policy?.mode, 'fixed', 'Recovery needs a configured model')
  const name = `${source.name}-retry-${mode}`
  const title = `本地负责人失败恢复-${mode}-${process.pid}`
  const resource = await rpc('chat_agents.create', {
    project_id: 'default-work-items',
    agent: {
      name,
      display_name: title,
      namespace: source.namespace,
      runtime: source.runtime,
      // An explicit pool requires a model choice even when the local device has a default.
      execution_policy: { mode: 'project_pool' },
      model_policy: { mode: 'user_select' },
      system_prompt: marker,
      execution_environment: source.execution_environment,
      execution_mode: source.execution_mode,
      execution_device_id: source.execution_device_id,
      created_by_user_id: source.created_by_user_id,
    },
  })
  const bindings = async () =>
    (await rpc('chat_agents.list', { project_id: project.id })).filter(
      candidate => candidate.name === name && candidate.namespace === source.namespace
    )
  assert.equal((await bindings()).length, 0, 'The recovery source must start unbound')
  await control.command('click', scoped('[data-testid="cloud-todo-detail-close"]'))
  await control.command('click', scoped('[data-testid="collaboration-issue-create"]'))
  await control.command('fill', scoped('[data-testid="cloud-todo-title"]'), { value: title })
  await control.command('fill', scoped('[data-testid="cloud-todo-detail-description"]'), {
    value: marker,
  })
  const create = mode === 'create'
  if (!create) {
    await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-create-confirm"]'))
    await control.command('waitFor', scoped('[data-testid="cloud-todo-detail"]'), { text: title })
  }
  const trigger = scoped(
    `[data-testid="${create ? 'cloud-todo-create-assignee' : 'cloud-todo-detail-assignee'}"]`
  )
  const originalAssignee = await control.command('getAttribute', trigger, { value: 'data-value' })
  await selectWorkspaceIssueAgent(control, trigger, resource.id, timeoutMs, mode)
  const confirm = scoped('[data-testid="cloud-todo-create-confirm"]')
  if (create) await control.command('clickWhenEnabled', confirm)
  else
    assert.equal(
      Number(await control.command('getElementCount', scoped('[data-testid="cloud-todo-save"]'))),
      0,
      'Assignment must persist directly without a separate Save action'
    )
  await control.command('waitFor', '[data-testid="runner-selection-dialog"]', { timeoutMs })
  const createdBindings = await bindings()
  assert.equal(
    createdBindings.length,
    1,
    'Assignment must bind before requesting runtime selection'
  )
  const binding = createdBindings[0]
  assert.equal(binding.id, resource.id, 'The project binding must reference the workspace Team')
  assert.deepEqual(binding.execution_policy, { mode: 'project_pool' })
  assert.deepEqual(binding.model_policy, { mode: 'user_select' })
  await control.command('click', '[data-testid="runner-selection-cancel"]')
  const error = scoped('[data-testid="cloud-todo-save-error"]')
  const cancelled = scoped('[data-testid="issue-assignment-cancelled"]')
  await control.command('waitFor', create ? error : cancelled, {
    text: create
      ? '任务已创建，已取消指派。重新提交可继续指派同一任务。'
      : '已取消本次指派，未更改负责人。',
    timeoutMs,
  })
  if (!create) {
    assert.equal(Number(await control.command('getElementCount', error)), 0)
    assert.equal(
      Number(
        await control.command('getElementCount', scoped('[data-testid="cloud-todo-field-retry"]'))
      ),
      0,
      'Cancelled assignment must not be queued for retry'
    )
  }
  const issue = (await rpc('todos.list', { project_id: project.id })).find(
    candidate => candidate.title === title
  )
  assert.ok(issue, 'The recovery Issue was not persisted')
  const readIssue = () => rpc('todos.get', { project_id: project.id, task_id: issue.id })
  const runs = async () =>
    (await rpc('executions.list', { project_id: project.id, include_terminal: true })).filter(
      candidate => candidate.loop_item_id === issue.id
    )
  assert.equal((await readIssue()).assignee_agent_id ?? null, null)
  assert.equal((await runs()).length, 0, 'Cancelled selection started an execution')
  assert.equal(
    await control.command('getAttribute', trigger, { value: 'data-value' }),
    create ? `resource:${resource.id}` : originalAssignee,
    'Cancellation must preserve the create draft or restore the saved assignee on edit'
  )

  // Retry the existing binding with a native model choice on create and a fixed runner on edit.
  const policy = create
    ? { execution_policy: { mode: 'user_select' }, model_policy: { mode: 'user_select' } }
    : { execution_policy: source.execution_policy, model_policy: source.model_policy }
  const configured = await rpc('chat_agents.update', {
    project_id: resource.project_id,
    agent_id: resource.id,
    agent: {
      version: resource.version,
      ...policy,
    },
  })
  assert.deepEqual(configured.execution_policy, policy.execution_policy)
  assert.deepEqual(configured.model_policy, policy.model_policy)
  if (create) {
    await control.command('clickWhenEnabled', confirm)
    await selectNativeRunner(control, timeoutMs)
    await control.command('waitFor', confirm, { visible: false, timeoutMs })
  } else {
    await control.command('click', trigger)
    await control.command(
      'clickWhenEnabled',
      `[data-testid="cloud-todo-detail-assignee-option-resource:${resource.id}"]`,
      { timeoutMs }
    )
    await control.command('waitFor', cancelled, { visible: false, timeoutMs })
  }
  await control.command('waitFor', scoped('[data-testid="cloud-task-activity-list"]'), {
    text: completion,
    timeoutMs: executionTimeoutMs,
  })
  const persisted = await waitForValue(
    readIssue,
    item => item.status === 'in_review',
    'The recovered assignment did not complete',
    executionTimeoutMs
  )
  assert.equal(persisted.id, issue.id)
  assert.equal(persisted.assignee_agent_id, binding.id, 'Retry persisted the workspace resource ID')
  assert.deepEqual(
    (await bindings()).map(candidate => candidate.id),
    [binding.id]
  )
  assert.equal(
    (await rpc('todos.list', { project_id: project.id })).filter(
      candidate => candidate.title === title
    ).length,
    1,
    'Retry created a duplicate Issue'
  )
  const completed = await runs()
  assert.equal(completed.length, 1, 'Retry duplicated the real execution')
  assert.equal(completed[0].agent_id, binding.id)
  assert.equal(completed[0].status, 'completed')
  assert.ok(
    completed[0].runtime_task_id,
    'The recovered assignment did not use a real runtime task'
  )
  await control.command(
    'waitFor',
    scoped(`[data-testid="cloud-todo-detail-assignee"][data-value="agent:${binding.id}"]`),
    { timeoutMs }
  )
}
