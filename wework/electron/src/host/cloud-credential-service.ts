import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign as signBytes,
} from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { systemSecretProtection, type SecretProtection } from './secret-protection.js'
import { protectedCredentialDirectory } from './credential-storage-paths.js'

const CLOUD_CREDENTIAL_REQUEST_TIMEOUT_MS = 30_000

interface CredentialEnvelope {
  version?: number
  ciphertext?: string | null
}

interface StoredCloudCredential {
  version: 2
  apiBaseUrl: string
  publicKey: DevicePublicKey
  privateKey: string
  refreshToken: string
  ownerUserId?: number
}

export interface DevicePublicKey {
  kty: 'EC'
  crv: 'P-256'
  x: string
  y: string
}

export interface AuthorizationPollInput {
  authorizationId: string
  sessionId: string
  pollToken: string
}

export interface PreparedCloudAuthorization {
  authorizationId: string
  publicKey: DevicePublicKey
}

interface CloudAuthorizationCandidate {
  id: string
  apiBaseUrl: string
  credential: StoredCloudCredential | null
  identitySaved: boolean
  claimed: boolean
  refreshToken: string | null
}

export interface AuthorizationPollResult {
  status: 'pending' | 'success' | 'declined' | 'failed'
  accessToken?: string
  tokenType?: string
  username?: string
  credentialMode?: 'desktop_refresh' | 'legacy_access_token'
  error?: string
}

export interface RefreshedAccessToken {
  accessToken: string
  tokenType: string
  expiresIn: number
}

export class CloudCredentialError extends Error {
  constructor(
    readonly code:
      | 'credentials_unavailable'
      | 'cloud_auth_expired'
      | 'request_failed'
      | 'request_timeout'
      | 'authorization_cancelled',
    message: string,
    readonly status: number | null = null
  ) {
    super(message)
    this.name = 'CloudCredentialError'
  }
}

export class CloudCredentialService {
  private operation = Promise.resolve()
  private candidate: CloudAuthorizationCandidate | null = null
  private activeRevision = 0
  private activeIdentitySaved: boolean | undefined

  constructor(
    private readonly dataDirectory: string,
    private readonly request?: typeof fetch,
    private readonly protection: SecretProtection = systemSecretProtection,
    private readonly readOnly = false,
    private readonly confirmIdentityRepair?: (
      action: 'retry' | 'reset',
      cloud?: string
    ) => Promise<boolean>
  ) {}

