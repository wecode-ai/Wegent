import { CloudCredentialError } from './cloud-credential-service.js'
import { cloudFetch } from './cloud-http.js'
import { createDownloadInactivityTimeout } from '../runtime/download-timeout.js'
import { createWriteStream, openAsBlob } from 'node:fs'
import { createHash } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { HostCapabilityError } from './capability-router.js'
import { requireCloudCredentialOwner } from './cloud-connection-profile.js'

const REQUEST_ORIGIN = 'https://wework-sync.local'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost'])
export const WEWORK_SYNC_REQUEST_TIMEOUT_MS = 30_000

export interface WeworkSyncRequest {
  apiBaseUrl: string
  path: string
  method: 'GET' | 'POST' | 'PUT'
  body?: unknown
  downloadPath?: string
  downloadSizeBytes?: number
  downloadSha256?: string
  file?: {
    path: string
    name: string
    contentType: string
  }
}

export type ScopedWeworkSyncRequest = WeworkSyncRequest & { accountScope: string }
export type AccountHistoryRequest = Omit<WeworkSyncRequest, 'apiBaseUrl' | 'method'>
type VerifiedHistoryAccess = {
  accountScope: string
  request: (input: AccountHistoryRequest) => Promise<unknown>
  assertAccountStable: () => void
}

function syncAccountScope(apiBaseUrl: string, owner: number): string {
  return createHash('sha256')
    .update(JSON.stringify(['wework-sync-account-v1', apiBaseUrl, owner]))
    .digest('hex')
}

export function createWeworkSyncAccountAccess(
  readConnection: () => Promise<unknown>,
  verifyOwner: (apiBaseUrl: string, owner: number) => Promise<void>,
  refreshAuthorization: (apiBaseUrl: string, owner: number) => Promise<string>,
  send: (request: WeworkSyncRequest, authorization: string) => Promise<unknown>,
  accountGeneration: () => number | null
) {
  function accountFence() {
    const generation = accountGeneration()
    if (generation === null) {
      throw new HostCapabilityError(
        'sync_account_unavailable',
        'Wework sync account is unavailable'
      )
    }
    return () => {
      if (accountGeneration() !== generation) {
        throw new HostCapabilityError('sync_account_changed', 'Wework sync account changed')
      }
    }
  }

  async function readScope(apiBaseUrl: string) {
    const connection = await readConnection()
    let owner: number
    try {
      owner = requireCloudCredentialOwner(connection, apiBaseUrl)
    } catch {
      throw new HostCapabilityError(
        'sync_account_unavailable',
        'Wework sync account is unavailable'
      )
    }
    const accountScope = syncAccountScope(apiBaseUrl, owner)
    return { owner, accountScope }
  }
  async function requireScope(apiBaseUrl: string, expected: string) {
    const scope = await readScope(apiBaseUrl)
    if (scope.accountScope !== expected) {
      throw new HostCapabilityError('sync_account_changed', 'Wework sync account changed')
    }
    return scope
  }
  async function accountScope(url?: string): Promise<{ accountScope: string; apiBaseUrl: string }> {
    const assertAccountStable = accountFence()
    const savedUrl =
      url ?? ((await readConnection()) as { apiBaseUrl?: unknown } | null)?.apiBaseUrl
    if (typeof savedUrl !== 'string' || !savedUrl.trim()) {
      throw new HostCapabilityError(
        'sync_account_unavailable',
        'Wework sync account is unavailable'
      )
    }
    const apiBaseUrl = normalizeWeworkSyncApiBaseUrl(savedUrl)
    const { owner, accountScope } = await readScope(apiBaseUrl)
    assertAccountStable()
    try {
      await verifyOwner(apiBaseUrl, owner)
    } catch (error) {
      if (
        error instanceof CloudCredentialError &&
        ['credentials_unavailable', 'cloud_auth_expired'].includes(error.code)
      ) {
        throw new HostCapabilityError(
          'sync_account_unavailable',
          'Wework sync account is unavailable'
        )
      }
      throw error
    }
    await requireScope(apiBaseUrl, accountScope)
    assertAccountStable()
    return { accountScope, apiBaseUrl }
  }
  async function request({ accountScope, ...request }: ScopedWeworkSyncRequest) {
    const assertAccountStable = accountFence()
    const apiBaseUrl = normalizeWeworkSyncApiBaseUrl(request.apiBaseUrl)
    const { owner } = await requireScope(apiBaseUrl, accountScope)
    assertAccountStable()
    const authorization = await refreshAuthorization(apiBaseUrl, owner)
    await requireScope(apiBaseUrl, accountScope)
    assertAccountStable()
    const response = await send({ ...request, apiBaseUrl }, authorization)
    await requireScope(apiBaseUrl, accountScope)
    assertAccountStable()
    return response
  }
  return {
    accountScope,
    async withVerifiedAccount<T>(operation: (accountScope: string) => Promise<T>) {
      let scope: string
      try {
        const assertAccountStable = accountFence()
        scope = (await accountScope()).accountScope
        assertAccountStable()
      } catch {
        // Local operations remain available when cloud account binding is unavailable.
        throw new HostCapabilityError(
          'sync_account_unavailable',
          'Wework sync account is unavailable'
        )
      }
      return operation(scope)
    },
    async readForAccount<T>(expectedScope: string, read: () => Promise<T>) {
      const assertAccountStable = accountFence()
      const current = await accountScope()
      if (current.accountScope !== expectedScope) {
        throw new HostCapabilityError('sync_account_changed', 'Wework sync account changed')
      }
      assertAccountStable()
      const response = await read()
      await requireScope(current.apiBaseUrl, expectedScope)
      assertAccountStable()
      return response
    },
    async readHistoryForIdentity<T>(
      url: string,
      owner: number,
      read: (history: VerifiedHistoryAccess) => Promise<T>
    ) {
      const assertAccountStable = accountFence()
      const apiBaseUrl = normalizeWeworkSyncApiBaseUrl(url)
      const expectedScope = syncAccountScope(apiBaseUrl, owner)
      await requireScope(apiBaseUrl, expectedScope)
      assertAccountStable()
      await verifyOwner(apiBaseUrl, owner)
      assertAccountStable()
      const requestForIdentity = async (input: AccountHistoryRequest) => {
        assertAccountStable()
        const result = await request({
          ...input,
          accountScope: expectedScope,
          apiBaseUrl,
          method: 'GET',
        })
        assertAccountStable()
        return result
      }
      const response = await read({
        accountScope: expectedScope,
        request: requestForIdentity,
        assertAccountStable,
      })
      await requireScope(apiBaseUrl, expectedScope)
      assertAccountStable()
      return response
    },
    request,
  }
}

