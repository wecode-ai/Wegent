import assert from 'node:assert/strict'
import { unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { storyUntil } from './stand-in-source-story-evidence.mjs'

export async function verifyDirectCollectionBackoff(database, user, source, root, timeoutMs, publish) {
  // The assistant polls on the 15-second connection maintenance cycle.
  const collectionTimeoutMs = 15_000 + timeoutMs
  const record = database.prepare(
    "SELECT id,metadata,updated_at FROM loop_items WHERE resource_type='stand_in_source' AND json_extract(metadata,'$.userId')=? AND json_extract(metadata,'$.source.providerId')=? AND json_extract(metadata,'$.source.profile')=? AND json_extract(metadata,'$.source.kind')=? AND json_extract(metadata,'$.source.id')=?"
  )
  const read = async () => {
    const row = record.get(user, source.providerId, source.profile, source.kind, source.id)
    return { id: row.id, state: JSON.parse(row.metadata), updated: Date.parse(row.updated_at) }
  }
  const offline = join(root, 'direct-transport-offline')
  await writeFile(offline, 'enabled')
  try {
    const first = await storyUntil(
      read,
      row => row.state.error?.code === 'connection_cli_request_unavailable',
      collectionTimeoutMs,
      'Direct collection must record the external transport failure'
    )
    // Advance the failed-attempt count while the source is waiting, keeping its checkpoint.
    database.prepare(
      "UPDATE loop_items SET metadata=json_set(metadata,'$.failures',7,'$.retryAt',0) WHERE id=?"
    ).run(first.id)
    const failed = await storyUntil(
      read,
      row => row.state.failures === 8,
      collectionTimeoutMs,
      'Direct collection must schedule its next read after repeated transport failures'
    )
    assert.deepEqual(failed.state.checkpoint, first.state.checkpoint)
    assert.ok(
      failed.state.retryAt - failed.updated <= 30_000,
      'A transient direct-message read failure must honor the 30-second retry interval'
    )
    await publish()
  } finally {
    await unlink(offline)
  }
  await storyUntil(
    read,
    row => !row.state.error && !row.state.retryAt,
    30_000 + collectionTimeoutMs,
    'Direct collection must resume from the saved checkpoint on the scheduled read'
  )
}
