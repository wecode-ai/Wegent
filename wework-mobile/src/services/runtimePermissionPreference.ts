import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import * as SecureStore from 'expo-secure-store'

export type RuntimePermissionMode = 'read-only' | 'workspace-write' | 'full-access'
export type RuntimeCommandApprovalMode = 'manual' | 'ai' | 'automatic'

export const DEFAULT_RUNTIME_PERMISSION_MODE: RuntimePermissionMode = 'full-access'
export const DEFAULT_RUNTIME_COMMAND_APPROVAL_MODE: RuntimeCommandApprovalMode = 'ai'

const STORAGE_KEY = 'wegent.mobile.runtime-permission-mode.v1'
const APPROVAL_STORAGE_KEY = 'wegent.mobile.runtime-command-approval.v1'

const writes = new Map<string, Promise<void>>()
function scopedKey(base: string, scope?: string) {
  return scope === undefined ? base : base + '.' + bytesToHex(sha256(utf8ToBytes(scope)))
}
async function readPreference(key: string) {
  const pending = writes.get(key)
  if (pending) await pending
  return SecureStore.getItemAsync(key)
}
function savePreference(key: string, value: string) {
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
export async function loadRuntimePermissionMode(scope?: string): Promise<RuntimePermissionMode> {
  const stored = await readPreference(scopedKey(STORAGE_KEY, scope))
  if (isRuntimePermissionMode(stored)) return stored
  if (scope !== undefined) {
    if (stored !== null) return 'read-only'
    // Preserve a user's existing restriction on upgrade, never migrate an automatic approval.
    const legacy = await readPreference(STORAGE_KEY)
    if (legacy === 'read-only' || legacy === 'workspace-write') return legacy
  }
  return DEFAULT_RUNTIME_PERMISSION_MODE
}
export function saveRuntimePermissionMode(mode: RuntimePermissionMode, scope?: string) {
  return savePreference(scopedKey(STORAGE_KEY, scope), mode)
}
export async function loadRuntimeCommandApprovalMode(
  scope?: string
): Promise<RuntimeCommandApprovalMode> {
  const stored = await readPreference(scopedKey(APPROVAL_STORAGE_KEY, scope))
  if (isRuntimeCommandApprovalMode(stored)) return stored
  if (scope !== undefined) {
    if (stored !== null) return 'manual'
    if ((await readPreference(APPROVAL_STORAGE_KEY)) === 'manual') return 'manual'
  }
  return DEFAULT_RUNTIME_COMMAND_APPROVAL_MODE
}
export function saveRuntimeCommandApprovalMode(mode: RuntimeCommandApprovalMode, scope?: string) {
  return savePreference(scopedKey(APPROVAL_STORAGE_KEY, scope), mode)
}

function isRuntimePermissionMode(value: string | null): value is RuntimePermissionMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'full-access'
}

function isRuntimeCommandApprovalMode(value: string | null): value is RuntimeCommandApprovalMode {
  return value === 'manual' || value === 'ai' || value === 'automatic'
}
