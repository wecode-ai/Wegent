import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_ENCRYPTED_SEGMENT_BYTES,
  type HistoryRequest,
  address,
  positiveInteger,
  readEncryptionKey,
  record,
  response,
  text,
} from './transcript-history-request.js'
import type { createWeworkSyncAccountAccess } from './wework-sync-request.js'

const SNAPSHOT_FORMAT = 'codex-snapshot.v1.tgz.aes256gcm'
const DELTA_FORMAT = 'codex-delta.v1.tgz.aes256gcm'
const MAX_DELTAS = 64
const MIN_ENCRYPTED_SEGMENT_BYTES = 33
type NativeArchiveFormat = typeof SNAPSHOT_FORMAT | typeof DELTA_FORMAT

async function readArchives(request: HistoryRequest, transcriptId: string) {
  const query = new URLSearchParams({ nativeOnly: 'true', transcriptId })
  const { items } = record(await response(request, { path: `/wework-transcripts?${query}` }))
  if (!Array.isArray(items) || items.length !== 1) {
    throw new Error('Native archive descriptor does not match the requested conversation')
  }
  const descriptor = record(items[0])
  const snapshotSequence = positiveInteger(descriptor.archivedThroughSequence)
  const currentSequence = positiveInteger(descriptor.currentSequence)
  const deltaCount = currentSequence - snapshotSequence
  if (
    descriptor.transcriptId !== transcriptId ||
    descriptor.state !== 'active' ||
    deltaCount < 0 ||
    deltaCount > MAX_DELTAS ||
    !Array.isArray(descriptor.archives) ||
    descriptor.archives.length !== deltaCount + 1
  ) {
    throw new Error('Native archive descriptor has an invalid archive chain')
  }
  const ids = new Set<number>()
  return descriptor.archives.map((value, index) => {
    const archive = record(value)
    const id = positiveInteger(archive.id)
    const sizeBytes = positiveInteger(archive.sizeBytes)
    const sequence = snapshotSequence + index
    const format: NativeArchiveFormat = index === 0 ? SNAPSHOT_FORMAT : DELTA_FORMAT
    const sha256 = archive.sha256
    if (
      ids.has(id) ||
      archive.fromSequence !== (index === 0 ? 0 : sequence) ||
      archive.toSequence !== sequence ||
      archive.format !== format ||
      sizeBytes < MIN_ENCRYPTED_SEGMENT_BYTES ||
      sizeBytes > MAX_ENCRYPTED_SEGMENT_BYTES ||
      typeof sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(sha256)
    ) {
      throw new Error('Native archive descriptor has an invalid segment')
    }
    ids.add(id)
    return { id, sizeBytes, sequence, format, sha256 }
  })
}

interface NativeRestoreArchive {
  path: string
  sha256: string
  sequence: number
  format: NativeArchiveFormat
}

interface StagedNativeTranscript {
  transcriptId: string
  encryptionKey: string
  segments: NativeRestoreArchive[]
}

async function stageForHistory<T>(
  transcript: unknown,
  request: HistoryRequest,
  assertAccountStable: () => void,
  restore: (staged: StagedNativeTranscript) => Promise<T>
): Promise<T> {
  const transcriptId = address(transcript)
  assertAccountStable()
  const archives = await readArchives(request, transcriptId)
  const encryptionKey = await readEncryptionKey(request, transcriptId)
  if (!encryptionKey || !/^[A-Za-z0-9+/]{43}=$/.test(encryptionKey)) {
    throw new Error('Native archive uses an invalid encryption key')
  }
  const segments: NativeRestoreArchive[] = []
  const directory = await mkdtemp(join(tmpdir(), 'wework-native-transcript-'))
  try {
    for (const archive of archives) {
      assertAccountStable()
      const { id, sizeBytes, sequence, format, sha256 } = archive
      const path = join(directory, `${sequence}.tgz.aes256gcm`)
      await response(request, {
        path: `/wework-transcripts/${encodeURIComponent(transcriptId)}/archives/${id}/download`,
        downloadPath: path,
        downloadSizeBytes: sizeBytes,
        downloadSha256: sha256,
      })
      segments.push({ path, sha256, sequence, format })
    }
    assertAccountStable()
    return await restore({ transcriptId, encryptionKey, segments })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export function withStagedNativeTranscript<T>(
  access: Pick<ReturnType<typeof createWeworkSyncAccountAccess>, 'readHistoryForIdentity'>,
  input: unknown,
  restore: (staged: StagedNativeTranscript, accountScope: string) => Promise<T>
): Promise<T> {
  const args = record(input)
  return access.readHistoryForIdentity(
    text(args.apiBaseUrl, 2048),
    positiveInteger(args.userId),
    ({ request, assertAccountStable, accountScope }) =>
      stageForHistory(args.transcriptId, request, assertAccountStable, staged =>
        restore(staged, accountScope)
      )
  )
}