  /**
   * Cloud credential calls must never hang.
   *
   * The service serializes its operations, so one unanswered request keeps
   * every later refresh queued behind it: the desktop connection then stays on
   * an expired access token until the workbench is reloaded.
   */
  private async requestWithTimeout(endpoint: string, init: RequestInit): Promise<Response> {
    try {
      const request = this.request ?? (await import('./cloud-http.js')).cloudFetch
      return await request(endpoint, {
        ...init,
        signal: AbortSignal.timeout(CLOUD_CREDENTIAL_REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      if ((error as { name?: unknown })?.name === 'TimeoutError') {
        // The host has no locale, so report a stable code the renderer can show.
        throw new CloudCredentialError('request_timeout', 'Cloud credential request timed out')
      }
      throw error
    }
  }

  async prepareAuthorization(apiBaseUrl: string): Promise<PreparedCloudAuthorization> {
    const candidate: CloudAuthorizationCandidate = {
      id: randomUUID(),
      apiBaseUrl: normalizeApiBaseUrl(apiBaseUrl),
      credential: null,
      identitySaved: false,
      claimed: false,
      refreshToken: null,
    }
    this.candidate = candidate
    const result = await this.serial(async () => {
      const stored = await this.readCredential()
      if (stored?.apiBaseUrl === candidate.apiBaseUrl) {
        candidate.identitySaved = this.activeIdentitySaved === true
        return stored
      }
      if (stored && !this.activeIdentitySaved && !this.readOnly) {
        await this.saveDeviceIdentity(stored)
        this.activeIdentitySaved = true
      }
      return this.deviceCredential(candidate).catch((error: unknown) => ({ error }))
    })
    this.requireCandidate(candidate.id)
    if ('error' in result) {
      // Do not hold the credential queue or overwrite the file while awaiting consent.
      if (this.readOnly || !this.confirmIdentityRepair) throw result.error
      if ((result.error as NodeJS.ErrnoException)?.code === 'secure_storage_unavailable')
        throw result.error
      if (!(await this.confirmIdentityRepair('reset', candidate.apiBaseUrl)))
        throw new CloudCredentialError(
          'authorization_cancelled',
          'Cloud authorization was cancelled'
        )
      this.requireCandidate(candidate.id)
      candidate.credential = this.generateCredential(candidate.apiBaseUrl)
    } else {
      candidate.credential = result
    }
    return { authorizationId: candidate.id, publicKey: candidate.credential.publicKey }
  }

  claimAuthorization(input: AuthorizationPollInput): Promise<AuthorizationPollResult> {
    return this.serial(async () => {
      const candidate = this.requireCandidate(input.authorizationId)
      const apiBaseUrl = candidate.apiBaseUrl
      const endpoint = `${apiBaseUrl}/auth/wework/sessions/${encodeURIComponent(
        input.sessionId
      )}/poll?poll_token=${encodeURIComponent(input.pollToken)}`
      const response = await this.requestWithTimeout(endpoint, { method: 'GET' })
      const payload = await responseJson(response)
      this.requireCandidate(input.authorizationId)
      if (!response.ok) {
        throw requestError(response.status, payload)
      }
      const status = stringValue(payload.status)
      if (!isPollStatus(status)) {
        throw new CloudCredentialError('request_failed', 'Invalid authorization response')
      }
      if (status !== 'success') {
        return {
          status,
          error: optionalString(payload.error),
        }
      }
      const accessToken = requiredString(payload.access_token, 'access token')
      const refreshToken = optionalString(payload.refresh_token)
      candidate.claimed = true
      candidate.refreshToken = refreshToken ?? null
      return {
        status,
        accessToken,
        tokenType: optionalString(payload.token_type),
        username: optionalString(payload.username),
        credentialMode: refreshToken ? 'desktop_refresh' : 'legacy_access_token',
      }
    })
  }

  commitAuthorization(authorizationId: string, ownerUserId: number): Promise<void> {
    requireUserId(ownerUserId)
    return this.serial(async () => {
      const candidate = this.requireCandidate(authorizationId)
      if (!candidate.claimed || !candidate.credential) {
        throw new CloudCredentialError('request_failed', 'Cloud authorization is not verified')
      }
      if (candidate.refreshToken) {
        await this.writeCredential(
          {
            ...candidate.credential,
            apiBaseUrl: candidate.apiBaseUrl,
            refreshToken: candidate.refreshToken,
            ownerUserId,
          },
          () => {
            this.requireCandidate(candidate.id)
            // Issuing the atomic rename is the commit point. A later prepare
            // belongs to the next transaction and cannot revoke this owner.
            this.candidate = null
            this.activeRevision += 1
          }
        )
        // Until the session commits, a reset must not replace a recoverable key.
        this.activeIdentitySaved = candidate.identitySaved
        if (!candidate.identitySaved) await this.preserveActiveIdentity(candidate.credential, false)
      } else {
        // Access-only logins can retain a previous grant but cannot establish a new one.
        if (!candidate.identitySaved && candidate.credential.refreshToken) {
          await this.saveDeviceIdentity(candidate.credential)
          this.requireCandidate(candidate.id)
        }
        this.candidate = null
        this.activeRevision += 1
        await this.removeCredential()
      }
    })
  }

  discardAuthorization(authorizationId: string): Promise<void> {
    if (this.candidate?.id === authorizationId) this.candidate = null
    return Promise.resolve()
  }

  async verifyCredentialOwner(apiBaseUrl: string, expectedUserId: number): Promise<void> {
    requireUserId(expectedUserId)
    const revision = this.activeRevision
    const owner = await this.serial(async () => {
      this.requireActiveRevision(revision)
      const credential = await this.readCredential()
      this.requireActiveRevision(revision)
      if (!credential?.refreshToken || credential.apiBaseUrl !== normalizeApiBaseUrl(apiBaseUrl)) {
        throw new CloudCredentialError(
          'credentials_unavailable',
          'Desktop cloud credentials are unavailable'
        )
      }
      return credential.ownerUserId
    })
    this.requireActiveRevision(revision)
    if (owner === undefined) {
      await this.refreshAccessToken(apiBaseUrl, expectedUserId)
    } else if (owner !== expectedUserId) {
      throw new CloudCredentialError('cloud_auth_expired', 'Cloud credential owner changed')
    }
  }

  refreshAccessToken(apiBaseUrl: string, expectedUserId: number): Promise<RefreshedAccessToken> {
    requireUserId(expectedUserId)
    const revision = this.activeRevision
    return this.serial(async () => {
      this.requireActiveRevision(revision)
      const normalizedApiBaseUrl = normalizeApiBaseUrl(apiBaseUrl)
      const credential = await this.readCredential()
      this.requireActiveRevision(revision)
      if (!credential || credential.apiBaseUrl !== normalizedApiBaseUrl) {
        throw new CloudCredentialError(
          'credentials_unavailable',
          'Desktop cloud credentials are unavailable'
        )
      }
      if (credential.ownerUserId !== undefined && credential.ownerUserId !== expectedUserId) {
        throw new CloudCredentialError('cloud_auth_expired', 'Cloud credential owner changed')
      }
      const refreshToken = credential.refreshToken
      if (!refreshToken) {
        throw new CloudCredentialError(
          'credentials_unavailable',
          'Desktop cloud credentials are incomplete'
        )
      }
      const endpoint = `${normalizedApiBaseUrl}/auth/wework/refresh`
      const proof = createDeviceProof(
        credential.privateKey,
        credential.publicKey,
        refreshToken,
        new URL(endpoint).pathname
      )
      const response = await this.requestWithTimeout(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          refresh_token: refreshToken,
          proof,
        }),
      })
      const payload = await responseJson(response)
      this.requireActiveRevision(revision)
      if (!response.ok) {
        throw requestError(response.status, payload)
      }
      const accessToken = requiredString(payload.access_token, 'access token')
      if (credential.ownerUserId === undefined) {
        await this.bindCredentialOwner(credential, accessToken, expectedUserId, revision)
      }
      this.requireActiveRevision(revision)
      return {
        accessToken,
        tokenType: optionalString(payload.token_type) ?? 'bearer',
        expiresIn: numberValue(payload.expires_in, 'expires_in'),
      }
    })
  }

