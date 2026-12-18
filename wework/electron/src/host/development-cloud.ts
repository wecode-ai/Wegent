import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { protectedCredentialDirectory } from './credential-storage-paths.js'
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
  private pendingOwner?: number

  constructor(directory: string, cloudDirectory: string) {
    super(directory)
    this.login = new PreferencesStore(cloudDirectory)
  }

  authorizationCommitted(owner: number) {
    this.pendingOwner = owner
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

  override async update(patch: Record<string, unknown>, revision?: number) {
    const result = await super.update(patch, revision)
    const { cloudConnection } = patch
    // Only a committed authorization or explicit logout can change the shared login.
    if (
      cloudConnection === undefined ||
      (cloudConnection !== null && this.pendingOwner === undefined)
    )
      return result
    try {
      const profile = refreshProfile(cloudConnection, this.pendingOwner)
      this.pendingOwner = undefined
      await this.login.update({ cloudConnection: profile ?? null })
    } catch {
      console.warn('[development] Could not persist cloud login')
    }
    return result
  }

  override async close() {
    await super.close()
    await this.login.close()
  }
}
