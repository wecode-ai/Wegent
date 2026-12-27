import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import * as FileSystem from 'expo-file-system/legacy'
import { MAX_PREVIEW_MESSAGES, previewRows } from '@/domain/transcriptRows'
import type { ChatMessage, RuntimeTaskAddress } from '@/types/runtime'
import { recordMobileDiagnosticFailure } from './mobileDiagnostics'

// One file lookup per open. A slot collision is a miss, never a different conversation.
const MAX_BYTES = 128 * 1024
const MAX_AGE = 24 * 60 * 60 * 1000
interface PreviewDevice {
  pending: Map<string, Promise<void>>
  prunes?: Map<string, { pending: boolean }>
  generation?: Promise<string | null>
  reset?: Promise<string | null | undefined>
}

const devices = new Map<string, PreviewDevice>()
let coldCleanup: Promise<unknown> = Promise.resolve()

function deviceKey(scope: string, id: string) {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify([scope, id]))))
}

function previewDirectory(device: string) {
  return FileSystem.cacheDirectory + 'conversation-preview-v2/' + device + '/'
}

async function loadGeneration(device: string, rotate = false) {
  try {
    const store = await import('expo-secure-store')
    const key = 'wegent.mobile.preview.' + device
    if (!rotate) {
      const saved = await store.getItemAsync(key)
      if (saved !== null) {
        if (!/^[0-9a-f-]{36}$/i.test(saved)) throw new Error('Invalid preview generation')
        return saved
      }
    }
    const { randomUUID } = await import('expo-crypto')
    const next = randomUUID()
    await store.setItemAsync(key, next, {
      keychainAccessible: store.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    })
    return next
  } catch (cause) {
    recordMobileDiagnosticFailure('[MobileTranscript] Preview generation unavailable', cause)
    return null
  }
}

export function revokeTranscriptPreviews(scope: string, deviceId: string) {
  if (!FileSystem.cacheDirectory) return
  const device = deviceKey(scope, deviceId)
  const directory = previewDirectory(device)
  const previous = devices.get(device)
  const state: PreviewDevice = { pending: new Map() }
  devices.set(device, state)
  // The cache directory itself is the durable inventory. Check cold devices serially
  // without creating keychain entries for devices that never had a preview.
  const reset = async () => {
    if (!previous) {
      try {
        if (!(await FileSystem.getInfoAsync(directory)).exists) return undefined
      } catch (cause) {
        recordMobileDiagnosticFailure('[MobileTranscript] Cache lookup failed', cause)
      }
    } else {
      await (previous.generation ?? previous.reset)
    }
    const generation = await loadGeneration(device, true)
    if (previous) await Promise.all(previous.pending.values())
    try {
      await FileSystem.deleteAsync(directory, { idempotent: true })
    } catch (cause) {
      recordMobileDiagnosticFailure('[MobileTranscript] Cache revocation cleanup failed', cause)
    }
    return generation
  }
  state.reset = previous ? reset() : coldCleanup.then(reset)
  if (!previous) coldCleanup = state.reset
  return state.reset.then(epoch => {
    // Keep a failed rotation fenced even if storage cleanup also failed.
    if (epoch !== null && !state.generation && devices.get(device) === state) devices.delete(device)
  })
}

export interface TranscriptPreview {
  readonly key: string
  readonly taskKey: string
  readonly address: Readonly<RuntimeTaskAddress>
  read(): Promise<ChatMessage[]>
  write(messages: readonly ChatMessage[], options?: { pruned?: boolean }): Promise<void>
}