  async disconnect(): Promise<void> {
    this.candidate = null
    const revision = ++this.activeRevision
    const preserve = async (envelope: CredentialEnvelope) => {
      try {
        const credential = await this.readCredential(envelope)
        if (credential) await this.saveDeviceIdentity(credential)
      } catch {
        console.warn('Cloud sign-out could not retain the protected device identity')
        return envelope
      }
    }
    let pending = await this.serial(async () => {
      // Clear the session before requesting keychain access. An existing installation
      // can still retain its key when the first action after an update is sign-out.
      const saved = this.activeIdentitySaved
        ? null
        : await this.sessionEnvelope().catch(() => {
            console.warn('Cloud sign-out could not read the previous device identity')
            return null
          })
      await this.removeCredential()
      if (saved?.envelope) return preserve(saved.envelope)
    })
    // The detached session is never restored. Only retry while this sign-out is current.
    while (pending && this.activeRevision === revision && !this.candidate) {
      const envelope = pending
      if (!(await this.confirmIdentityRepair?.('retry'))) return
      pending = await this.serial(async () => {
        if (this.activeRevision === revision && !this.candidate) return preserve(envelope)
      })
    }
  }

  clear(): Promise<void> {
    this.candidate = null
    this.activeRevision += 1
    return this.serial(async () => {
      await this.removeCredential()
      await rm(this.identityDirectory(), { recursive: true, force: true })
    })
  }

