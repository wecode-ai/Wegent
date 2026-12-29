// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { createAssignmentBatch } from './collaboration-batch-tools.mjs'

const user = id => ({ assignee_type: 'user', assignee_id: String(id) })

function invalidEntries(id) {
  const pair = user(id)
  return [
    { item: { assignee_type: 'user' } },
    { item: { assignee_id: String(id) } },
    { item: { ...pair, assignee_user_id: id } },
    { item: { assignee: { type: 'user', id: String(id) } } },
    { ...pair, item: {} },
    { item: user('') },
    { item: user('not-a-number') },
    { item: user(0) },
    { item: { assignee_user_id: 0 } },
  ].map(({ item, ...outer }, index) => ({
    ...outer,
    item: { title: `invalid-assignment-${process.pid}-${index}`, ...item },
  }))
}

// Snapshot both transports after replay using one MySQL helper process.
async function readCreationRows(cloud, space, issues, invalid) {
  const ids = issues.map(issue => issue.id)
  const titles = [...issues.map(issue => issue.title), ...invalid.map(entry => entry.item.title)]
  const placeholders = values => values.map(() => '%s').join(',')
  return cloud.executeDatabaseTransaction([
    {
      sql: `SELECT id, title, assignee_user_id FROM loop_items
            WHERE cloud_project_id = %s AND resource_type = 'task'
              AND title IN (${placeholders(titles)})`,
      params: [space.space_id, ...titles],
    },
    {
      sql: `SELECT id, loop_item_id, metadata->>'$.target_id' AS recipient,
                   metadata->>'$.trigger' AS assignment_trigger
            FROM loop_items WHERE resource_type = 'comment'
              AND loop_item_id IN (${placeholders(ids)}) AND metadata->>'$.event_type' = 'assignment'`,
      params: ids,
    },
    {
      sql: `SELECT user_id, metadata->>'$.itemId' AS issue_id, metadata->>'$.assignmentId' AS assignment_id
            FROM loop_items WHERE resource_type = 'stand_in_issue_event'
              AND metadata->>'$.itemId' IN (${placeholders(ids)})`,
      params: ids,
    },
    {
      sql: `SELECT user_id, payload->>'$.itemId' AS issue_id, payload->>'$.assignmentId' AS assignment_id
            FROM wework_notifications WHERE kind = 'issue_dispatch_assignment'
              AND payload->>'$.itemId' IN (${placeholders(ids)})`,
      params: ids,
    },
  ])
}

async function verifyAssignment({ call, space, issue, rows }) {
  const [tasks, assignments, events, notices] = rows
  const { id, title, assignee, token, key, notify } = issue
  const task = tasks.find(row => row.id === id)
  assert.equal(task?.title, title)
  assert.equal(task.assignee_user_id, assignee, title)
  const matching = assignments.filter(row => row.loop_item_id === id)
  assert.equal(matching.length, 1, title)
  const [assignment] = matching
  assert.equal(assignment.recipient, String(assignee), title)
  assert.equal(assignment.assignment_trigger, key === 'implicit' ? 'default' : 'manual', title)

  // The binding is visible only to the assigned user, even when notices are muted.
  const detail = await call('get_board_item', { space_id: space.space_id, item_id: id }, token)
  assert.equal(detail.assignee_user_id, assignee, title)
  if (key === 'implicit') {
    assert.equal(detail.human_task_binding, null, title)
  } else {
    assert.equal(detail.human_task_binding?.assignmentId, assignment.id, title)
    assert.ok(detail.human_task_binding.humanAssignmentId, title)
  }
  const expected = notify ? [{ user_id: assignee, issue_id: id, assignment_id: assignment.id }] : []
  assert.deepEqual(
    events.filter(row => row.issue_id === id),
    expected,
    `${title} dispatch`
  )
  assert.deepEqual(
    notices.filter(row => row.issue_id === id),
    expected,
    `${title} notification`
  )
}

export async function verifyIssueCreationAssignments({
  cloud,
  space,
  owner,
  recipient,
  recipientToken,
  call,
  denied,
}) {
  const other = { assignee: recipient.id, token: recipientToken }
  const cases = [
    {
      key: 'self',
      fields: { ...user(owner.id), notify_assignee: true },
      assignee: owner.id,
      notify: true,
    },
    { key: 'other', fields: user(recipient.id), ...other, notify: true },
    { key: 'implicit', fields: {}, assignee: owner.id, notify: false },
    {
      key: 'silent',
      fields: { ...user(recipient.id), notify_assignee: false },
      ...other,
      notify: false,
    },
  ]
  const invalid = invalidEntries(recipient.id)
  const issues = []
  for (const entry of cases) {
    const title = `single-assignment-${process.pid}-${entry.key}`
    const created = await call('create_board_item', {
      space_id: space.space_id,
      item: { title, ...entry.fields },
    })
    assert.ok(created.id, title)
    issues.push({ ...entry, title, id: created.id })
  }
  for (const entry of invalid) {
    await denied('create_board_item', { space_id: space.space_id, ...entry }, cloud.authToken)
  }
  const batch = await createAssignmentBatch({
    space,
    call,
    denied,
    cases,
    invalid,
    ownerToken: cloud.authToken,
  })
  issues.push(...batch.map((issue, index) => ({ ...cases[index], ...issue })))
  const rows = await readCreationRows(cloud, space, issues, invalid)
  assert.equal(rows[0].length, issues.length, 'Invalid input or replay persisted extra Issues')
  for (const issue of issues) await verifyAssignment({ call, space, issue, rows })
}
