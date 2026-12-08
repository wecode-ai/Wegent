import assert from 'node:assert/strict'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const scoped = selector => `${CONTENT} ${selector}`

export async function openIssueLinkedTasks(control, scope = scoped) {
  await openIssueSection(control, scope('[data-testid="cloud-todo-toggle-tasks"]'))
}

export async function openIssueSection(control, toggle) {
  await control.command('waitFor', toggle, { timeoutMs: 10_000 })
  if ((await control.command('getAttribute', toggle, { value: 'aria-expanded' })) === 'false') {
    await control.command('scrollIntoView', toggle)
    await control.command('clickWhenEnabled', toggle, { timeoutMs: 10_000 })
  }
  await control.command('waitFor', `${toggle}[aria-expanded="true"]`, { timeoutMs: 10_000 })
}

/** The existing checkpoint supplies a real completed session and its delivery. */
export async function verifyLinkedTasksScrolling(control, { request, projectId, issueId }) {
  for (let index = 0; index < 9; index += 1) {
    await request(`/api/v1/loop-items/${issueId}/tasks`, {
      method: 'POST',
      body: JSON.stringify({
        deviceId: 'archived-history-device',
        taskId: `${issueId}-history-${index}`,
        taskTitle: `Historical task ${index + 1}`,
      }),
    })
  }
  await control.command('openWeworkScheme', 'body', {
    value: `wework://boards/${projectId}/issues/${issueId}`,
  })
  const section = scoped('[data-testid="cloud-todo-tasks"]')
  const list = `${section} [data-testid="cloud-todo-task-list"]`
  const delivery = scoped('[data-testid="todo-detail-deliveries"]')
  const rows = `${list} > button[data-testid^="cloud-todo-open-task-conversation-"]`
  const countRows = async () => Number(await control.command('getElementCount', rows))
  const metrics = async selector =>
    JSON.parse(await control.command('getElementMetrics', selector))[0]

  await control.command('waitFor', `${section} [data-testid="cloud-todo-execution-task-count"]`, {
    text: '10',
  })
  assert.equal(await countRows(), 0, 'Linked tasks must start collapsed')
  await control.command('waitFor', delivery)
  await openIssueLinkedTasks(control)
  assert.equal(await countRows(), 2, 'The opened section must start with a task preview')
  const showAll = `${section} [data-testid="cloud-todo-toggle-tasks-show-all"]`
  await openIssueSection(control, showAll)
  assert.equal(await countRows(), 10, 'Expand must reveal the full linked task list')
  const before = await metrics(list)
  assert.ok(before.clientHeight > 0 && before.clientHeight <= 320)
  assert.ok(before.scrollHeight > before.clientHeight, 'Task rows must not shrink to fit')

  await control.command('scrollToBottomAsUser', list)
  const after = await metrics(list)
  const last = (JSON.parse(await control.command('getElementMetrics', rows))).at(-1)
  assert.ok(after.scrollTop > 0, 'The linked task list must scroll')
  assert.equal(after.clientHeight, before.clientHeight)
  assert.ok(last.top >= after.top - 1 && last.bottom <= after.bottom + 1)
  await control.command('clickWhenEnabled', showAll)
  assert.equal(await countRows(), 2)
  assert.equal((await metrics(list)).scrollTop, 0)
  await control.command('waitFor', delivery)
  await openIssueSection(control, showAll)
  assert.equal((await metrics(list)).scrollTop, 0, 'Reopening starts at the top')
}
