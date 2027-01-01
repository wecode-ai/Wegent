import * as Crypto from 'expo-crypto'
import type { IndexedConversation } from '@/domain/work'
import { runtimeTaskKey, type RuntimeTaskLifecycleProjection } from '@/domain/runtimeTaskLifecycle'
import type { RuntimeTaskAddress } from '@/types/runtime'

export function runtimeTaskRunning(
  address: RuntimeTaskAddress,
  tasks: ReadonlyMap<string, IndexedConversation>,
  lifecycle: RuntimeTaskLifecycleProjection
): boolean {
  const key = runtimeTaskKey(address)
  return lifecycle.isRunning(key, tasks.get(key)?.task, address)
}

export function sameRuntimeAddress(
  current: RuntimeTaskAddress | null,
  candidate: RuntimeTaskAddress
): boolean {
  return current?.deviceId === candidate.deviceId && current.taskId === candidate.taskId
}

export function createRuntimeTaskId(): string {
  const seed = `codex-${Crypto.randomUUID()}`
  let hash = 0
  for (const character of seed) hash = (hash * 31 + character.charCodeAt(0)) >>> 0
  return `runtime-${(hash % 1_000_000_000) + 1}`
}

export function titleFrom(message: string): string {
  const normalized = message.replace(/\s+/g, ' ').trim()
  return Array.from(normalized).slice(0, 48).join('') || '新会话'
}

export function messageFrom(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
