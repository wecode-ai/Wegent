import {
  resolveRunnerSelectionBody,
  runnerSelectionRequest,
} from '@wegent/collaboration/runner-selection'
import { removeToken } from './auth'
import { redirectToLogin } from '@/features/auth/redirect'
import { createRequestId } from '@/lib/request-id'
import { recordNetworkDiagnostic } from '@/lib/feedbackDiagnostics'

const SLOW_HTTP_REQUEST_MS = 5000

// Only the credential that was actually sent can lose its session on a 401.
const rejectedTokens = new Map<string, () => void>()
export function observeTokenRejection(token: string, onRejected: () => void) {
  rejectedTokens.set(token, onRejected)
  return () => {
    if (rejectedTokens.get(token) === onRejected) rejectedTokens.delete(token)
  }
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function transportName(): 'fetch' {
  return 'fetch'
}

function errorDetails(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.cause ? { cause: String(error.cause) } : {}),
    }
  }
  return { message: String(error) }
}

interface HttpRequestLogContext {
  requestId: string
  method: string
  baseUrl: string
  endpoint: string
  startedAt: number
}

interface HttpResponseDiagnostics {
  response: Response
  logContext: HttpRequestLogContext
  backendRequestId: string | null
  onRejected?: () => void
}

interface HttpFetchOptions {
  token: string | null
  signal?: AbortSignal
  contentType?: string | null
}

function requestLogFields(
  context: HttpRequestLogContext,
  fields: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    request_id: context.requestId,
    method: context.method,
    baseUrl: context.baseUrl,
    endpoint: context.endpoint,
    elapsedMs: Math.round(nowMs() - context.startedAt),
    transport: transportName(),
    ...fields,
  }
}

function requestUrl(baseUrl: string, endpoint: string): string {
  const rawUrl = `${baseUrl}${endpoint}`
  return rawUrl
}

function httpFetch(): typeof fetch {
  return globalThis.fetch.bind(globalThis)
}

export class ApiError extends Error {
  status: number
  errorCode?: string | number
  detail?: unknown

  constructor(message: string, status: number, errorCode?: string | number, detail?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.errorCode = errorCode
    this.detail = detail
  }
}

export interface HttpClientOptions {
  /** Never log or expose a server error body that may echo submitted secrets. */
  sensitive?: boolean
  baseUrl: string
  getToken?: () => string | null
  redirectOnUnauthorized?: boolean
  signal?: AbortSignal
}

export interface HttpRequestOptions {
  redirectOnUnauthorized?: boolean
  expectedErrorStatuses?: readonly number[]
  signal?: AbortSignal
  headers?: HeadersInit
  cache?: RequestCache
}

export interface HttpClient {
  getCacheScope?(): unknown
  get<T>(endpoint: string, options?: HttpRequestOptions): Promise<T>
  getBlob(endpoint: string): Promise<Blob>
  post<T>(endpoint: string, data?: unknown, options?: HttpRequestOptions): Promise<T>
  put<T>(endpoint: string, data?: unknown, options?: HttpRequestOptions): Promise<T>
  patch<T>(endpoint: string, data?: unknown, options?: HttpRequestOptions): Promise<T>
  delete<T>(endpoint: string, data?: unknown, options?: HttpRequestOptions): Promise<T>
}

function defaultGetToken(): string | null {
  return localStorage.getItem('auth_token')
}

async function parseError(response: Response): Promise<ApiError> {
  const errorText = await response.text()
  let message = errorText
  let errorCode: string | number | undefined
  let detail: unknown

  try {
    const json = JSON.parse(errorText)
    detail = json.errors ? { detail: json.detail, errors: json.errors } : json.detail
    if (typeof json.detail === 'string') {
      message = json.detail
    } else if (Array.isArray(json.detail) && json.detail.length > 0) {
      const first = json.detail[0]
      if (first && typeof first === 'object' && typeof first.msg === 'string') {
        message = first.msg
      }
    } else if (json.detail && typeof json.detail === 'object') {
      if (typeof json.detail.message === 'string') {
        message = json.detail.message
      }
      if (json.detail.error_code || json.detail.code) {
        errorCode = json.detail.error_code ?? json.detail.code
      }
    }
    if (json.error_code) {
      errorCode = json.error_code
    }
    if (json.error && typeof json.error === 'object') {
      detail = json.error
      if (typeof json.error.message === 'string') {
        message = json.error.message
      }
      if (json.error.code || json.error.error_code) {
        errorCode = json.error.code ?? json.error.error_code
      }
    }
  } catch {
    message = errorText || `HTTP ${response.status}`
  }

  return new ApiError(message, response.status, errorCode, detail)
}

