import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { storyUntil } from './stand-in-source-story-evidence.mjs'

export const GROUP_RECOVERY_RECENT = 'group-recovery-recent'
export const GROUP_RECOVERY_SKIPPED = 'group-recovery-skipped'

export async function verifyStandInGroupCatchUp({
  database,
  rpc,
  root,
  userId,
  providerId,
  readModelGap,
  modelTimeoutMs,
}) {
  const groupId = 'group-catch-up'
  const roleId = 'group-catch-up-recovery'
  const writeMessages = messages =>
    writeFile(
      join(root, 'group-catch-up-messages.tsv'),
      messages.map(message => `${message.createTime}\t${JSON.stringify(message)}`).join('\n')
    )
  await writeMessages([])
  const settings = await rpc('runtime.stand_in.personal.get', { userId })
  const role = {
    ...settings.primary,
    id: roleId,
    name: 'Group catch-up recovery',
    enabled: true,
    executionDeviceId: settings.executionDeviceId,
    collaboration: {
      enabled: false,
      allProjects: false,
      projects: [],
      excludedProjects: [],
      tags: [],
      policy: { automatic: true, askBeforeAct: true, immediate: true },
    },
    connections: [
      {
        providerId,
        id: groupId,
        name: groupId,
        profile: 'connection-test-account',
        kind: 'group',
        collectionKey: 'all-messages',
        policy: { automatic: false, askBeforeAct: true },
      },
    ],
  }
  delete role.delegation
  settings.roles = [...(settings.roles ?? []).filter(existing => existing.id !== roleId), role]
  await rpc('runtime.stand_in.personal.save', { userId, settings })
  const query = database.prepare(
    "SELECT id, metadata FROM loop_items WHERE resource_type='stand_in_source' AND json_extract(metadata,'$.userId')=? AND json_extract(metadata,'$.source.id')=?"
  )
  const source = () => {
    const row = query.get(userId, groupId)
    return row && { id: row.id, state: JSON.parse(row.metadata) }
  }
  const row = await storyUntil(
    source,
    value => value?.state.checkpoint?.after,
    // Registration can land just after the 15-second maintenance poll starts.
    22_000,
    'The all-message group must establish its collection checkpoint'
  )
  const staleStart = new Date(Date.now() - 15 * 60_000).toISOString()
  const earlierGap = {
    from: new Date(Date.parse(staleStart) - 2 * 60_000).toISOString(),
    until: new Date(Date.parse(staleStart) - 60_000).toISOString(),
    reason: 'recovery_window_limit',
  }
  await writeFile(join(root, 'group-catch-up-start'), staleStart)
  // An earlier recovery succeeded, but its gap still awaits an eligible message.
  database.exec('BEGIN IMMEDIATE')
  try {
    const seededRole = database
      .prepare(
        `UPDATE loop_items SET metadata=json_set(
         metadata, '$.roles[' || (
           SELECT key FROM json_each(metadata, '$.roles') WHERE json_extract(value, '$.id') = ?
         ) || '].connections[0].enabledAfter', ?
       ) WHERE resource_type='personal_stand_in' AND json_extract(metadata,'$.userId')=?
       RETURNING metadata`
      )
      .get(roleId, earlierGap.from, userId)
    assert.equal(
      JSON.parse(seededRole.metadata).roles.find(item => item.id === roleId).connections[0]
        .enabledAfter,
      earlierGap.from
    )
    const checkpoint = {
      after: staleStart,
      until: new Date(Date.parse(staleStart) + 5 * 60_000).toISOString(),
      cursor: 'stale-page',
      windowMinutes: 5,
    }
    assert.equal(
      database
        .prepare(
          "UPDATE loop_items SET metadata=json_set(metadata,'$.source.enabledAfter',?,'$.checkpoint',json(?),'$.collectionGaps',json(?)) WHERE id=?"
        )
        .run(earlierGap.from, JSON.stringify(checkpoint), JSON.stringify([earlierGap]), row.id)
        .changes,
      1
    )
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
  await storyUntil(
    () =>
      readFile(join(root, 'group-catch-up-requested'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
        return null
      }),
    start => start === staleStart,
    20_000,
    'The collector must send the persisted stale window to the DingTalk fixture'
  )
  const recovered = await storyUntil(
    source,
    value => value?.state.error?.code === 'request_timeout',
    20_000,
    'The real collector must time out the stale group query'
  )
  assert.equal(recovered.state.checkpoint.windowMinutes, 1)
  assert.equal(recovered.state.checkpoint.after, staleStart)

  const recentAt = new Date(Date.now() - 4 * 60_000 - 35_000).toISOString()
  const skippedAt = new Date(Date.parse(staleStart) + 1000).toISOString()
  await writeMessages(
    [
      [GROUP_RECOVERY_SKIPPED, skippedAt],
      [GROUP_RECOVERY_RECENT, recentAt],
    ].map(([id, at]) => ({
      openMessageId: id,
      senderOpenDingTalkId: 'other',
      content: id,
      createTime: at,
      sendType: 'user',
    }))
  )
  await rpc('runtime.stand_in.source.retry', { userId, source: recovered.state.source })
  const message = database.prepare(
    "SELECT metadata FROM loop_items WHERE resource_type='stand_in_message' AND json_extract(metadata,'$.userId')=? AND json_extract(metadata,'$.id')=?"
  )
  const collected = await storyUntil(
    () => ({
      rows: message.all(userId, GROUP_RECOVERY_RECENT),
      error: source()?.state.error,
    }),
    value => value.rows.length === 1 && !value.error,
    22_000,
    'The recent group message must reach durable intake after the narrowed retry'
  )
  assert.equal(message.get(userId, GROUP_RECOVERY_SKIPPED), undefined)
  const record = JSON.parse(collected.rows[0].metadata)
  const gaps = record.collectionGaps
  assert.equal(gaps.length, 2)
  const [previousGap, gap] = gaps
  assert.deepEqual(previousGap, earlierGap)
  assert.equal(gap.reason, 'recovery_window_limit')
  assert.equal(Date.parse(gap.from), Date.parse(staleStart))
  assert.ok(Date.parse(skippedAt) < Date.parse(gap.until))
  assert.ok(Date.parse(gap.until) <= Date.parse(recentAt))

  const { taskId } = await rpc('runtime.stand_in.work.run', { userId, workId: record.workId })
  assert.ok(taskId)
  await storyUntil(
    () => rpc('runtime.tasks.get', { taskId }),
    value => value.task?.status === 'done',
    modelTimeoutMs,
    'Codex must complete the group turn using the recent message and recovery gap'
  )
  assert.deepEqual(readModelGap(), gaps)
  await storyUntil(
    () =>
      rpc('runtime.tasks.transcript', {
        taskId: `stand-in-chat-${userId}-role-${roleId}`,
        limit: 100,
      }),
    value =>
      value.messages?.some(
        message =>
          message.role === 'assistant' && message.content?.includes(`任务 ${taskId}（done）：`)
      ),
    modelTimeoutMs,
    'The owning role must report the recovered group task before its authorization is restored'
  )
  return taskId
}
