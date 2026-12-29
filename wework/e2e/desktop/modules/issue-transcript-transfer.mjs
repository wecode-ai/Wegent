import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gunzipSync } from 'node:zlib'
import { readRuntimeTranscript } from '../../../../packages/chat-core/src/runtime-transcript-transport.ts'
import { requestExecutor } from './executor-rpc.mjs'
import { waitForSnapshot } from './conversation-layout.mjs'
import { reloadMainWindow } from './workspace-flows.mjs'
import { openIssueLinkedTasks } from './issue-linked-tasks.mjs'

const RESTORED = 'ISSUE_LARGE_TRANSCRIPT_RESTORED'
const RECOVERED = 'ISSUE_LARGE_TRANSCRIPT_RETRY_RECOVERED'
const OUTPUT = Array.from({ length: 56_000 }, (_, index) =>
  createHash('sha256').update(String(index)).digest('hex')
).join('\n')

function seedLargeOutput(sqliteHome, threadId, workspacePath) {
  const database = new DatabaseSync(join(sqliteHome, 'thread_history_1.sqlite'))
  try {
    database.exec('PRAGMA busy_timeout = 10000')
    const rows = database
      .prepare(
        `SELECT item_id, turn_id, rollout_ordinal, item_json
      FROM thread_items WHERE thread_id = ? ORDER BY rollout_ordinal`
      )
      .all(threadId)
    const assistant = rows.findLast(row => JSON.parse(row.item_json).type === 'agentMessage')
    assert.ok(assistant, 'The real Issue session must have a persisted assistant message')
    const turnId = 'issue-large-history-turn'
    const ordinal = Number(rows.at(-1).rollout_ordinal) + 1
    const timestamp = Date.now()
    const tool = {
      type: 'commandExecution',
      id: 'issue-large-history-tool',
      command: 'history-fixture',
      cwd: workspacePath,
      status: 'completed',
      commandActions: [],
      aggregatedOutput: OUTPUT,
      exitCode: 0,
      durationMs: 0,
      source: 'agent',
      pluginId: null,
      scriptPath: null,
      processId: null,
    }
    database.exec('BEGIN IMMEDIATE')
    database
      .prepare(
        `INSERT INTO thread_turns
      (thread_id, turn_id, rollout_ordinal, status, started_at, completed_at,
       first_user_item_id, final_agent_item_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        threadId,
        turnId,
        ordinal,
        'completed',
        Math.floor(timestamp / 1000),
        Math.floor(timestamp / 1000) + 1,
        `${turnId}-user`,
        `${turnId}-assistant`
      )
    const insert = database.prepare(`INSERT INTO thread_items
      (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
    const items = [
      {
        type: 'userMessage',
        id: `${turnId}-user`,
        content: [{ type: 'text', text: 'Read large history', text_elements: [] }],
      },
      tool,
      { ...JSON.parse(assistant.item_json), id: `${turnId}-assistant`, text: RESTORED },
    ]
    items.forEach((item, index) =>
      insert.run(
        threadId,
        turnId,
        item.id,
        ordinal + index + 1,
        timestamp + index,
        JSON.stringify(item),
        item.type
      )
    )
    database.exec('COMMIT')
  } finally {
    database.close()
  }
}

function updateFixtureReply(sqliteHome, threadId) {
  const database = new DatabaseSync(join(sqliteHome, 'thread_history_1.sqlite'))
  try {
    database.exec('PRAGMA busy_timeout = 10000')
    const itemId = 'issue-large-history-turn-assistant'
    const row = database
      .prepare('SELECT item_json FROM thread_items WHERE thread_id = ? AND item_id = ?')
      .get(threadId, itemId)
    assert.ok(row, 'The large history reply must exist before testing recovery')
    database
      .prepare('UPDATE thread_items SET item_json = ? WHERE thread_id = ? AND item_id = ?')
      .run(JSON.stringify({ ...JSON.parse(row.item_json), text: RECOVERED }), threadId, itemId)
  } finally {
    database.close()
  }
}

export async function findTranscriptItemPage(query, request, itemId, inspectPage) {
  let pageQuery = { ...query }
  const visited = new Set([pageQuery.beforeCursor])
  for (;;) {
    let totalBytes
    const transcript = await readRuntimeTranscript(pageQuery, async params => {
      const packet = await request(params)
      totalBytes ??= packet.transfer?.totalBytes
      return packet
    })
    assert.ok(Array.isArray(transcript.turns), 'Device history must retain canonical turns')
    await inspectPage?.(transcript)
    const item = transcript.turns.flatMap(turn => turn.items).find(item => item.id === itemId)
    if (item) return { query: pageQuery, item, totalBytes }
    assert.equal(
      transcript.hasMoreBefore,
      true,
      `History ended before restoring the seeded item ${itemId}`
    )
    const cursor = transcript.beforeCursor
    assert.ok(
      typeof cursor === 'string' && cursor.length > 0,
      'An older history page must have a continuation cursor'
    )
    assert.ok(!visited.has(cursor), 'History returned a repeated continuation cursor')
    visited.add(cursor)
    pageQuery = { ...query, beforeCursor: cursor }
  }
}

export async function verifyCachedInitialRecovery({
  control,
  proxy,
  scope,
  binding,
  sqliteHome,
  threadId,
}) {
  const modal = scope('[data-testid="ai-chat-modal"]')
  // Cached text can render before the shared snapshot writer settles. Finish
  // that read before remounting, or the next viewer can reuse its pending reply.
  await control.command(
    'waitFor',
    `${modal} [data-testid="work-item-task-chat-panel"][aria-busy="false"]`
  )
  await control.command('click', scope('[data-testid="ai-chat-modal-close"]'))
  // The closing drawer retains its conversation until the exit animation ends.
  // Inject the next read failure only after that previous reader is unmounted.
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('ai-chat-modal'),
    'The previous Issue conversation did not unmount before testing its next history read'
  )
  const start = proxy.requests.length
  await openIssueLinkedTasks(control, scope)
  console.log('[issue-history-fault] installing rule', { at: new Date().toISOString(), start })
  proxy.rule = entry =>
    entry.method === 'POST' && entry.path === '/api/runtime-work/transcript'
      ? 'drop-response'
      : null
  try {
    await control.command(
      'click',
      scope(`[data-testid="cloud-todo-open-task-conversation-${binding.id}"]`)
    )
    await control.command('waitFor', modal, { visible: true, timeoutMs: 10_000 })
    await control.command('waitFor', `${modal} [data-testid="runtime-transcript-error"]`)
    assert.match(await control.command('getText', modal), new RegExp(RESTORED))
    assert.ok(
      proxy.requests.slice(start).some(entry => entry.dropped && entry.status === 200),
      'The real successful transcript response must be interrupted after reaching the backend'
    )
    updateFixtureReply(sqliteHome, threadId)
  } finally {
    console.log('[issue-history-fault] releasing rule', {
      at: new Date().toISOString(),
      requests: proxy.requests
        .slice(start)
        .map(({ method, path, receivedAt, completedAt, fault, status, dropped }) => ({
          method,
          path,
          receivedAt,
          completedAt,
          fault,
          status,
          dropped,
        })),
    })
    proxy.rule = () => null
  }
  await control.command('clickWhenEnabled', `${modal} [data-testid="runtime-transcript-retry"]`)
  await control.command('waitFor', `${modal} [data-testid="message-assistant"]`, {
    text: RECOVERED,
  })
  assert.equal(
    Number(
      await control.command('getElementCount', `${modal} [data-testid="runtime-transcript-error"]`)
    ),
    0,
    'The recovered initial history request must clear its error'
  )
}

export async function verifyIssueTranscriptTransfer({
  control,
  request,
  fixture,
  binding,
  codexSqliteHome,
  executorHome,
  timeoutMs,
  scope,
  proxy,
}) {
  const address = {
    deviceId: binding.device_id ?? binding.deviceId,
    taskId: binding.task_id ?? binding.taskId,
  }
  let { task } = await requestExecutor(control, 'runtime.tasks.get', { address }, timeoutMs)
  const deadline = Date.now() + 10_000
  while (task?.running && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100))
    task = (await requestExecutor(control, 'runtime.tasks.get', { address }, timeoutMs)).task
  }
  assert.equal(task?.running, false, 'The real Issue execution must finish before seeding history')
  assert.ok(task?.threadId, 'The Issue must resolve to its actual native session')
  seedLargeOutput(codexSqliteHome, task.threadId, task.workspacePath)
  const snapshots = new Set()
  const snapshotScope = createHash('sha256')
    .update(JSON.stringify([task.threadId, task.threadId]))
    .digest('hex')
  // Bounded native pages can place the final assistant ahead of the large tool.
  // Follow its actual cursor instead of assuming that the tool is on the tail.
  let pendingChunks = 0
  let peakChunks = 0
  const {
    query: pageQuery,
    item,
    totalBytes: deviceBytes,
  } = await findTranscriptItemPage(
    { ...address, limit: 5 },
    async params => {
      peakChunks = Math.max(peakChunks, ++pendingChunks)
      try {
        return await requestExecutor(control, 'runtime.tasks.transcript', params, timeoutMs)
      } finally {
        pendingChunks--
      }
    },
    'issue-large-history-tool',
    async transcript => {
      const prefix = 'wework-codex-timeline:'
      if (!transcript.beforeCursor?.startsWith(prefix)) return
      const { snapshot_id: id } = JSON.parse(transcript.beforeCursor.slice(prefix.length))
      if (!id || snapshots.has(id)) return
      assert.match(id, /^[a-f0-9]{64}$/)
      const path = join(
        executorHome,
        'data',
        'transcript-transfers',
        snapshotScope,
        `${id}.native.gz`
      )
      const retained = JSON.parse(gunzipSync(await readFile(path)).toString('utf8'))
      const delivered = new Set(transcript.turns.flatMap(turn => turn.items.map(item => item.id)))
      assert.ok(retained.data.length > 0, 'The cursor must preserve unread history')
      assert.ok(
        retained.data
          .filter(entry => entry.type === 'item')
          .every(entry => !delivered.has(entry.item.id)),
        'A new continuation snapshot must exclude already delivered timeline items'
      )
      snapshots.add(id)
    }
  )
  assert.ok(snapshots.size > 0, 'Large history must exercise native continuation storage')
  assert.ok(deviceBytes > 980_000, 'History must exceed the legacy relay limit')
  assert.equal(peakChunks, 2, 'Large device history must overlap exactly two chunk reads at peak')
  assert.equal(pendingChunks, 0, 'A restored history page must not leave device reads in flight')
  assert.equal(item.block?.tool_output, OUTPUT, 'Device history must preserve the full tool output')

  const query = {
    ...pageQuery,
    projectSession: { projectId: fixture.project.id, issueId: fixture.issue.id },
    transcriptProtocolVersion: 2,
  }
  const interactions = await readRuntimeTranscript(
    { ...query, beforeCursor: undefined, includeFullContent: true, interactionHistoryOnly: true },
    async params => {
      const packet = await request('/api/runtime-work/transcript', params)
      assert.ok(
        !packet.transfer?.nextOffset,
        'Interaction discovery should fit in one transport packet without unrelated command output'
      )
      return packet
    }
  )
  const interactionItems = interactions.turns.flatMap(turn => turn.items)
  assert.ok(
    interactionItems.some(item => item.id === 'issue-large-history-turn-user'),
    'Interaction discovery must keep user messages needed to match answers'
  )
  assert.ok(
    interactionItems.every(item => item.id !== 'issue-large-history-tool'),
    'Interaction discovery must exclude the unrelated large tool output'
  )

  // Older HTTP clients still expect one canonical JSON response. Backend must
  // use device chunks internally instead of asking Socket.IO to carry the page.
  const legacy = await request('/api/runtime-work/transcript', {
    ...pageQuery,
    projectSession: query.projectSession,
  })
  assert.equal(legacy.transcriptProtocolVersion, undefined)
  assert.ok(Array.isArray(legacy.turns), 'Legacy HTTP history must retain canonical turns')
  assert.ok(
    JSON.stringify(legacy).includes(JSON.stringify(OUTPUT).slice(1, -1)),
    'Legacy HTTP history must preserve the complete output beyond the device relay limit'
  )
  const chunks = []
  let offset = 0
  let snapshotId
  let totalBytes
  for (;;) {
    const response = await request('/api/runtime-work/transcript', {
      ...query,
      ...(offset ? { transcriptTransfer: { snapshotId, offset } } : {}),
    })
    assert.equal(response.transcriptProtocolVersion, 2)
    const transfer = response.transfer
    snapshotId ??= transfer.snapshotId
    totalBytes ??= transfer.totalBytes
    assert.equal(transfer.snapshotId, snapshotId)
    assert.equal(transfer.totalBytes, totalBytes)
    assert.equal(transfer.offset, offset)
    const bytes = Buffer.from(transfer.payload, 'base64')
    assert.ok(bytes.length > 0)
    chunks.push(bytes)
    offset += bytes.length
    if (transfer.nextOffset === null) break
    assert.equal(transfer.nextOffset, offset)
    assert.ok(offset < totalBytes)
  }
  assert.equal(offset, totalBytes)
  assert.ok(chunks.length > 1)
  const packed = JSON.parse(gunzipSync(Buffer.concat(chunks)).toString('utf8'))
  assert.ok(
    packed.strings.some(text => text.includes(OUTPUT)),
    'Project HTTP history must preserve full tool output'
  )

  // Reload clears the renderer cache so the drawer must use its HTTP read path.
  await reloadMainWindow(control, 'The large Issue history did not reload')
  // The reload remounts the tab strip, so the fixed board tab is not queryable yet.
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-board"]', {
    visible: true,
  })
  await control.command(
    'waitFor',
    scope(`[data-testid="collaboration-workspace-project-${fixture.project.id}"]`)
  )
  await control.command(
    'click',
    scope(`[data-testid="collaboration-workspace-project-${fixture.project.id}"]`)
  )
  await control.command(
    'clickWhenEnabled',
    scope(`[data-testid="cloud-todo-card-${fixture.issue.id}"]`)
  )
  // Reload also refreshes the runtime token and replaces its cloud connection.
  // History transfer starts only after the new registration is acknowledged.
  const registrationDeadline = Date.now() + timeoutMs
  let registration
  do {
    registration = JSON.parse(
      await control.command('getPluginSyncDiagnostics', 'body', { value: address.deviceId })
    )
    if (registration.rendererConnected && registration.backend.connected) break
    await new Promise(resolve => setTimeout(resolve, 100))
  } while (Date.now() < registrationDeadline)
  assert.ok(
    registration.rendererConnected && registration.backend.connected,
    'The reloaded client must complete its runtime registration before reading Issue history'
  )
  await openIssueLinkedTasks(control, scope)
  await control.command(
    'click',
    scope(`[data-testid="cloud-todo-open-task-conversation-${binding.id}"]`)
  )
  await control.command(
    'waitFor',
    scope('[data-testid="ai-chat-modal"] [data-testid="message-assistant"]'),
    {
      text: RESTORED,
    }
  )
  assert.doesNotMatch(
    await control.command('getText', scope('[data-testid="ai-chat-modal"]')),
    /Response exceeded the transport payload limit|暂时无法加载会话/
  )
  await verifyCachedInitialRecovery({
    control,
    proxy,
    scope,
    binding,
    sqliteHome: codexSqliteHome,
    threadId: task.threadId,
  })
  await control.command('click', scope('[data-testid="ai-chat-modal-close"]'))
  await control.command('click', scope('[data-testid="cloud-todo-detail-close"]'))
}
