export interface DevicePublicKey {
  kty: 'EC'
  crv: 'P-256'
  x: string
  y: string
}

export interface AuthorizationPollResult {
  status: 'pending' | 'success' | 'declined' | 'failed'
  accessToken?: string
  tokenType?: string
  username?: string
  credentialMode?: 'desktop_refresh' | 'legacy_access_token'
  error?: string
}

export interface PreparedCloudAuthorization {
  authorizationId: string
  publicKey: DevicePublicKey
}

export interface RefreshedAccessToken {
  accessToken: string
  tokenType: string
  expiresIn: number
}

interface CloudCredentialFailure {
  ok: false
  error: {
    code: string
    message: string
    status: number | null
  }
}

interface CloudCredentialSuccess<Value> {
  ok: true
  value: Value
}

type CloudCredentialResult<Value> = CloudCredentialSuccess<Value> | CloudCredentialFailure

declare global {
  interface Window {
    weworkElectronCloudCredentials?: {
      prepareAuthorization(
        apiBaseUrl: string
      ): Promise<CloudCredentialResult<PreparedCloudAuthorization>>
      claimAuthorization(input: {
        authorizationId: string
        sessionId: string
        pollToken: string
      }): Promise<CloudCredentialResult<AuthorizationPollResult>>
      commitAuthorization(
        authorizationId: string,
        ownerUserId: number
      ): Promise<CloudCredentialResult<void>>
      discardAuthorization(authorizationId: string): Promise<CloudCredentialResult<void>>
      refreshAccessToken(
        apiBaseUrl: string,
        expectedUserId: number
      ): Promise<CloudCredentialResult<RefreshedAccessToken>>
      clear(authorizationId?: string): Promise<void>
    }
  }
}

export class DesktopCloudCredentialError extends Error {
  readonly code: string
  readonly status: number | null

  constructor(code: string, message: string, status: number | null) {
    super(message)
    this.name = 'DesktopCloudCredentialError'
    this.code = code
    this.status = status
  }
}

function bridge() {
  const value = window.weworkElectronCloudCredentials
  if (!value) throw new Error('Desktop cloud credential service is unavailable')
  return value
}

export async function prepareDesktopCloudAuthorization(
  apiBaseUrl: string
): Promise<PreparedCloudAuthorization> {
  return unwrap(await bridge().prepareAuthorization(apiBaseUrl))
}

export async function claimDesktopCloudAuthorization(input: {
  authorizationId: string
  sessionId: string
  pollToken: string
}): Promise<AuthorizationPollResult> {
  return unwrap(await bridge().claimAuthorization(input))
}

export async function refreshDesktopCloudAccessToken(
  apiBaseUrl: string,
  expectedUserId: number
): Promise<RefreshedAccessToken> {
  return unwrap(await bridge().refreshAccessToken(apiBaseUrl, expectedUserId))
}

export async function commitDesktopCloudAuthorization(
  authorizationId: string,
  ownerUserId: number
): Promise<void> {
  unwrap(await bridge().commitAuthorization(authorizationId, ownerUserId))
}

export async function discardDesktopCloudAuthorization(authorizationId: string): Promise<void> {
  unwrap(await bridge().discardAuthorization(authorizationId))
}

export async function clearDesktopCloudCredentials(authorizationId?: string): Promise<void> {
  await (authorizationId !== undefined ? bridge().clear(authorizationId) : bridge().clear())
}

function unwrap<Value>(result: CloudCredentialResult<Value>): Value {
  if (result.ok) return result.value
  throw new DesktopCloudCredentialError(
    result.error.code,
    result.error.message,
    result.error.status
  )
}