export function createHttpClient(options: HttpClientOptions): HttpClient & {
  requestJson<T>(endpoint: string, init?: RequestInit): Promise<T>
} {
  const getToken = options.getToken ?? defaultGetToken
  let cacheToken: string | null | undefined
  let cacheScope = 0

  async function fetchWithDiagnostics(
    endpoint: string,
    init: RequestInit,
    fetchOptions: HttpFetchOptions
  ): Promise<HttpResponseDiagnostics> {
    const { token } = fetchOptions
    const onRejected = token && rejectedTokens.size ? rejectedTokens.get(token) : undefined
    const signal =
      fetchOptions.signal && options.signal && fetchOptions.signal !== options.signal
        ? AbortSignal.any([options.signal, fetchOptions.signal])
        : (fetchOptions.signal ?? options.signal)
    const isFormData = init.body instanceof FormData
    const method = init.method ?? 'GET'
    const startedAt = nowMs()
    const requestId = createRequestId('wework-http')
    if (
      (import.meta.env.MODE === 'e2e' || import.meta.env.VITE_WEWORK_E2E === 'true') &&
      method === 'GET'
    ) {
      const board = /^\/v1\/cloud-projects\/([^/]+)\/board-snapshot$/.exec(endpoint)
      if (board) {
        console.info(
          '[wework-board-read] ' +
            JSON.stringify({ requestId, projectId: board[1], timestampMs: Date.now() })
        )
      }
    }
    const diagnosticPath = endpoint.replace(
      /^\/v1\/workbench-sessions\/[^/]+/,
      '/v1/workbench-sessions/:session'
    )
    const logContext = {
      requestId,
      method,
      baseUrl: options.baseUrl,
      endpoint: diagnosticPath,
      startedAt,
    }
    const slowTimer = window.setTimeout(() => {
      console.warn(
        `[Wework] HTTP ${method} ${diagnosticPath} is still pending after ${SLOW_HTTP_REQUEST_MS}ms.`,
        requestLogFields(logContext, { phase: 'waiting_for_response' })
      )
    }, SLOW_HTTP_REQUEST_MS)
    console.debug(
      `[Wework] HTTP ${method} ${diagnosticPath} started.`,
      requestLogFields(logContext, { phase: 'request_started' })
    )
    let response: Response
    try {
      response = await httpFetch()(requestUrl(options.baseUrl, endpoint), {
        ...init,
        ...(signal ? { signal } : {}),
        headers: {
          ...(fetchOptions.contentType === undefined
            ? isFormData
              ? {}
              : { 'Content-Type': 'application/json' }
            : fetchOptions.contentType
              ? { 'Content-Type': fetchOptions.contentType }
              : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...init.headers,
          'X-Request-ID': requestId,
        },
      })
    } catch (error) {
      window.clearTimeout(slowTimer)
      const report = signal?.aborted ? console.debug : console.warn
      report(
        `[Wework] HTTP ${method} ${diagnosticPath} ${signal?.aborted ? 'cancelled' : 'failed'}.`,
        requestLogFields(logContext, {
          phase: 'transport',
          error: errorDetails(error),
        })
      )
      if (!signal?.aborted) {
        recordNetworkDiagnostic({
          kind: 'http_network_error',
          method,
          path: diagnosticPath,
          requestId,
          elapsedMs: nowMs() - startedAt,
          message: error instanceof Error ? error.message : String(error),
        })
      }
      throw error
    }
    window.clearTimeout(slowTimer)
    const elapsedMs = Math.round(nowMs() - startedAt)
    const backendRequestId = response.headers?.get?.('X-Request-ID') || null
    console.debug(
      `[Wework] HTTP ${method} ${diagnosticPath} completed in ${elapsedMs}ms.`,
      requestLogFields(logContext, {
        phase: 'response_received',
        status: response.status,
        backend_request_id: backendRequestId,
      })
    )
    if (elapsedMs >= SLOW_HTTP_REQUEST_MS) {
      console.warn(
        `[Wework] HTTP ${method} ${diagnosticPath} completed slowly in ${elapsedMs}ms.`,
        requestLogFields(logContext, {
          phase: 'response_received',
          status: response.status,
          backend_request_id: backendRequestId,
          serverTiming: response.headers?.get?.('Server-Timing') || null,
        })
      )
      recordNetworkDiagnostic({
        kind: 'http_slow',
        method,
        path: diagnosticPath,
        requestId,
        backendRequestId,
        status: response.status,
        elapsedMs,
      })
    }

    return { response, logContext, backendRequestId, onRejected }
  }

  async function parseAndLogHttpError(
    response: Response,
    diagnostics: HttpResponseDiagnostics,
    expected = false
  ): Promise<ApiError> {
    const error = options.sensitive
      ? new ApiError(`HTTP ${response.status}`, response.status)
      : await parseError(response)
    if (response.status === 401) diagnostics.onRejected?.()
    const report = expected ? console.debug : console.warn
    report(
      `[Wework] HTTP ${diagnostics.logContext.method} ${diagnostics.logContext.endpoint} returned ${response.status}.`,
      requestLogFields(diagnostics.logContext, {
        phase: 'http_error',
        status: response.status,
        backend_request_id: diagnostics.backendRequestId,
        error: errorDetails(error),
      })
    )
    if (!expected) {
      recordNetworkDiagnostic({
        kind: 'http_error',
        method: diagnostics.logContext.method,
        path: diagnostics.logContext.endpoint,
        requestId: diagnostics.logContext.requestId,
        backendRequestId: diagnostics.backendRequestId,
        status: response.status,
        errorCode: error.errorCode ?? null,
        elapsedMs: nowMs() - diagnostics.logContext.startedAt,
      })
    }
    return error
  }

  async function request<T>(
    endpoint: string,
    init: RequestInit,
    requestOptions: HttpRequestOptions = {},
    selectionAttempted = false
  ): Promise<T> {
    const diagnostics = await fetchWithDiagnostics(
      endpoint,
      {
        ...init,
        ...(requestOptions.cache ? { cache: requestOptions.cache } : {}),
      },
      {
        token: getToken(),
        signal: requestOptions.signal,
      }
    )
    const { response } = diagnostics

    if (!response.ok) {
      const error = await parseAndLogHttpError(
        response,
        diagnostics,
        requestOptions.expectedErrorStatuses?.includes(response.status)
      )
      const redirectOnUnauthorized =
        requestOptions.redirectOnUnauthorized ?? options.redirectOnUnauthorized ?? true
      if (response.status === 401 && redirectOnUnauthorized && !diagnostics.onRejected) {
        removeToken()
        redirectToLogin()
      }
      const selectionRequest = runnerSelectionRequest(error)
      if (
        !selectionAttempted &&
        selectionRequest &&
        typeof init.body === 'string' &&
        ['POST', 'PATCH'].includes(init.method ?? '')
      ) {
        const body = await resolveRunnerSelectionBody(error, JSON.parse(init.body))
        return request<T>(endpoint, { ...init, body: JSON.stringify(body) }, requestOptions, true)
      }
      throw error
    }

    if (response.status === 204) {
      return null as T
    }

    return response.json() as Promise<T>
  }

  function get<T>(endpoint: string, requestOptions: HttpRequestOptions = {}): Promise<T> {
    return request<T>(endpoint, { method: 'GET', headers: requestOptions.headers }, requestOptions)
  }

  async function getBlob(endpoint: string): Promise<Blob> {
    const diagnostics = await fetchWithDiagnostics(
      endpoint,
      {},
      {
        token: getToken(),
        contentType: null,
      }
    )
    if (!diagnostics.response.ok) {
      throw await parseAndLogHttpError(diagnostics.response, diagnostics)
    }
    const blob = await diagnostics.response.blob()
    if (blob.type) {
      return blob
    }

    const contentType = diagnostics.response.headers.get('Content-Type')?.split(';', 1)[0]?.trim()
    return contentType ? new Blob([blob], { type: contentType }) : blob
  }

  return {
    requestJson: (endpoint, init = {}) =>
      request(endpoint, init, { signal: init.signal ?? undefined }),
    getCacheScope() {
      const token = getToken()
      if (cacheToken !== token) {
        cacheToken = token
        cacheScope++
      }
      return cacheScope
    },
    get,
    getBlob,
    post: (endpoint, data, requestOptions = {}) =>
      request(
        endpoint,
        {
          method: 'POST',
          headers: requestOptions.headers,
          body:
            data === undefined ? undefined : data instanceof FormData ? data : JSON.stringify(data),
        },
        requestOptions
      ),
    put: (endpoint, data, requestOptions = {}) =>
      request(
        endpoint,
        {
          method: 'PUT',
          headers: requestOptions.headers,
          body:
            data === undefined ? undefined : data instanceof FormData ? data : JSON.stringify(data),
        },
        requestOptions
      ),
    patch: (endpoint, data, requestOptions = {}) =>
      request(
        endpoint,
        {
          method: 'PATCH',
          headers: requestOptions.headers,
          body:
            data === undefined ? undefined : data instanceof FormData ? data : JSON.stringify(data),
        },
        requestOptions
      ),
    delete: (endpoint, data, requestOptions = {}) =>
      request(
        endpoint,
        {
          method: 'DELETE',
          headers: requestOptions.headers,
          body: data === undefined ? undefined : JSON.stringify(data),
        },
        requestOptions
      ),
  }
}
