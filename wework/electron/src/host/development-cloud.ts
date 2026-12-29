import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { protectedCredentialDirectory } from './credential-storage-paths.js'
import type { CloudCredentialService } from './cloud-credential-service.js'
import { PreferencesStore } from './preferences-store.js'
import { requireCloudCredentialOwner } from './cloud-connection-profile.js'

export function developmentCloudDirectory(
  environment: NodeJS.ProcessEnv,
  packaged: boolean,
  appData: string,
  userData: string
): string | undefined {
  if (
    packaged ||
    environment.CI ||
    environment.WEWORK_DEV_CLOUD === '0' ||
    ['1', 'true'].includes(environment.WEWORK_DEV_ISOLATE_WORKBENCH ?? '') ||
    environment.WEWORK_INSTANCE_MODE === 'core-dsh-plugin-development' ||
    environment.WEWORK_E2E_REAL_MODEL_PROFILE
  )
    return

  const verify = environment.VITE_WEWORK_E2E === 'true' || environment.WEWORK_E2E_CONTROL_URL
  if (
    verify
      ? environment.WEWORK_AI_VERIFY_DEV_CLOUD !== '1'
      : environment.WEWORK_DEVELOPMENT_ISOLATED !== '1'
  )
    return

  // Keep existing worktree credentials (including explicit logout tombstones) local.
  if (
    existsSync(join(protectedCredentialDirectory(userData), 'cloud-credentials.json')) ||
    existsSync(join(userData, 'cloud-credentials.json'))
  )
    return
  return join(appData, 'io.wecode.wework.dev', 'cloud-login')
}

function refreshProfile(value: unknown, expectedOwner?: number) {
  const profile = value as Record<string, unknown> | null
  if (profile?.credentialMode !== 'desktop_refresh' || typeof profile.apiBaseUrl !== 'string')
    return
  const owner = requireCloudCredentialOwner(profile, profile.apiBaseUrl)
  if (expectedOwner !== undefined && owner !== expectedOwner)
    throw new Error('Cloud login owner changed')
  return {
    backendUrl: profile.backendUrl,
    apiBaseUrl: profile.apiBaseUrl,
    socketBaseUrl: profile.socketBaseUrl,
    socketBaseUrlOverride: profile.socketBaseUrlOverride,
    socketPath: profile.socketPath,
    webUrl: profile.webUrl,
    credentialMode: profile.credentialMode,
    user: profile.user,
    connectedAt: profile.connectedAt,
  }
}

// Only the login profile travels between development launches. Refresh secrets
// stay in CloudCredentialService's OS-protected store outside test artifacts.
export class DevelopmentPreferencesStore extends PreferencesStore {
  private readonly login: PreferencesStore
  private pendingAuthorization?: { owner: number; credentials: CloudCredentialService }

  constructor(directory: string, cloudDirectory: string) {
    super(directory)
    this.login = new PreferencesStore(cloudDirectory)
  }

  authorizationCommitted(owner: number, credentials: CloudCredentialService) {
    this.pendingAuthorization = { owner, credentials }
  }

  async restoreLogin(local: Record<string, unknown>) {
    if (Object.hasOwn(local, 'cloudConnection')) return local
    try {
      const profile = refreshProfile((await this.login.read()).cloudConnection)
      if (profile) return { ...local, cloudConnection: profile }
    } catch {
      console.warn('[development] Could not restore cloud login')
    }
    return local
  }

  override update(patch: Record<string, unknown>, revision?: number) {
    const local = super.update(patch, revision)
    const { cloudConnection } = patch
    if (this.closed || cloudConnection === undefined) return local
    // Logout must clear the shared profile even if local preferences are damaged.
    if (cloudConnection === null) {
      this.pendingAuthorization = undefined
      return this.trackPendingWrite(local.finally(() => this.publishLogin(null, undefined)))
    }
    const pending = this.pendingAuthorization
    if (!pending) return local
    // Drain the whole save on shutdown without blocking unrelated preference reads.
    return this.trackPendingWrite(
      local.then(async result => {
        await this.publishLogin(cloudConnection, pending)
        return result
      })
    )
  }

  private async publishLogin(connection: unknown, pending: typeof this.pendingAuthorization) {
    if (pending !== this.pendingAuthorization) return
    try {
      const profile = refreshProfile(connection, pending?.owner)
      if (profile && pending) {
        await pending.credentials.verifyCredentialOwner(profile.apiBaseUrl, pending.owner)
      }
      if (this.pendingAuthorization !== pending) return
      this.pendingAuthorization = undefined
      await this.login.update({ cloudConnection: profile ?? null })
    } catch {
      console.warn('[development] Could not persist cloud login')
    }
  }

  override async close() {
    try {
      await super.close()
    } finally {
      await this.login.close()
    }
  }
}
