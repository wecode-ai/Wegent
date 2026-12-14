import { readFile, writeFile } from 'node:fs/promises'
import { beforeEach, expect, test, vi } from 'vitest'
import { preparePortableSegment } from '../../../dsh/transcript-sync/portable-segment.js'
import { createPortableHistoryReader } from './portable-history.js'
import { createWeworkSyncAccountAccess, type WeworkSyncRequest } from './wework-sync-request.js'

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }))

const identity = { apiBaseUrl: 'https://cloud.example/api', userId: 7 }
const locator = { transcriptId: 'first-task', sequence: 24, turnId: 'turn-24' }
const content = { userText: 'Question', assistantText: 'Answer', status: 'completed' }
const encryptionKey = Buffer.alloc(32, 7).toString('base64')
const segment = preparePortableSegment({ ...locator, turn: content, encryptionKey })
const manifest = {
  transcriptId: locator.transcriptId,
  archives: [
    {
      id: 5,
      fromSequence: locator.sequence,
      toSequence: locator.sequence,
      format: segment.format,
      sha256: segment.sha256,
      sizeBytes: segment.sizeBytes,
    },
  ],
}

let owner: number
const updateOwner = (value: number) => {
  owner = value
}
const verify = vi.fn(async () => {})
const refresh = vi.fn(async (_url: string, id: number) => `Bearer user-${id}`)
const send = vi.fn<(request: WeworkSyncRequest, authorization: string) => Promise<unknown>>()
const access = createWeworkSyncAccountAccess(
  async () => ({ apiBaseUrl: identity.apiBaseUrl, user: { id: owner } }),
  verify,
  refresh,
  send,
  () => 0
)
const history = createPortableHistoryReader(access)
const reply = (body: unknown) => ({ status: 200, body })

beforeEach(() => {
  updateOwner(7)
  verify.mockClear()
  refresh.mockClear()
  send.mockReset()
})

test('lists a bounded page for the active account without returning arbitrary server fields', async () => {
  send.mockResolvedValue(
    reply({
      items: [
        {
          transcriptId: locator.transcriptId,
          currentSequence: 24,
          updatedAt: '2026-12-04T01:00:30Z',
          hidden: 'Server-only value',
        },
      ],
      nextCursor: '123',
    })
  )
  await expect(history.list({ ...identity, before: '124' })).resolves.toEqual({
    items: [
      {
        transcriptId: locator.transcriptId,
        currentSequence: 24,
        updatedAt: '2026-12-04T01:00:30Z',
        title: null,
      },
    ],
    nextCursor: '123',
  })
  expect(send).toHaveBeenCalledExactlyOnceWith(
    {
      apiBaseUrl: identity.apiBaseUrl,
      path: '/wework-transcripts/portable-history/page?limit=25&before=124',
      method: 'GET',
    },
    'Bearer user-7'
  )
  updateOwner(8)
  await expect(history.list(identity)).rejects.toMatchObject({ code: 'sync_account_changed' })
  expect(send).toHaveBeenCalledOnce()
})

test('decrypts previews with one account key request and isolates an unreadable preview', async () => {
  const raw = {
    currentSequence: 1,
    updatedAt: '2026-12-04T01:00:30Z',
  }
  const encrypted = preparePortableSegment({
    ...locator,
    sequence: 1,
    turn: content,
    encryptionKey,
  }).encryptedPreview
  expect(encrypted).toBeTruthy()
  send.mockResolvedValueOnce(
    reply({
      items: [
        { ...raw, transcriptId: locator.transcriptId, encryptedPreview: encrypted },
        { ...raw, transcriptId: 'another-task', encryptedPreview: encrypted },
      ],
      nextCursor: null,
    })
  )
  send.mockResolvedValueOnce(reply({ algorithm: 'aes-256-gcm', key: encryptionKey }))
  await expect(history.list(identity)).resolves.toEqual({
    items: [
      { ...raw, transcriptId: locator.transcriptId, title: content.userText },
      { ...raw, transcriptId: 'another-task', title: null },
    ],
    nextCursor: null,
  })
  expect(send).toHaveBeenCalledTimes(2)
})

test('decrypts an exact turn and removes the download even if the account changes before release', async () => {
  let path: string | undefined
  let switchDuringDownload = false
  send.mockImplementation(async request => {
    switch (request.path) {
      case '/wework-transcripts/first-task?portableArchiveSequence=24':
        return reply(manifest)
      case '/wework-transcripts/first-task/turns?after=23&limit=1':
        return reply({ turns: [{ sequence: locator.sequence, turnId: locator.turnId }] })
      case '/wework-transcripts/first-task/encryption-key':
        return reply({ algorithm: 'aes-256-gcm', key: encryptionKey })
      case '/wework-transcripts/first-task/archives/5/download':
        path = request.downloadPath
        expect(path).toBeTruthy()
        expect(request.downloadSizeBytes).toBe(segment.sizeBytes)
        await writeFile(path!, segment.bytes)
        if (switchDuringDownload) updateOwner(8)
        return reply({ path })
      default:
        throw new Error('Unexpected cloud history request')
    }
  })
  await expect(history.read({ ...identity, ...locator })).resolves.toEqual({
    ...locator,
    ...content,
  })
  expect(send).toHaveBeenCalledTimes(4)
  await expect(readFile(path!)).rejects.toMatchObject({ code: 'ENOENT' })
  switchDuringDownload = true
  await expect(history.read({ ...identity, ...locator })).rejects.toMatchObject({
    code: 'sync_account_changed',
  })
  await expect(readFile(path!)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('treats an unavailable conversation as empty and refuses malformed archive identity', async () => {
  send.mockResolvedValueOnce({ status: 404, body: {} })
  await expect(history.read({ ...identity, ...locator })).resolves.toBeNull()
  send.mockResolvedValueOnce(reply({ ...manifest, transcriptId: 'different-task' }))
  await expect(history.read({ ...identity, ...locator })).rejects.toThrow(/does not match/)
})
