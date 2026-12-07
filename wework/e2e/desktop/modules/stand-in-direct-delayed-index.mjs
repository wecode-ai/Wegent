import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { storyUntil } from './stand-in-source-story-evidence.mjs'

const PEER_ID = 'delayed-index-peer'
const ROLE_ID = 'direct-delayed-index-recovery'
const MESSAGE_ID = 'DIRECT_DELAYED_INDEX_REPLY'

function parseCallLog(text) {
  return text
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line =>
      Object.fromEntries(
        line.split('\t').map(entry => {
          const index = entry.indexOf('=')
          return [entry.slice(0, index), entry.slice(index + 1)]
        })
      )
    )
}

/**
 * Protocol integration: real Electron, DSH DingTalk provider, Executor and SQLite;
 * only the external DWS CLI is simulated with strict [--start, --end] filtering.
 */
export async function startDirectDelayedIndexVerification({
  database,
  rpc,
  root,
  userId,
  providerId,
}) {
  await writeFile(
    join(root, 'delayed-index-spec.txt'),
    [
      'conversation_id=delayed-index-direct',
      `sender_id=${PEER_ID}`,
      `message_id=${MESSAGE_ID}`,
      'visible_after_calls=1',
    ].join('\n')
  )
  const settings = await rpc('runtime.stand_in.personal.get', { userId })
  const role = {
    ...settings.primary,
    id: ROLE_ID,
    name: 'Direct delayed index recovery',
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
        id: PEER_ID,
        name: PEER_ID,
        profile: 'connection-test-account',
        kind: 'direct',
        policy: { automatic: false, askBeforeAct: true },
      },
    ],
  }
  delete role.delegation
  settings.roles = [...(settings.roles ?? []).filter(existing => existing.id !== ROLE_ID), role]
  await rpc('runtime.stand_in.personal.save', { userId, settings })

  const sourceQuery = database.prepare(
    "SELECT id, metadata FROM loop_items WHERE resource_type='stand_in_source' AND json_extract(metadata,'$.userId')=? AND json_extract(metadata,'$.source.id')=?"
  )
  const messageQuery = database.prepare(
    "SELECT count(*) AS count FROM loop_items WHERE resource_type='stand_in_message' AND json_extract(metadata,'$.userId')=? AND json_extract(metadata,'$.id')=?"
  )
  const readSource = () => {
    const row = sourceQuery.get(userId, PEER_ID)
    return row && { id: row.id, state: JSON.parse(row.metadata) }
  }
  const readCalls = async () =>
    parseCallLog(
      await readFile(join(root, 'delayed-index-calls.log'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
        return ''
      })
    )

  // Wait for Poll 1's empty checkpoint to commit before subsequent tests mutate settings.version;
  // otherwise connection_configuration_changed could discard Poll 1's checkpoint and cause a false green.
  const initial = await storyUntil(
    async () => ({ calls: await readCalls(), source: readSource() }),
    value => value.calls.length >= 1 && Boolean(value.source?.state?.checkpoint?.after),
    22_000,
    'First delayed-index poll must commit its empty checkpoint before later settings saves'
  )
  const createTime = (await readFile(join(root, 'delayed-index-message-time.txt'), 'utf8')).trim()
  const createMs = Date.parse(createTime)
  assert.ok(Number.isFinite(createMs), 'Fixture must record a valid RFC3339 message timestamp')
  const [firstCall] = initial.calls
  assert.equal(firstCall.returned, '0', 'First poll must simulate search-index lag (empty)')
  assert.equal(
    initial.source.state.checkpoint.after,
    firstCall.end,
    'Poll 1 watermark must be durably committed before Poll 2'
  )
  assert.ok(
    Date.parse(firstCall.end) > createMs,
    'First poll watermark must advance strictly past the delayed message createTime'
  )
  assert.ok(
    Date.parse(initial.source.state.checkpoint.overlapAfter) <= createMs,
    'Poll 1 must persist an overlap cursor covering the delayed message createTime'
  )

  return {
    async verify() {
      const settled = await storyUntil(
        async () => {
          const calls = await readCalls()
          const source = readSource()
          const count = messageQuery.get(userId, MESSAGE_ID).count
          return { calls, source, count }
        },
        value => value.calls.length >= 2 && value.count === 1 && !value.source?.state?.error,
        // Poll 1 already committed; wait for the next 15-second maintenance cycle to execute Poll 2.
        25_000,
        'Delayed direct reply must be recovered on the overlapping poll after an empty watermark advance'
      )

      const secondCall = settled.calls[1]
      assert.equal(secondCall.returned, '1', 'Second poll must recover the delayed message')
      assert.ok(
        Date.parse(secondCall.start) < Date.parse(firstCall.end),
        'Second poll must overlap backwards before Poll 1 committed watermark'
      )
      assert.ok(
        Date.parse(secondCall.start) <= createMs,
        'Second poll must overlap back to or before the delayed message createTime'
      )

      const checkpoint = settled.source.state.checkpoint
      assert.ok(
        Date.parse(checkpoint.after) > createMs,
        'Persisted watermark must advance past the message timestamp'
      )
      assert.ok(
        Date.parse(checkpoint.overlapAfter) <= createMs,
        'Persisted overlap cursor must continue covering recent search-index lag'
      )
      assert.ok(
        Number.isFinite(checkpoint.seen?.[MESSAGE_ID]),
        'Persisted checkpoint must record the collected message ID for overlap deduplication'
      )
      assert.equal(
        messageQuery.get(userId, MESSAGE_ID).count,
        1,
        'Overlap re-reads must not create duplicate stand-in messages'
      )
    },
  }
}
