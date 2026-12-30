import assert from 'node:assert/strict'
import { delimiter, join } from 'node:path'
import { commandOutputAsync, fetchJson, repoDir } from './shared.mjs'
import { waitForValue } from './wait.mjs'

const endpoint = '/api/v1/feedback'
const selector = id => `[data-testid="task-feedback-${id}"]`

async function seedBoard(cloud) {
  const owner = await fetchJson(`${cloud.backendUrl}/api/users/me`, {
    headers: { Authorization: `Bearer ${cloud.authToken}` },
  })
  const backend = join(repoDir, 'backend')
  await commandOutputAsync(
    'uv',
    [
      'run',
      '--no-sync',
      'python',
      join(repoDir, 'wework/e2e/desktop/fixtures/feedback-board.py'),
      String(owner.id),
    ],
    { cwd: backend, env: { ...cloud.backendEnv, PYTHONPATH: [backend, repoDir].join(delimiter) } }
  )
}

async function reviewFeedback(control, projectId) {
  await control.command('clickWhenEnabled', '[data-testid="topnav-feedback-button"]')
  await control.command('clickWhenEnabled', selector('manual-button'))
  await control.command('waitFor', selector('destination'), { text: projectId })
  await control.command('fill', selector('note'), {
    value: 'Recover the original feedback attachment',
  })
  // Keep the real ZIP small and independent of the runner's log history.
  await control.command('clickWhenEnabled', selector('group-standard-checkbox'))
  await control.command('clickWhenEnabled', selector('export-button'))
  await control.command('waitFor', selector('preview-list'), { visible: true })
}

async function assertFeedbackAutomation(cloud, projectId, expected, cursor) {
  const read = () =>
    cloud.queryDatabase(
      `SELECT resource_type, task_id, status FROM loop_items
      WHERE cloud_project_id = %s AND (resource_type = 'automation_run'
        OR (resource_type = 'incoming_event' AND title = 'task.created'))`,
      [projectId]
    )
  const rows = expected
    ? await waitForValue(
        read,
        values =>
          values.some(row => row.resource_type === 'automation_run' && row.status === 'succeeded'),
        'Feedback retry did not dispatch the original Issue',
        5000
      )
    : await read()
  const runs = rows.filter(row => row.resource_type === 'automation_run')
  assert.equal(rows.length - runs.length, expected, 'Unexpected feedback creation event count')
  assert.equal(runs.length, expected, 'Unexpected feedback dispatch count')
  const headers = { Authorization: `Bearer ${cloud.authToken}` }
  const { events } = await fetchJson(
    `${cloud.backendUrl}/api/v1/stand-in-issue-events?after=${cursor}`,
    { headers }
  )
  const assignments = events
    .map(event => event.payload)
    .filter(payload => payload.projectId === String(projectId) && payload.assignmentId)
  assert.equal(assignments.length, expected, 'Unexpected feedback assignment wakeups')
  if (!expected) return
  assert.equal(runs[0].task_id, 'FEEDBACK-1')
  assert.equal(assignments[0].itemId, 'FEEDBACK-1')
  const issue = await fetchJson(`${cloud.backendUrl}/api/v1/loop-items/FEEDBACK-1`, { headers })
  assert.equal(issue.human_task_binding?.assignmentId, assignments[0].assignmentId)
}

async function assertPersistedFeedback(cloud, control, projectId) {
  const rows = await cloud.queryDatabase(
    `SELECT t.id AS item_id, JSON_UNQUOTE(JSON_EXTRACT(t.metadata, '$.feedback_report_id')) AS report_id,
            a.display_name AS filename, a.size_bytes AS bytes
       FROM loop_items t LEFT JOIN loop_items a
         ON a.loop_item_id = t.id AND a.resource_type = 'attachment'
      WHERE t.cloud_project_id = %s AND t.resource_type = 'task'`,
    [projectId]
  )
  assert.equal(rows.length, 1, 'Retry must leave exactly one issue and one attachment')
  const row = rows[0]
  assert.equal(row.filename, `wework-feedback-${row.report_id}.zip`)
  assert.ok(Number(row.bytes) > 0, 'The original ZIP was not persisted')
  const submitted = await control.command('getText', selector('submitted'))
  assert.ok(submitted.includes(row.item_id) && submitted.includes(row.report_id))
}

// Only interrupt loopback transport. Both POSTs reach the real Backend and both
// acknowledgements are lost after commit. A receipt lookup must never upload.
export async function verifyFeedbackRecovery(control, cloud, api, storage) {
  const projectId = cloud.backendEnv.WEWORK_FEEDBACK_PROJECT_ID
  await seedBoard(cloud)
  await reviewFeedback(control, projectId)
  const { cursor } = await fetchJson(`${cloud.backendUrl}/api/v1/stand-in-issue-events`, {
    headers: { Authorization: `Bearer ${cloud.authToken}` },
  })
  const writes = []
  const lookups = []
  const uploads = []
  const submit = selector('submit-button')
  const advance = async state => {
    await control.command('clickWhenEnabled', submit)
    await control.command('waitFor', `${submit}[data-outcome="${state}"]`, { enabled: true })
  }
  const previousApi = api.rule
  const previousStorage = storage.rule
  try {
    api.rule = entry => {
      if (entry.path !== endpoint || entry.method !== 'POST') return null
      if (!entry.unscoped) {
        lookups.push(entry)
        return null
      }
      writes.push(entry)
      return 'drop-before-headers'
    }
    storage.rule = entry => {
      if (entry.method !== 'PUT' || !entry.path.includes('/loop-items/')) return null
      uploads.push(entry)
      return writes.length === 1 ? 'disconnect' : null
    }
    await advance('unknown')
    assert.ok(writes[0]?.committedResponseDropped && uploads[0]?.fault === 'disconnect')
    await advance('partial')
    await assertFeedbackAutomation(cloud, projectId, 0, cursor)
    assert.equal(writes.length, 1)
    assert.equal(lookups.length, 1)
    await advance('unknown')
    assert.ok(writes[1]?.committedResponseDropped)
    await control.command('clickWhenEnabled', submit)
    await control.command('waitFor', selector('submitted'), { visible: true })
    assert.equal(writes.length, 2)
    assert.equal(lookups.length, 2)
    assert.equal(uploads.filter(entry => entry.status === 200).length, 1)
    await assertPersistedFeedback(cloud, control, projectId)
    await assertFeedbackAutomation(cloud, projectId, 1, cursor)
    await control.command('clickWhenEnabled', selector('close-button'))
    await control.command('waitFor', selector('dialog-overlay'), { visible: false })
  } finally {
    api.rule = previousApi
    storage.rule = previousStorage
  }
}
