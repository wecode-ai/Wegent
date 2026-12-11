import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PORTABLE_TURN_FORMAT, preparePortableSegment } from './portable-segment.js'

export async function deliverPortableTurn({
  turn,
  outbox,
  clientId,
  request,
  assertCurrentAccount,
  hasTurn,
  readTurn,
  encryptionKey,
}) {
  const transcriptPath = `/wework-transcripts/${encodeURIComponent(turn.transcriptId)}`
  const leasePath = `${transcriptPath}/lease`
  const leaseRequest = { clientId, ttlSeconds: 300 }
  await assertCurrentAccount()
  if (!(await hasTurn(turn))) {
    await assertCurrentAccount()
    outbox.removePortablePending(turn)
    return false
  }
  const acquired = await request(leasePath, 'POST', leaseRequest)
  if (!Number.isSafeInteger(acquired?.fencingToken) || acquired.fencingToken < 1) {
    throw new Error('Portable transcript lease has an invalid fencing token')
  }
  try {
    const lease = await request(`${leasePath}/${acquired.fencingToken}`, 'PUT', leaseRequest)
    if (lease.portableTurnFormat !== PORTABLE_TURN_FORMAT) return false
    if (
      lease.fencingToken !== acquired.fencingToken ||
      !Number.isSafeInteger(lease.currentSequence) ||
      lease.currentSequence < 0
    ) {
      throw new Error('Portable transcript lease changed during renewal')
    }
    if (lease.currentSequence < turn.baseSequence) return false
    let segment = outbox.preparedPortableSegment(turn)
    if (!segment && lease.currentSequence !== turn.baseSequence) {
      throw new Error('Portable transcript sequence conflicts with the pending turn')
    }
    if (!segment) {
      const content = await readTurn(turn)
      if (content === null) {
        await assertCurrentAccount()
        outbox.removePortablePending(turn)
        return false
      }
      const key = await encryptionKey(turn.transcriptId)
      await assertCurrentAccount()
      segment = outbox.savePortableSegment(
        turn,
        preparePortableSegment({
          transcriptId: turn.transcriptId,
          sequence: turn.cloudSequence,
          turnId: turn.turnId,
          turn: content,
          encryptionKey: key,
          includePreview: lease.portablePreview === true,
        })
      )
    }
    if (!(await hasTurn(turn))) {
      await assertCurrentAccount()
      outbox.removePortablePending(turn)
      return false
    }
    if (segment.encryptedPreview && lease.portablePreview !== true) return false
    await postPortableSegment(
      request,
      assertCurrentAccount,
      transcriptPath,
      clientId,
      lease,
      turn,
      segment
    )
    await assertCurrentAccount()
    outbox.acknowledge(turn)
    return true
  } finally {
    // An interrupted release expires on the server without affecting delivery.
    await request(`${leasePath}/release`, 'POST', {
      clientId,
      fencingToken: acquired.fencingToken,
    }).catch(() => {})
  }
}

async function postPortableSegment(
  request,
  assertCurrentAccount,
  path,
  clientId,
  lease,
  turn,
  segment
) {
  const directory = await mkdtemp(join(tmpdir(), 'wework-portable-upload-'))
  const file = join(directory, 'turn.json.aes256gcm')
  try {
    await writeFile(file, segment.bytes, { mode: 0o600 })
    await assertCurrentAccount()
    await request(
      `${path}/segments`,
      'POST',
      {
        clientId,
        fencingToken: lease.fencingToken,
        baseSequence: turn.baseSequence,
        sequence: segment.sequence,
        turnId: segment.turnId,
        format: segment.format,
        sizeBytes: segment.sizeBytes,
        sha256: segment.sha256,
        summary: {},
        ...(segment.sequence === 1 && segment.encryptedPreview
          ? { encryptedPreview: segment.encryptedPreview }
          : {}),
      },
      { file: { path: file, name: 'turn.json.aes256gcm', contentType: 'application/octet-stream' } }
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