export async function readWeworkSyncResponse(
  response: Response,
  downloadPath?: string,
  downloadSizeBytes?: number,
  onDownloadProgress?: () => void,
  downloadSha256?: string
): Promise<unknown> {
  if (downloadPath && response.ok) {
    if (!response.body) {
      throw new CloudCredentialError('request_failed', 'Wework sync download body is missing')
    }
    if (
      typeof downloadSizeBytes !== 'number' ||
      !Number.isSafeInteger(downloadSizeBytes) ||
      downloadSizeBytes < 1
    ) {
      throw new CloudCredentialError('request_failed', 'Wework sync download size is invalid')
    }
    const expectedSizeBytes = downloadSizeBytes
    const checksum = downloadSha256 === undefined ? null : createHash('sha256')
    let receivedBytes = 0
    onDownloadProgress?.()
    const verifyDownload = new Transform({
      transform(chunk, _encoding, callback) {
        receivedBytes += chunk.length
        if (receivedBytes > expectedSizeBytes) {
          callback(
            new CloudCredentialError(
              'request_failed',
              'Wework sync download exceeds its declared size'
            )
          )
          return
        }
        checksum?.update(chunk)
        onDownloadProgress?.()
        callback(null, chunk)
      },
      flush(callback) {
        if (receivedBytes !== expectedSizeBytes) {
          callback(
            new CloudCredentialError(
              'request_failed',
              'Wework sync download does not match its declared size'
            )
          )
          return
        }
        if (checksum && checksum.digest('hex') !== downloadSha256) {
          callback(
            new CloudCredentialError(
              'request_failed',
              'Wework sync download checksum does not match'
            )
          )
          return
        }
        callback()
      },
    })
    await pipeline(
      Readable.from(response.body as AsyncIterable<Uint8Array>),
      verifyDownload,
      createWriteStream(downloadPath, { mode: 0o600 })
    )
    return { path: downloadPath }
  }
  const text = await response.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export function createWeworkSyncRequestSignal(
  timeoutMs = WEWORK_SYNC_REQUEST_TIMEOUT_MS
): AbortSignal {
  return AbortSignal.timeout(timeoutMs)
}

export function describeWeworkSyncRequestFailure(error: unknown): string {
  const messages: string[] = []
  let current = error
  while (current instanceof Error && messages.length < 3) {
    const message = current.message
      .replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/gi, '[URL removed]')
      .trim()
    if (message && messages[messages.length - 1] !== message) messages.push(message)
    current = current.cause
  }
  return `Wework cloud request failed${messages.length ? `: ${messages.join(': ')}` : ''}`
}

