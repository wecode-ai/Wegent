import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PORTABLE_TURN_FORMAT,
  readPortablePreview,
  readPortableSegment,
} from './portable-segment.mjs'
import type { createWeworkSyncAccountAccess } from './wework-sync-request.js'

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

type AccountAccess = Pick<
  ReturnType<typeof createWeworkSyncAccountAccess>,
  'readHistoryForIdentity'
>
async function page(request: HistoryRequest, before?: string) {
  const query = new URLSearchParams({ limit: '25' })
  if (before) query.set('before', before)
  const result = record(
    await response(request, { path: `/wework-transcripts/portable-history/page?${query}` })
  )
  if (!Array.isArray(result.items) || result.items.length > 25) {
    throw new Error('Invalid synchronized history page')
  }
  const items = result.items.map(raw => {
    const item = record(raw)
    return {
      transcriptId: address(item.transcriptId),
      currentSequence: positiveInteger(item.currentSequence),
      updatedAt: text(item.updatedAt, 100),
      encryptedPreview:
        typeof item.encryptedPreview === 'string' && item.encryptedPreview.length <= 768
          ? item.encryptedPreview
          : null,
    }
  })
  const firstPreview = items.find(item => item.encryptedPreview)
  const encryptionKey = firstPreview
    ? await readEncryptionKey(request, firstPreview.transcriptId, true)
    : null
  return {
    items: items.map(({ encryptedPreview, ...item }) => ({
      ...item,
      title: readTitle(item.transcriptId, encryptedPreview, encryptionKey),
    })),
    nextCursor: result.nextCursor === null ? null : text(result.nextCursor, 100),
  }
}

function readTitle(
  transcriptId: string,
  encryptedPreview: string | null,
  encryptionKey: string | null
) {
  if (!encryptedPreview || !encryptionKey) return null
  try {
    return readPortablePreview({ transcriptId, encryptedPreview, encryptionKey })
  } catch {
    // An unreadable preview must not hide the conversation or the rest of its page.
    return null
  }
}

async function loadTurn(request: HistoryRequest, transcriptId: string, sequence: number) {
  const path = `/wework-transcripts/${encodeURIComponent(transcriptId)}`
  const manifest = await response(
    request,
    { path: `${path}?portableArchiveSequence=${sequence}` },
    true
  )
  if (manifest === null) return null
  const { archives, transcriptId: manifestId } = record(manifest)
  if (Array.isArray(archives) && archives.length === 0) return null
  if (!Array.isArray(archives) || archives.length !== 1 || manifestId !== transcriptId) {
    throw new Error('Cloud history does not match the requested conversation')
  }
  const archive = record(archives[0])
  if (
    archive.format !== PORTABLE_TURN_FORMAT ||
    archive.fromSequence !== sequence ||
    archive.toSequence !== sequence
  ) {
    throw new Error('Cloud history does not match the requested turn')
  }
  const archiveId = positiveInteger(archive.id)
  const sizeBytes = positiveInteger(archive.sizeBytes)
  if (sizeBytes > MAX_ENCRYPTED_SEGMENT_BYTES) throw new Error('Cloud history is too large')
  const sha256 = text(archive.sha256, 64)
  const { turns } = record(
    await response(request, { path: `${path}/turns?after=${sequence - 1}&limit=1` })
  )
  if (!Array.isArray(turns) || turns.length !== 1 || record(turns[0]).sequence !== sequence) {
    throw new Error('Cloud history does not match the requested turn')
  }
  const turnId = address(record(turns[0]).turnId)
  const encryptionKey = await readEncryptionKey(request, transcriptId)
  if (!encryptionKey) return null
  const directory = await mkdtemp(join(tmpdir(), 'wework-portable-history-'))
  const downloadPath = join(directory, 'turn.aes256gcm')
  try {
    await response(request, {
      path: `${path}/archives/${archiveId}/download`,
      downloadPath,
      downloadSizeBytes: sizeBytes,
    })
    const content = readPortableSegment({
      transcriptId,
      sequence,
      turnId,
      format: PORTABLE_TURN_FORMAT,
      sizeBytes,
      sha256,
      bytes: await readFile(downloadPath),
      encryptionKey,
    })
    return { transcriptId, sequence, turnId, ...content }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export function createPortableHistoryReader(access: AccountAccess) {
  return {
    list(input: unknown) {
      const args = record(input)
      const before = args.before === undefined ? undefined : text(args.before, 100)
      return access.readHistoryForIdentity(
        text(args.apiBaseUrl, 2048),
        positiveInteger(args.userId),
        ({ request }) => page(request, before)
      )
    },
    read(input: unknown) {
      const args = record(input)
      const transcriptId = address(args.transcriptId)
      const sequence = positiveInteger(args.sequence)
      return access.readHistoryForIdentity(
        text(args.apiBaseUrl, 2048),
        positiveInteger(args.userId),
        ({ request }) => loadTurn(request, transcriptId, sequence)
      )
    },
  }
}
