import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import * as SecureStore from 'expo-secure-store'

export type RuntimePermissionMode = 'read-only' | 'workspace-write' | 'full-access'
export type RuntimeCommandApprovalMode = 'manual' | 'ai' | 'automatic'

export interface RuntimePermissionPreference {
  permissionMode: RuntimePermissionMode
  commandApproval: RuntimeCommandApprovalMode
}

export const DEFAULT_RUNTIME_PERMISSION_MODE: RuntimePermissionMode = 'full-access'
export const DEFAULT_RUNTIME_COMMAND_APPROVAL_MODE: RuntimeCommandApprovalMode = 'ai'

const STORAGE_KEY = 'wegent.mobile.runtime-permission.v2'
const LEGACY_PERMISSION_KEY = 'wegent.mobile.runtime-permission-mode.v1'
const LEGACY_APPROVAL_KEY = 'wegent.mobile.runtime-command-approval.v1'
const writes = new Map<string, Promise<void>>()

function scopeSuffix(scope: string) {
  return '.' + bytesToHex(sha256(utf8ToBytes(scope)))
}

function parsePreference(
  permissionMode: unknown,
  commandApproval: unknown
): RuntimePermissionPreference {
  if (
    (permissionMode !== 'read-only' &&
      permissionMode !== 'workspace-write' &&
      permissionMode !== 'full-access') ||
    (commandApproval !== 'manual' && commandApproval !== 'ai' && commandApproval !== 'automatic')
  ) {
    throw new Error('Invalid runtime permission preference')
  }
  return { permissionMode, commandApproval }
}

async function readLegacyField(key: string, suffix: string, defaultValue: string) {
  const scoped = await SecureStore.getItemAsync(key + suffix)
  if (scoped !== null) return scoped
  const global = await SecureStore.getItemAsync(key)
  // Only restrictions carry across accounts and devices.
  if (global === null || (key === LEGACY_APPROVAL_KEY && global === 'automatic'))
    return defaultValue
  return global
}

export async function loadRuntimePermissionPreference(
  scope: string
): Promise<RuntimePermissionPreference> {
  const suffix = scopeSuffix(scope)
  const key = STORAGE_KEY + suffix
  const pending = writes.get(key)
  if (pending) await pending
  const stored = await SecureStore.getItemAsync(key)
  if (stored !== null) {
    const value = JSON.parse(stored)
    return parsePreference(value?.permissionMode, value?.commandApproval)
  }
  const [permissionMode, commandApproval] = await Promise.all([
    readLegacyField(LEGACY_PERMISSION_KEY, suffix, DEFAULT_RUNTIME_PERMISSION_MODE),
    readLegacyField(LEGACY_APPROVAL_KEY, suffix, DEFAULT_RUNTIME_COMMAND_APPROVAL_MODE),
  ])
  return parsePreference(permissionMode, commandApproval)
}

export function saveRuntimePermissionPreference(
  preference: RuntimePermissionPreference,
  scope: string
) {
  const key = STORAGE_KEY + scopeSuffix(scope)
  const value = JSON.stringify(preference)
  const persist = () =>
    SecureStore.setItemAsync(key, value, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    })
  const previous = writes.get(key)
  const write = (previous ? previous.then(persist, persist) : persist()).finally(() => {
    if (writes.get(key) === write) writes.delete(key)
  })
  writes.set(key, write)
  return write
}