export function normalizeWeworkSyncApiBaseUrl(value: string): string {
  const url = new URL(value.trim())
  const secureTransport =
    url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))
  if (!secureTransport || url.username || url.password) {
    throw new CloudCredentialError('request_failed', 'Invalid Wework sync API URL')
  }
  url.pathname = url.pathname.replace(/\/+$/, '')
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/$/, '')
}

export function normalizeWeworkSyncPath(value: string): string {
  const input = value.trim()
  if (!input.startsWith('/') || input.startsWith('//') || input.includes('#')) {
    throw pathNotAllowed()
  }
  const url = new URL(input, REQUEST_ORIGIN)
  if (
    url.origin !== REQUEST_ORIGIN ||
    (!(url.pathname === '/wework-transcripts' || url.pathname.startsWith('/wework-transcripts/')) &&
      !url.pathname.startsWith('/v1/dsh-plugin-storage/'))
  ) {
    throw pathNotAllowed()
  }
  return `${url.pathname}${url.search}`
}

export async function createWeworkSyncFetchInit(
  request: WeworkSyncRequest,
  authorization: string,
  signal?: AbortSignal
): Promise<RequestInit> {
  if (request.file) {
    if (request.body === undefined) {
      throw new CloudCredentialError('request_failed', 'Wework sync upload metadata is missing')
    }
    const form = new FormData()
    form.append('metadata', JSON.stringify(request.body))
    form.append(
      'file',
      await openAsBlob(request.file.path, { type: request.file.contentType }),
      request.file.name
    )
    return {
      method: request.method,
      signal: signal ?? createWeworkSyncRequestSignal(10 * 60 * 1000),
      headers: { authorization },
      body: form,
    }
  }
  return {
    method: request.method,
    signal: signal ?? createWeworkSyncRequestSignal(),
    headers: {
      authorization,
      ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
  }
}

export async function requestWeworkSync(
  request: WeworkSyncRequest,
  authorization: string,
  fetchImplementation: typeof fetch = cloudFetch
): Promise<{ status: number; body: unknown }> {
  const apiBaseUrl = normalizeWeworkSyncApiBaseUrl(request.apiBaseUrl)
  const path = normalizeWeworkSyncPath(request.path)
  const downloadTimeout = request.downloadPath
    ? createDownloadInactivityTimeout(WEWORK_SYNC_REQUEST_TIMEOUT_MS)
    : null
  try {
    let response: Response
    try {
      response = await fetchImplementation(
        `${apiBaseUrl}${path}`,
        await createWeworkSyncFetchInit(request, authorization, downloadTimeout?.signal)
      )
    } catch (error) {
      // Report the concrete transport failure without leaking the request URL.
      throw new CloudCredentialError('request_failed', describeWeworkSyncRequestFailure(error))
    }
    const body = await readWeworkSyncResponse(
      response,
      request.downloadPath,
      request.downloadSizeBytes,
      downloadTimeout?.refresh,
      request.downloadSha256
    )
    return { status: response.status, body }
  } finally {
    downloadTimeout?.clear()
  }
}

function pathNotAllowed(): CloudCredentialError {
  return new CloudCredentialError('request_failed', 'Wework sync path is not allowed')
}
