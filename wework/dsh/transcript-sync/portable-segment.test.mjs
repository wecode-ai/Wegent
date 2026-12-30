import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  PORTABLE_TURN_FORMAT,
  preparePortableSegment,
  readPortablePreview,
  readPortableSegment,
} from './portable-segment.js'

const encryptionKey = Buffer.alloc(32, 23).toString('base64')
const turn = { userText: '请问当前进度？', assistantText: '已记录。', status: 'completed' }
const input = { transcriptId: 'transcript-1', sequence: 2, turnId: 'turn-2', turn, encryptionKey }

test('encrypts only the first nonempty line within a Unicode code point bound', () => {
  const first = { ...input, sequence: 1, turnId: 'turn-1' }
  const userText = ` \t\r\n\u0085   私人   问题 \t\r\nThis second line must stay out of the preview`
  const normalized = preparePortableSegment({ ...first, turn: { ...turn, userText } })
  assert.equal(readPortablePreview({ ...normalized, encryptionKey }), '私人 问题')
  const emoji = '🙂'.repeat(101)
  const { encryptedPreview } = preparePortableSegment({
    ...first,
    turn: { ...turn, userText: emoji },
  })
  const preview = { transcriptId: first.transcriptId, encryptedPreview, encryptionKey }
  assert.ok(encryptedPreview.length <= 768)
  assert.equal(readPortablePreview(preview), '🙂'.repeat(100))
  assert.throws(() => readPortablePreview({ ...preview, transcriptId: 'other' }), /authenticate/)
  assert.throws(
    () => readPortablePreview({ ...preview, encryptionKey: Buffer.alloc(32).toString('base64') }),
    /authenticate/
  )
  assert.equal(preparePortableSegment(input).encryptedPreview, undefined)
  assert.equal(
    preparePortableSegment({ ...first, includePreview: false }).encryptedPreview,
    undefined
  )
  assert.equal(
    preparePortableSegment({ ...first, turn: { ...turn, userText: '\n \t' } }).encryptedPreview,
    undefined
  )
})

test('persists the ciphertext and manifest across a retry without retaining plaintext or key', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-portable-segment-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'outbox.sqlite3')
  const prepared = preparePortableSegment({
    ...input,
    turn: { ...turn, path: '/private/source/path' },
  })
  const { bytes, ...manifest } = prepared
  const writer = new DatabaseSync(path)
  try {
    writer.exec('CREATE TABLE pending (turn_id TEXT PRIMARY KEY, manifest TEXT, ciphertext BLOB)')
    writer
      .prepare('INSERT INTO pending VALUES (?, ?, ?)')
      .run(input.turnId, JSON.stringify(manifest), bytes)
  } finally {
    writer.close()
  }

  const reader = new DatabaseSync(path)
  try {
    const saved = reader
      .prepare('SELECT manifest, ciphertext FROM pending WHERE turn_id = ?')
      .get(input.turnId)
    assert.equal(saved.manifest.includes(turn.userText), false)
    assert.equal(saved.manifest.includes(encryptionKey), false)
    assert.deepEqual(JSON.parse(saved.manifest), manifest)
    assert.deepEqual(Buffer.from(saved.ciphertext), bytes)
    assert.equal(bytes.subarray(0, 5).toString('hex'), '5754524e01')
    assert.equal(manifest.format, PORTABLE_TURN_FORMAT)
    assert.deepEqual(
      readPortableSegment({
        ...JSON.parse(saved.manifest),
        bytes: saved.ciphertext,
        encryptionKey,
      }),
      turn
    )
  } finally {
    reader.close()
  }
})

test('rejects malformed, tampered, or replayed cloud segment data before returning a turn', () => {
  const prepared = preparePortableSegment(input)
  const segment = { ...prepared, encryptionKey }
  const tampered = Buffer.from(segment.bytes)
  tampered[tampered.length - 1] ^= 1
  const tamperedDigest = createHash('sha256').update(tampered).digest('hex')
  assert.throws(
    () => readPortableSegment({ ...segment, sizeBytes: Number.MAX_SAFE_INTEGER }),
    /framing/
  )
  assert.throws(() => readPortableSegment({ ...segment, bytes: tampered }), /digest mismatch/)
  assert.throws(
    () => readPortableSegment({ ...segment, bytes: tampered, sha256: tamperedDigest }),
    /authenticate/
  )
  assert.throws(
    () => readPortableSegment({ ...segment, transcriptId: 'transcript-2' }),
    /authenticate/
  )
  assert.throws(() => readPortableSegment({ ...segment, sequence: 1 }), /authenticate/)
  assert.throws(
    () => readPortableSegment({ ...segment, turnId: 'different-turn' }),
    /turn identity/
  )
  assert.throws(
    () => readPortableSegment({ ...segment, encryptionKey: Buffer.alloc(32).toString('base64') }),
    /authenticate/
  )
  assert.throws(
    () => preparePortableSegment({ ...input, turn: { ...turn, status: 'not_committed' } }),
    /Invalid portable transcript turn/
  )
})