function decode(raw: string, key: string): ChatMessage[] {
  const { owner, savedAt, rows } = JSON.parse(raw)
  if (
    owner !== key ||
    !Number.isFinite(savedAt) ||
    savedAt > Date.now() ||
    Date.now() - savedAt > MAX_AGE ||
    !Array.isArray(rows) ||
    rows.length > MAX_PREVIEW_MESSAGES
  )
    return []
  const ids = new Set<string>()
  return rows.map(({ id, role, content, createdAt }) => {
    if (
      typeof id !== 'string' ||
      !id ||
      ids.has(id) ||
      (role !== 'user' && role !== 'assistant') ||
      typeof content !== 'string' ||
      !Number.isFinite(createdAt)
    )
      throw new Error('Invalid transcript preview')
    ids.add(id)
    // Never restore tool actions, attachment URLs or execution state from disk.
    return { id, role, content, createdAt, status: 'completed' }
  })
}

export function transcriptPreview(
  scope: string,
  address: RuntimeTaskAddress
): TranscriptPreview | undefined {
  if (!FileSystem.cacheDirectory || address.projectSession || address.issueExecution) return
  const taskKey = JSON.stringify([
    scope,
    address.deviceId,
    address.taskId,
    address.workspacePath,
    address.runtime,
  ])
  const key = bytesToHex(
    sha256(utf8ToBytes(JSON.stringify([taskKey, address.threadId, address.worktreeId])))
  )
  const { deviceId } = address
  const device = deviceKey(scope, deviceId)
  const directory = previewDirectory(device)
  const state: PreviewDevice = devices.get(device) ?? { pending: new Map() }
  devices.set(device, state)
  const pending = state.pending
  state.generation ??= state.reset
    ? state.reset.then(epoch => (epoch === undefined ? loadGeneration(device) : epoch))
    : loadGeneration(device)
  const generation = state.generation
  const current = () => state === devices.get(device)
  const path = directory + key.slice(0, 2) + '.json'
  return {
    key,
    taskKey,
    address: { ...address },
    async read() {
      const prune = state.prunes?.get(path)
      const valid = () => current() && prune === state.prunes?.get(path) && !prune?.pending
      await pending.get(path)
      const epoch = await generation
      if (!epoch || !valid()) return []
      const info = await FileSystem.getInfoAsync(path)
      if (!info.exists || info.isDirectory || info.size > MAX_BYTES || !valid()) return []
      const raw = await FileSystem.readAsStringAsync(path)
      return valid() ? decode(raw, key + epoch) : []
    },
    write(messages, options) {
      // Serialize competing writers even if the runtime was recreated during an account switch.
      if (!current()) return Promise.resolve()
      // Fence in-flight reads and carry a prune across coalesced writes to this slot.
      if (options?.pruned) {
        state.prunes ??= new Map()
        state.prunes.set(path, { pending: true })
      }
      const prune = state.prunes?.get(path)
      const rows = previewRows(messages)
      const write = (pending.get(path) ?? Promise.resolve())
        .then(async () => {
          const epoch = await generation
          if (!current() || pending.get(path) !== write || (!epoch && !prune?.pending)) return
          if (epoch && rows.length) {
            try {
              const data = JSON.stringify({ owner: key + epoch, savedAt: Date.now(), rows })
              if (utf8ToBytes(data).length <= MAX_BYTES) {
                await FileSystem.makeDirectoryAsync(directory, { intermediates: true })
                await FileSystem.writeAsStringAsync(path, data)
                if (prune) prune.pending = false
                return
              }
            } catch (cause) {
              recordMobileDiagnosticFailure('[MobileTranscript] Cache write failed', cause)
              if (!prune?.pending) return
            }
          }
          await FileSystem.deleteAsync(path, { idempotent: true })
          if (prune) prune.pending = false
        })
        .catch(async cause => {
          recordMobileDiagnosticFailure('[MobileTranscript] Cache removal failed', cause)
          if (!prune?.pending || !current() || pending.get(path) !== write) return
          // Rotation waits for all pending writes. This slot has finished its file operations.
          pending.delete(path)
          await revokeTranscriptPreviews(scope, deviceId)
        })
        .finally(() => {
          if (pending.get(path) === write) pending.delete(path)
        })
      pending.set(path, write)
      return write
    },
  }
}
