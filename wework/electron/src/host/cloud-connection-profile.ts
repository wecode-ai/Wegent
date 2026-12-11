export const CLOUD_CONNECTION_INVALIDATED_AT_KEY = 'wework.cloudConnection.invalidatedAt'

export function isCloudConnectionInvalidated(connectedAt: unknown, invalidatedAt: string | null) {
  if (invalidatedAt === null) return false
  const marker = invalidatedAt.trim() ? Number(invalidatedAt) : Number.NaN
  const connected = typeof connectedAt === 'string' ? Date.parse(connectedAt) : Number.NaN
  return !Number.isFinite(marker) || !Number.isFinite(connected) || connected <= marker
}

export async function readCloudConnection(
  preferences: {
    readCloudProfile(): Promise<{ profile: unknown; readable: boolean }>
  },
  storage: { readValue(key: string): Promise<string | null> }
): Promise<unknown> {
  const { profile, readable } = await preferences.readCloudProfile()
  if (!readable) throw new Error('Application preferences are unreadable')
  if (profile == null) return null
  if (typeof profile !== 'object' || Array.isArray(profile))
    throw new Error('Stored cloud connection is invalid')
  const invalidatedAt = await storage.readValue(CLOUD_CONNECTION_INVALIDATED_AT_KEY)
  return isCloudConnectionInvalidated(
    (profile as { connectedAt?: unknown }).connectedAt,
    invalidatedAt
  )
    ? null
    : profile
}

export function requireCloudCredentialOwner(connection: unknown, apiBaseUrl: string): number {
  if (
    !connection ||
    typeof connection !== 'object' ||
    Array.isArray(connection) ||
    (connection as { apiBaseUrl?: unknown }).apiBaseUrl !== apiBaseUrl
  ) {
    throw new Error('Cloud credential destination is not configured')
  }
  const user = (connection as { user?: unknown }).user
  const id = user && typeof user === 'object' ? (user as { id?: unknown }).id : undefined
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error('Cloud credential account is unavailable')
  }
  return id
}

export interface CloudRuntimeTarget {
  apiBaseUrl: string
  socketBaseUrl: string
  socketPath: string
}

/** Bind native authentication to the complete saved destination, never renderer overrides. */
export function configuredCloudRuntimeTarget(
  target: unknown,
  connection: unknown
): { target: CloudRuntimeTarget; account: number } {
  if (!target || typeof target !== 'object' || Array.isArray(target))
    throw new Error('Cloud runtime target is not configured')
  const route = target as CloudRuntimeTarget
  const profile = connection as
    | (CloudRuntimeTarget & { token?: string; credentialMode?: string })
    | null
  if (
    !profile ||
    !['apiBaseUrl', 'socketBaseUrl', 'socketPath'].every(
      key =>
        typeof (target as Record<string, unknown>)[key] === 'string' &&
        (target as Record<string, unknown>)[key] ===
          (profile as unknown as Record<string, unknown>)[key]
    )
  )
    throw new Error('Cloud runtime target is not configured')
  const account = requireCloudCredentialOwner(profile, route.apiBaseUrl)
  return { target: route, account }
}

export async function configuredCloudRuntimeCredentials(
  target: unknown,
  connection: unknown,
  refresh: (apiBaseUrl: string, expectedUserId: number) => Promise<string>
): Promise<{ target: CloudRuntimeTarget; account: number; token: string }> {
  const { target: route, account } = configuredCloudRuntimeTarget(target, connection)
  const profile = connection as { token?: string; credentialMode?: string }
  const token =
    profile.credentialMode !== 'desktop_refresh' && profile.token
      ? profile.token
      : await refresh(route.apiBaseUrl, account)
  return { target: route, account, token }
}