  /** Native-only result: pass directly to Executor, never to a renderer. */
  pluginNativeSession(
    apiBaseUrl: string,
    accountToken: string
  ): Promise<{
    backend_url: string
    account_token: string
    native_token: string
    expires_at: number
  } | null> {
    const revision = this.activeRevision
    return this.serial(async () => {
      const base = normalizeApiBaseUrl(apiBaseUrl)
      const credential = await this.readCredential()
      this.requireActiveRevision(revision)
      if (!credential || credential.apiBaseUrl !== base || !credential.ownerUserId)
        throw new CloudCredentialError(
          'credentials_unavailable',
          'Desktop plugin credentials unavailable'
        )
      const ownerResponse = await this.requestWithTimeout(`${base}/users/me`, {
        headers: { Authorization: `Bearer ${accountToken}` },
      })
      const owner = await responseJson(ownerResponse)
      if (!ownerResponse.ok || owner.id !== credential.ownerUserId)
        throw new CloudCredentialError('cloud_auth_expired', 'Plugin account owner changed')
      const endpoint = `${base}/plugins/native-auth/exchange`
      const response = await this.requestWithTimeout(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operation: 'session',
          data: {
            refresh_token: credential.refreshToken,
            proof: createDeviceProof(
              credential.privateKey,
              credential.publicKey,
              credential.refreshToken,
              '/api/plugins/native-auth/exchange'
            ),
          },
        }),
      })
      this.requireActiveRevision(revision)
      if (response.status === 404) return null
      const result = await responseJson(response)
      if (!response.ok) throw requestError(response.status, result)
      if (result.protocolVersion !== 1 || result.account_id !== credential.ownerUserId)
        throw new CloudCredentialError('request_failed', 'Invalid plugin authorization response')
      const expiresAt = numberValue(result.expires_at, 'plugin session expiry')
      if (expiresAt <= Math.floor(Date.now() / 1000))
        throw new CloudCredentialError('cloud_auth_expired', 'Plugin authorization expired')
      return {
        backend_url: base.replace(/\/api$/, ''),
        account_token: accountToken,
        native_token: requiredString(result.native_token, 'native plugin token'),
        expires_at: expiresAt,
      }
    })
  }

  private identityDirectory(): string {
    return join(protectedCredentialDirectory(this.dataDirectory), 'device-identities')
  }

  private identityPath(apiBaseUrl: string): string {
    const name = createHash('sha256').update(apiBaseUrl).digest('hex')
    return join(this.identityDirectory(), `${name}.json`)
  }

  private saveDeviceIdentity({ apiBaseUrl, privateKey }: StoredCloudCredential): Promise<void> {
    return this.writeProtected(this.identityPath(apiBaseUrl), { apiBaseUrl, privateKey })
  }

  private async deviceCredential(
    candidate: CloudAuthorizationCandidate
  ): Promise<StoredCloudCredential> {
    const { apiBaseUrl } = candidate
    const identity = await this.readDeviceIdentity(apiBaseUrl)
    if (!identity) {
      console.info('[cloud-credentials] Creating device identity for this cloud')
      return this.generateCredential(apiBaseUrl)
    }
    const key = createPublicKey(createPrivateKey(identity.privateKey))
    const publicKey = normalizePublicKey(key.export({ format: 'jwk' }))
    candidate.identitySaved = !identity.shouldReEncrypt
    console.info('[cloud-credentials] Restored protected device identity')
    return { version: 2, apiBaseUrl, privateKey: identity.privateKey, publicKey, refreshToken: '' }
  }

  private async readDeviceIdentity(apiBaseUrl: string) {
    const envelope = await this.readEnvelope(this.identityPath(apiBaseUrl))
    if (!envelope) return null
    if (envelope.version !== 3 || !envelope.ciphertext) {
      throw new CloudCredentialError('credentials_unavailable', 'Invalid device identity')
    }
    const decrypted = await this.protection.decrypt(envelope.ciphertext)
    const identity = JSON.parse(decrypted.result)
    if (identity?.apiBaseUrl !== apiBaseUrl || typeof identity.privateKey !== 'string') {
      throw new CloudCredentialError('credentials_unavailable', 'Invalid device identity')
    }
    return { privateKey: identity.privateKey as string, shouldReEncrypt: decrypted.shouldReEncrypt }
  }

  private generateCredential(apiBaseUrl: string): StoredCloudCredential {
    const { publicKey, privateKey } = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    })
    return {
      version: 2,
      apiBaseUrl,
      publicKey: normalizePublicKey(publicKey.export({ format: 'jwk' })),
      privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      refreshToken: '',
    }
  }

  private async sessionEnvelope() {
    const envelope = await this.readEnvelope()
    if (!envelope) {
      return {
        importing: true,
        envelope: await this.readEnvelope(join(this.dataDirectory, 'cloud-credentials.json')),
      }
    }
    if (envelope.version !== 3) {
      throw new CloudCredentialError('credentials_unavailable', 'Invalid protected storage')
    }
    return { importing: false, envelope }
  }

  private async readCredential(
    detached?: CredentialEnvelope
  ): Promise<StoredCloudCredential | null> {
    try {
      const { envelope, importing } = detached
        ? { envelope: detached, importing: false }
        : await this.sessionEnvelope()
      if (!envelope) {
        if (!this.readOnly) await this.writeCredential(null, () => {})
        return null
      }
      const decrypted =
        envelope.version === 3 && envelope.ciphertext !== null
          ? await this.protection.decrypt(envelope.ciphertext ?? '')
          : null
      const value =
        envelope.version === 3 ? (decrypted ? JSON.parse(decrypted.result) : null) : envelope
      const credential = normalizeStoredCredential(value)
      if (value !== null && !credential) {
        throw new CloudCredentialError(
          'credentials_unavailable',
          'Cloud credential format is invalid'
        )
      }
      if (!detached && !this.readOnly && (importing || decrypted?.shouldReEncrypt)) {
        await this.writeCredential(credential, () => {})
      }
      if (
        !detached &&
        !this.readOnly &&
        credential?.refreshToken &&
        this.activeIdentitySaved === undefined
      ) {
        // Split pre-upgrade sessions on first use, while secure storage is available.
        await this.preserveActiveIdentity(credential, true)
      }
      return credential
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  private async preserveActiveIdentity(credential: StoredCloudCredential, checkExisting: boolean) {
    try {
      const identity = checkExisting ? await this.readDeviceIdentity(credential.apiBaseUrl) : null
      if (identity?.privateKey !== credential.privateKey || identity.shouldReEncrypt)
        await this.saveDeviceIdentity(credential)
      this.activeIdentitySaved = true
    } catch {
      // The committed session still holds the key. Disconnect retries the separate save.
      this.activeIdentitySaved = false
      console.warn('Could not preserve the device identity before sign-out')
    }
  }

  private writeCredential(
    credential: StoredCloudCredential | null,
    beforeRename: () => void
  ): Promise<void> {
    return this.writeProtected(this.path(), credential, beforeRename)
  }

  private async writeProtected(
    path: string,
    credential: Pick<StoredCloudCredential, 'apiBaseUrl' | 'privateKey'> | null,
    beforeRename?: () => void
  ): Promise<void> {
    if (this.readOnly)
      throw new Error('The saved cloud account is read-only in model compatibility tests')
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = `${path}.${process.pid}.tmp`
    try {
      const ciphertext =
        credential === null ? null : await this.protection.encrypt(JSON.stringify(credential))
      await writeFile(temporary, `${JSON.stringify({ version: 3, ciphertext })}\n`, { mode: 0o600 })
      beforeRename?.()
      await rename(temporary, path)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  private async readEnvelope(path = this.path()): Promise<CredentialEnvelope | null> {
    try {
      const envelope = JSON.parse(await readFile(path, 'utf8'))
      if (
        !envelope ||
        ![2, 3].includes(envelope.version) ||
        (envelope.version === 3 &&
          envelope.ciphertext !== null &&
          typeof envelope.ciphertext !== 'string')
      ) {
        throw new CloudCredentialError(
          'credentials_unavailable',
          'Cloud credential format is invalid'
        )
      }
      return envelope
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  private async removeCredential(): Promise<void> {
    this.activeIdentitySaved = undefined
    // A tombstone prevents a later launch from importing a signed-out legacy credential.
    await this.writeCredential(null, () => {})
  }

  private async bindCredentialOwner(
    credential: StoredCloudCredential,
    accessToken: string,
    expectedUserId: number,
    revision: number
  ): Promise<void> {
    const response = await this.requestWithTimeout(`${credential.apiBaseUrl}/users/me`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    const user = await responseJson(response)
    this.requireActiveRevision(revision)
    if (!response.ok) throw requestError(response.status, user)
    if (user.id !== expectedUserId) {
      throw new CloudCredentialError('cloud_auth_expired', 'Cloud credential owner changed')
    }
    if (!this.readOnly) {
      await this.writeCredential({ ...credential, ownerUserId: expectedUserId }, () =>
        this.requireActiveRevision(revision)
      )
    }
  }

  private requireCandidate(authorizationId: string): CloudAuthorizationCandidate {
    if (this.candidate?.id !== authorizationId) {
      throw new CloudCredentialError('authorization_cancelled', 'Cloud authorization was cancelled')
    }
    return this.candidate
  }

  private requireActiveRevision(revision: number): void {
    if (revision !== this.activeRevision) {
      throw new CloudCredentialError('authorization_cancelled', 'Cloud credentials changed')
    }
  }

  private path(): string {
    return join(protectedCredentialDirectory(this.dataDirectory), 'cloud-credentials.json')
  }

  private serial<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.operation.then(operation, operation)
    this.operation = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
}

function createDeviceProof(
  privateKey: string,
  publicKey: DevicePublicKey,
  refreshToken: string,
  endpointPath: string
): string {
  const header = base64url(
    JSON.stringify({
      alg: 'ES256',
      typ: 'dpop+jwt',
      jwk: publicKey,
    })
  )
  const payload = base64url(
    JSON.stringify({
      htm: 'POST',
      htu: endpointPath,
      iat: Math.floor(Date.now() / 1000),
      jti: randomUUID(),
      ath: createHash('sha256').update(refreshToken).digest('base64url'),
    })
  )
  const signingInput = `${header}.${payload}`
  const signature = signBytes('sha256', Buffer.from(signingInput), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url')
  return `${signingInput}.${signature}`
}

function base64url(value: string): string {
  return Buffer.from(value).toString('base64url')
}

function normalizeApiBaseUrl(value: string): string {
  const normalized = value.trim().replace(/\/+$/, '')
  const url = new URL(normalized)
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new CloudCredentialError('request_failed', 'Cloud API URL is invalid')
  }
  return normalized
}

function normalizePublicKey(value: unknown): DevicePublicKey {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CloudCredentialError('credentials_unavailable', 'Device key is invalid')
  }
  const key = value as Record<string, unknown>
  if (
    key.kty !== 'EC' ||
    key.crv !== 'P-256' ||
    typeof key.x !== 'string' ||
    typeof key.y !== 'string'
  ) {
    throw new CloudCredentialError('credentials_unavailable', 'Generated device key is invalid')
  }
  return {
    kty: 'EC',
    crv: 'P-256',
    x: key.x,
    y: key.y,
  }
}

function normalizeStoredCredential(value: unknown): StoredCloudCredential | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Partial<StoredCloudCredential>
  if (
    record.version !== 2 ||
    typeof record.apiBaseUrl !== 'string' ||
    typeof record.privateKey !== 'string' ||
    typeof record.refreshToken !== 'string' ||
    !record.publicKey
  ) {
    return null
  }
  if (record.ownerUserId !== undefined) requireUserId(record.ownerUserId)
  return {
    version: 2,
    apiBaseUrl: record.apiBaseUrl,
    publicKey: normalizePublicKey(record.publicKey),
    privateKey: record.privateKey,
    refreshToken: record.refreshToken,
    ...(record.ownerUserId === undefined ? {} : { ownerUserId: record.ownerUserId }),
  }
}

function requireUserId(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new CloudCredentialError('request_failed', 'Cloud credential owner is invalid')
  }
}

async function responseJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const value = (await response.json()) as unknown
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function requestError(status: number, payload: Record<string, unknown>): CloudCredentialError {
  const message =
    optionalString(payload.detail) ??
    optionalString(payload.error) ??
    `Cloud credential request failed with HTTP ${status}`
  return new CloudCredentialError(
    status === 401 ? 'cloud_auth_expired' : 'request_failed',
    message,
    status
  )
}

function requiredString(value: unknown, name: string): string {
  const result = optionalString(value)
  if (!result) {
    throw new CloudCredentialError('request_failed', `Authorization response is missing ${name}`)
  }
  return result
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function numberValue(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CloudCredentialError('request_failed', `Authorization response has invalid ${name}`)
  }
  return value
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function isPollStatus(value: string): value is AuthorizationPollResult['status'] {
  return ['pending', 'success', 'declined', 'failed'].includes(value)
}
