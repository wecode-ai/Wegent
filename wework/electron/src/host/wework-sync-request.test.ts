import { describe, expect, test, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CloudCredentialError } from './cloud-credential-service.js'

import {
  createWeworkSyncAccountAccess,
  createWeworkSyncFetchInit,
  createWeworkSyncRequestSignal,
  describeWeworkSyncRequestFailure,
  normalizeWeworkSyncApiBaseUrl,
  normalizeWeworkSyncPath,
  readWeworkSyncResponse,
  requestWeworkSync,
  WEWORK_SYNC_REQUEST_TIMEOUT_MS,
} from './wework-sync-request.js'

const electronMocks = vi.hoisted(() => ({ netFetch: vi.fn<typeof fetch>() }))

vi.mock('electron', () => ({ net: { fetch: electronMocks.netFetch } }))

describe('Wework sync account scope', () => {
  const apiBaseUrl = 'https://cloud.example.com/api'

  function setup() {
    let connection: unknown = { apiBaseUrl, user: { id: 7 } }
    let generation = 0
    const verifyOwner = vi.fn<(url: string, owner: number) => Promise<void>>()
    verifyOwner.mockResolvedValue(undefined)
    const refresh = vi.fn(async (_url: string, owner: number) => `Bearer user-${owner}`)
    const send = vi.fn(async () => ({ synced: true }))
    const access = createWeworkSyncAccountAccess(
      async () => connection,
      verifyOwner,
      refresh,
      send,
      () => generation
    )
    function connect(value: unknown) {
      connection = value
      generation++
    }
    return { access, verifyOwner, refresh, send, connect }
  }

  test('keeps a canonical account scope and sends only with the bound credential', async () => {
    const { access, verifyOwner, refresh, send } = setup()
    const scope = await access.accountScope(`${apiBaseUrl}/`)
    expect(scope.accountScope).toMatch(/^[0-9a-f]{64}$/)
    expect(await access.accountScope(apiBaseUrl)).toEqual(scope)
    expect(await access.accountScope()).toEqual(scope)
    expect(verifyOwner).toHaveBeenCalledWith(apiBaseUrl, 7)
    const request = { apiBaseUrl, path: '/wework-transcripts', method: 'GET' as const }
    await expect(access.request({ ...request, ...scope })).resolves.toEqual({ synced: true })
    expect(refresh).toHaveBeenCalledWith(apiBaseUrl, 7)
    expect(send).toHaveBeenCalledWith(request, 'Bearer user-7')
  })

  test('rejects an old scope before exchanging credentials for a different account', async () => {
    const { access, connect, refresh, send } = setup()
    const scope = await access.accountScope(apiBaseUrl)
    connect({ apiBaseUrl, user: { id: 8 } })
    expect(await access.accountScope(apiBaseUrl)).not.toEqual(scope)
    await expect(
      access.request({ apiBaseUrl, ...scope, path: '/wework-transcripts', method: 'GET' })
    ).rejects.toMatchObject({ code: 'sync_account_changed' })
    expect(refresh).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  test.each([
    ['switching accounts', false],
    ['switching away and back', true],
  ])('withholds a response that arrives after %s', async (_change, switchBack) => {
    const { access, connect, send } = setup()
    const scope = await access.accountScope()
    send.mockImplementationOnce(async () => {
      connect({ apiBaseUrl, user: { id: 8 } })
      if (switchBack) connect({ apiBaseUrl, user: { id: 7 } })
      return { synced: true }
    })
    await expect(
      access.request({ ...scope, path: '/wework-transcripts', method: 'GET' })
    ).rejects.toMatchObject({ code: 'sync_account_changed' })
    expect(send).toHaveBeenCalledOnce()
    const newScope = await access.accountScope()
    await expect(
      access.request({ ...newScope, path: '/wework-transcripts', method: 'GET' })
    ).resolves.toEqual({ synced: true })
  })

  test('does not release native portable history across account changes', async () => {
    const { access, connect } = setup()
    const { accountScope } = await access.accountScope()
    const read = vi.fn(async () => {
      connect({ apiBaseUrl, user: { id: 8 } })
      return { userText: 'Private history' }
    })
    await expect(access.readForAccount(accountScope, read)).rejects.toMatchObject({
      code: 'sync_account_changed',
    })
    await expect(access.readForAccount(accountScope, read)).rejects.toMatchObject({
      code: 'sync_account_changed',
    })
    expect(read).toHaveBeenCalledOnce()
  })

  test('reports unavailable account verification before admitting a task', async () => {
    const { access, verifyOwner } = setup()
    const args = { taskId: 'new-task' }
    const admissionFailure = new Error('Owner connection closed after sending')
    const admit = vi.fn<(scope: string, params: Record<string, unknown>) => Promise<never>>()
    admit.mockRejectedValue(admissionFailure)
    verifyOwner.mockRejectedValueOnce(new Error('Cloud is offline'))
    const operation = () => access.withVerifiedAccount(scope => admit(scope, args))
    await expect(operation()).rejects.toMatchObject({
      code: 'sync_account_unavailable',
    })
    expect(admit).not.toHaveBeenCalled()

    const { accountScope } = await access.accountScope()
    await expect(operation()).rejects.toBe(admissionFailure)
    expect(admit).toHaveBeenCalledExactlyOnceWith(accountScope, args)
  })

  test('ends a history read on A to B to A even when the next request could use A again', async () => {
    const { access, connect, send } = setup()
    await expect(
      access.readHistoryForIdentity(apiBaseUrl, 7, async ({ request }) => {
        await request({ path: '/wework-transcripts' })
        connect({ apiBaseUrl, user: { id: 8 } })
        connect({ apiBaseUrl, user: { id: 7 } })
        return request({ path: '/wework-transcripts' })
      })
    ).rejects.toMatchObject({ code: 'sync_account_changed' })
    expect(send).toHaveBeenCalledOnce()
  })

  test('rejects a switch while refreshing and rejects missing native credentials', async () => {
    const { access, connect, verifyOwner, refresh, send } = setup()
    const scope = await access.accountScope(apiBaseUrl)
    refresh.mockImplementationOnce(async () => {
      connect({ apiBaseUrl, user: { id: 8 } })
      return 'Bearer previous-account'
    })
    await expect(
      access.request({ apiBaseUrl, ...scope, path: '/wework-transcripts', method: 'GET' })
    ).rejects.toMatchObject({ code: 'sync_account_changed' })
    expect(send).not.toHaveBeenCalled()
    verifyOwner.mockRejectedValueOnce(
      new CloudCredentialError('credentials_unavailable', 'No native credential')
    )
    await expect(access.accountScope(apiBaseUrl)).rejects.toMatchObject({
      code: 'sync_account_unavailable',
    })
    await expect(access.accountScope('https://another.example.com/api')).rejects.toMatchObject({
      code: 'sync_account_unavailable',
    })
    connect(null)
    await expect(access.accountScope()).rejects.toMatchObject({ code: 'sync_account_unavailable' })
  })
})

describe('Wework sync request normalization', () => {
  test('preserves allowed transcript and plugin-storage query parameters', () => {
    expect(normalizeWeworkSyncPath('/wework-transcripts?includeArchived=true')).toBe(
      '/wework-transcripts?includeArchived=true'
    )
    expect(
      normalizeWeworkSyncPath('/wework-transcripts/task-1/archives/4/turns?after=0&limit=1000')
    ).toBe('/wework-transcripts/task-1/archives/4/turns?after=0&limit=1000')
    expect(
      normalizeWeworkSyncPath(
        '/v1/dsh-plugin-storage/units/preferences/load?package=%40wegent%2Fsync'
      )
    ).toBe('/v1/dsh-plugin-storage/units/preferences/load?package=%40wegent%2Fsync')
  })

  test.each([
    'https://attacker.example/wework-transcripts',
    '//attacker.example/wework-transcripts',
    '/other-service',
    '/wework-transcripts#outside',
  ])('rejects a path outside the synchronization API: %s', path => {
    expect(() => normalizeWeworkSyncPath(path)).toThrow('Wework sync path is not allowed')
  })

  test('normalizes the API base URL without credentials, query, or hash', () => {
    expect(normalizeWeworkSyncApiBaseUrl('https://cloud.example.com/api/?ignored=1#hash')).toBe(
      'https://cloud.example.com/api'
    )
    expect(normalizeWeworkSyncApiBaseUrl('http://127.0.0.1:8000/api')).toBe(
      'http://127.0.0.1:8000/api'
    )
    expect(normalizeWeworkSyncApiBaseUrl('http://localhost:8000/api')).toBe(
      'http://localhost:8000/api'
    )
    expect(() =>
      normalizeWeworkSyncApiBaseUrl('https://user:secret@cloud.example.com/api')
    ).toThrow('Invalid Wework sync API URL')
    expect(() => normalizeWeworkSyncApiBaseUrl('http://cloud.example.com/api')).toThrow(
      'Invalid Wework sync API URL'
    )
  })

  test('bounds an unavailable backend request without blocking the desktop', async () => {
    expect(WEWORK_SYNC_REQUEST_TIMEOUT_MS).toBe(30_000)
    const signal = createWeworkSyncRequestSignal(1)
    await new Promise<void>(resolve => {
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
    expect(signal.aborted).toBe(true)
  })

  test('reports the concrete network failure without exposing request URLs', () => {
    const failure = new TypeError('fetch failed for https://cloud.example.com/private', {
      cause: new Error('connect timeout'),
    })

    expect(describeWeworkSyncRequestFailure(failure)).toBe(
      'Wework cloud request failed: fetch failed for [URL removed]: connect timeout'
    )
  })

  test('builds authenticated multipart uploads to the backend', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-sync-upload-'))
    const path = join(directory, 'segment.enc')
    await writeFile(path, 'encrypted transcript')

    const request = await createWeworkSyncFetchInit(
      {
        apiBaseUrl: 'https://cloud.example.com/api',
        path: '/wework-transcripts/task-1/segments',
        method: 'POST',
        body: { sequence: 1 },
        file: {
          path,
          name: 'segment.tgz.aes256gcm',
          contentType: 'application/octet-stream',
        },
      },
      'Bearer token'
    )

    expect(request.headers).toEqual({ authorization: 'Bearer token' })
    expect(request.body).toBeInstanceOf(FormData)
    const form = request.body as FormData
    expect(form.get('metadata')).toBe('{"sequence":1}')
    expect(await (form.get('file') as File).text()).toBe('encrypted transcript')
  })

  test('streams authenticated backend downloads to a local file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-sync-download-'))
    const path = join(directory, 'segment.enc')
    let progressEvents = 0
    const content = 'encrypted transcript'

    const body = await readWeworkSyncResponse(
      new Response(content, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      }),
      path,
      Buffer.byteLength(content),
      () => {
        progressEvents += 1
      },
      createHash('sha256').update(content).digest('hex')
    )

    expect(body).toEqual({ path })
    expect(await readFile(path, 'utf8')).toBe(content)
    expect(progressEvents).toBeGreaterThanOrEqual(2)
  })

  test('rejects backend downloads that exceed their declared size', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-sync-download-'))
    const path = join(directory, 'segment.enc')

    await expect(readWeworkSyncResponse(new Response('oversized'), path, 4)).rejects.toThrow(
      'exceeds its declared size'
    )
  })

  test('sends synchronization requests through the Chromium network stack', async () => {
    electronMocks.netFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ turns: [] }), { status: 200 })
    )

    const response = await requestWeworkSync(
      {
        apiBaseUrl: 'https://cloud.example.com/api',
        path: '/wework-transcripts/task-1/archives/4/turns?after=0',
        method: 'GET',
      },
      'Bearer token'
    )

    expect(response).toEqual({ status: 200, body: { turns: [] } })
    const [url, init] = electronMocks.netFetch.mock.calls[0]
    expect(url).toBe(
      'https://cloud.example.com/api/wework-transcripts/task-1/archives/4/turns?after=0'
    )
    expect(init?.method).toBe('GET')
    expect(init?.headers).toEqual({ authorization: 'Bearer token' })
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  test('reports transport failures without exposing the request URL', async () => {
    electronMocks.netFetch.mockRejectedValueOnce(
      new TypeError('fetch failed for https://cloud.example.com/private', {
        cause: new Error('net::ERR_CONNECTION_RESET'),
      })
    )

    await expect(
      requestWeworkSync(
        {
          apiBaseUrl: 'https://cloud.example.com/api',
          path: '/wework-transcripts/task-1/archives/4/turns?after=0',
          method: 'GET',
        },
        'Bearer token'
      )
    ).rejects.toThrow(
      'Wework cloud request failed: fetch failed for [URL removed]: net::ERR_CONNECTION_RESET'
    )
  })
})
