import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { expect, test, vi } from 'vitest'
import { withStagedNativeTranscript } from './native-transcript-staging.js'
import {
  type AccountHistoryRequest,
  createWeworkSyncAccountAccess,
  readWeworkSyncResponse,
} from './wework-sync-request.js'

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }))

const key = Buffer.alloc(32, 93).toString('base64')
const bytes = Buffer.alloc(64, 13)
const sha256 = createHash('sha256').update(bytes).digest('hex')
const descriptorPath = '/wework-transcripts?nativeOnly=true&transcriptId=task-7'
const transcriptPath = '/wework-transcripts/task-7'
const identity = { apiBaseUrl: 'https://cloud.example.com/api', userId: 7, transcriptId: 'task-7' }

function fixture() {
  const descriptor = {
    transcriptId: 'task-7',
    state: 'active',
    archivedThroughSequence: 11,
    currentSequence: 12,
    archives: [
      {
        id: 2,
        fromSequence: 0,
        toSequence: 11,
        format: 'codex-snapshot.v1.tgz.aes256gcm',
        sizeBytes: bytes.length,
        sha256,
      },
      {
        id: 3,
        fromSequence: 12,
        toSequence: 12,
        format: 'codex-delta.v1.tgz.aes256gcm',
        sizeBytes: bytes.length,
        sha256,
      },
    ],
  }
  const paths: string[] = []
  let generation = 0
  const account = { apiBaseUrl: identity.apiBaseUrl, user: { id: identity.userId } }
  const request = vi.fn(
    async ({ path, downloadPath, downloadSizeBytes, downloadSha256 }: AccountHistoryRequest) => {
      if (path === descriptorPath) return { status: 200, body: { items: [descriptor] } }
      if (path === `${transcriptPath}/encryption-key`) {
        return { status: 200, body: { key, algorithm: 'aes-256-gcm' } }
      }
      if (
        !downloadPath ||
        downloadSizeBytes !== bytes.length ||
        !downloadSha256 ||
        ![
          `${transcriptPath}/archives/2/download`,
          `${transcriptPath}/archives/3/download`,
        ].includes(path)
      ) {
        throw new Error('Unexpected test archive request')
      }
      paths.push(downloadPath)
      const body = await readWeworkSyncResponse(
        new Response(bytes),
        downloadPath,
        downloadSizeBytes,
        undefined,
        downloadSha256
      )
      return { status: 200, body }
    }
  )
  const access = createWeworkSyncAccountAccess(
    async () => account,
    async () => {},
    async () => 'Bearer test-account',
    request,
    () => generation
  )
  return { access, request, paths, descriptor, changeGeneration: () => generation++ }
}

test('hands off an exact snapshot and delta and removes their private directory', async () => {
  const { access, paths } = fixture()
  const result = await withStagedNativeTranscript(
    access,
    identity,
    async (staged, accountScope) => {
      expect(accountScope).toBe((await access.accountScope()).accountScope)
      expect(staged.transcriptId).toBe('task-7')
      expect(staged.encryptionKey).toBe(key)
      expect(staged.segments.map(segment => segment.sequence)).toEqual([11, 12])
      expect(await readFile(staged.segments[1].path)).toEqual(bytes)
      return 'restored'
    }
  )
  expect(result).toBe('restored')
  await expect(readFile(paths[0])).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(dirname(paths[0]))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('rejects a gap before loading the key or downloading anything', async () => {
  const { access, request, descriptor } = fixture()
  descriptor.archives[1].fromSequence++
  const restore = vi.fn(async () => {})
  await expect(withStagedNativeTranscript(access, identity, restore)).rejects.toThrow(
    'invalid segment'
  )
  expect(request).toHaveBeenCalledOnce()
  expect(restore).not.toHaveBeenCalled()
})

test('does not fetch archives for a different signed-in account', async () => {
  const { access, request } = fixture()
  const restore = vi.fn(async () => {})
  await expect(
    withStagedNativeTranscript(access, { ...identity, userId: 8 }, restore)
  ).rejects.toMatchObject({ code: 'sync_account_changed' })
  expect(request).not.toHaveBeenCalled()
  expect(restore).not.toHaveBeenCalled()
})

test.each(['checksum', 'account'] as const)('cleans up after a %s failure', async failure => {
  const { access, request, paths, descriptor, changeGeneration } = fixture()
  if (failure === 'checksum') descriptor.archives[1].sha256 = '0'.repeat(64)
  const restore = vi.fn(async () => {})
  if (failure === 'account') {
    const send = request.getMockImplementation()!
    request.mockImplementation(async input => {
      const result = await send(input)
      if (paths.length === 2) changeGeneration()
      return result
    })
  }
  await expect(withStagedNativeTranscript(access, identity, restore)).rejects.toThrow(
    failure === 'account' ? 'account changed' : 'checksum'
  )
  expect(restore).not.toHaveBeenCalled()
  await expect(readFile(paths[0])).rejects.toMatchObject({ code: 'ENOENT' })
})
