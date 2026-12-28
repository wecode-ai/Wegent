import assert from 'node:assert/strict'
import { rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertAutomaticOutcome, storyUntil } from './stand-in-source-story-evidence.mjs'
import { standInToolCall, storyToolOutput } from './stand-in-source-story-model.mjs'
import { assistantMessage, requestContainsToolOutput } from './response-protocol.mjs'

const DIRECT_INDEX_MARKER = 'ALL_DIRECT_INDEX_STORY'
const PEER = 'all-direct-index-peer'
const ROLE = 'all-direct-index-assistant'
const THANKS = `${DIRECT_INDEX_MARKER}-thanks`
const REQUEST = `${DIRECT_INDEX_MARKER}-task`

export function directIndexResponse(body, latestUser, providerId) {
  const text = JSON.stringify(latestUser?.content ?? '')
  const id = text.match(new RegExp(DIRECT_INDEX_MARKER + '-(?:thanks|task)'))?.[0]
  if (!id) return null
  if (id === REQUEST) {
    const read = 'direct-index-history'
    if (!requestContainsToolOutput(body, read)) {
      return standInToolCall(body, read, 'read_source', {
        providerId,
        source: { kind: 'direct', id: PEER },
        query: { limit: 10 },
      })
    }
    assert.equal(storyToolOutput(body, read).items[0].text, 'fresh-direct-history')
  }
  return [assistantMessage(`[Resolved] [No owner action] Handled ${id}`)]
}

function message(id, text, createTime) {
  return {
    openMessageId: id,
    senderOpenDingTalkId: PEER,
    sender: 'Direct Index Peer',
    content: `${id}: ${text}`,
    createTime,
    sendType: 'user',
  }
}

async function publishIndex(path, messages) {
  await writeFile(
    `${path}.tmp`,
    messages.map(row => `${row.createTime}\t${JSON.stringify(row)}`).join('\n')
  )
  await rename(`${path}.tmp`, path)
}

async function enableAllDirect({ database, rpc, userId, providerId, original, enabledAfter }) {
  const role = {
    ...original.primary,
    id: ROLE,
    name: 'All direct messages assistant',
    enabled: true,
    version: 0,
    executionDeviceId: original.executionDeviceId,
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
        profile: 'connection-test-account',
        kind: 'direct',
        scope: 'all',
        id: '*',
        name: 'All direct messages',
        policy: { automatic: true, askBeforeAct: true, immediate: true, sessionStrategy: 'reuse' },
      },
    ],
  }
  delete role.delegation
  const saved = await rpc('runtime.stand_in.personal.save', {
    userId,
    settings: { ...original, roles: [...(original.roles ?? []), role] },
  })
  const index = saved.roles.findIndex(item => item.id === ROLE)
  assert.ok(index >= 0, 'The all-contact role must have been saved')
  // Start from a subscription enabled two minutes ago without adding wall-clock wait to CI.
  assert.equal(
    database
      .prepare(
        "UPDATE loop_items SET metadata=json_set(metadata, ?, ?) WHERE id=? AND resource_type='personal_stand_in'"
      )
      .run(
        `$.roles[${index}].connections[0].enabledAfter`,
        enabledAfter,
        `personal-stand-in:${userId}`
      ).changes,
    1
  )
}

/** Protocol integration: only the external DingTalk search index and the model are simulated. */
export async function verifyAllDirectDelayedIndex({
  executorHome,
  database,
  rpc,
  root,
  userId,
  providerId,
  timeoutMs,
}) {
  const original = await rpc('runtime.stand_in.personal.get', { userId })
  const path = join(root, 'all-direct-index.tsv')
  const now = Date.now()
  const enabledAfter = new Date(now - 120_000).toISOString()
  const request = message(
    REQUEST,
    '任务 ID 12345，链接 https://example.com/tasks/12345',
    new Date(now - 90_000).toISOString()
  )
  const thanks = message(THANKS, '辛苦了，谢谢！', new Date(now).toISOString())
  const source = database.prepare(
    "SELECT json_extract(metadata,'$.checkpoint.after') AS after FROM loop_items WHERE resource_type='stand_in_source' AND json_extract(metadata,'$.userId')=? AND json_extract(metadata,'$.source.providerId')=? AND json_extract(metadata,'$.source.kind')='direct' AND json_extract(metadata,'$.source.scope')='all' AND json_extract(metadata,'$.source.enabledAfter')=?"
  )
  const checkpoint = () => source.get(userId, providerId, enabledAfter)?.after
  const readWork = async () => {
    const { items } = await rpc('runtime.stand_in.work.list', { userId })
    return items.find(item => item.roleId === ROLE && item.source?.id === PEER)
  }
  const readTask = async taskId => ({
    task: (await rpc('runtime.tasks.get', { taskId })).task,
    messages: (await rpc('runtime.tasks.transcript', { taskId, limit: 20 })).messages,
  })
  const handled = (value, id) =>
    value.task?.status === 'done' &&
    value.messages?.some(
      item => item.role === 'assistant' && item.content?.includes(`Handled ${id}`)
    )
  const waitForReport = (taskId, id) =>
    assertAutomaticOutcome(rpc, executorHome, taskId, 'Handled ' + id, timeoutMs ?? 20_000)

  try {
    await publishIndex(path, [thanks])
    await enableAllDirect({ database, rpc, userId, providerId, original, enabledAfter })
    const work = await storyUntil(readWork, Boolean, 25_000, 'The indexed thanks must create work')
    const first = await storyUntil(
      () => readTask(work.taskId),
      value => handled(value, THANKS),
      timeoutMs ?? 20_000,
      'The assistant must finish handling the thanks before the request is indexed'
    )
    const before = checkpoint()
    assert.ok(Date.parse(before) - Date.parse(request.createTime) > 60_000)
    assert.ok(first.task.runtimeHandle.threadId)
    await waitForReport(work.taskId, THANKS)

    await publishIndex(path, [thanks, request])
    const second = await storyUntil(
      () => readTask(work.taskId),
      value => handled(value, REQUEST),
      timeoutMs ?? 30_000,
      'The late-indexed request must reach the same assistant conversation'
    )
    assert.equal(second.task.runtimeHandle.threadId, first.task.runtimeHandle.threadId)
    for (const input of [thanks, request]) {
      const turns = second.messages.filter(
        item => item.role === 'user' && item.content?.includes(input.content)
      )
      assert.equal(turns.length, 1, `Expected one native turn containing ${input.openMessageId}`)
    }
    await storyUntil(
      checkpoint,
      value => Date.parse(value) > Date.parse(before),
      20_000,
      'The overlapping search checkpoint must advance'
    )
    await waitForReport(work.taskId, REQUEST)
  } finally {
    await rm(path, { force: true })
    const current = await rpc('runtime.stand_in.personal.get', { userId })
    await rpc('runtime.stand_in.personal.save', {
      userId,
      settings: { ...original, version: current.version },
    })
  }
}
