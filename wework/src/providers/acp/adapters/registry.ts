import { antigravityAcpAdapter, antigravityAppAdapter } from './antigravity'
import type { AcpSubAdapter } from './contracts'
import { customAcpAdapter } from './custom'
import { openCodeAcpAdapter } from './opencode'

const REGISTERED_ACP_ADAPTERS: readonly AcpSubAdapter[] = [
  openCodeAcpAdapter,
  antigravityAcpAdapter,
  antigravityAppAdapter,
  customAcpAdapter,
]

const adaptersById = new Map<string, AcpSubAdapter>()

for (const adapter of REGISTERED_ACP_ADAPTERS) {
  adaptersById.set(adapter.id.toLowerCase(), adapter)
}

export function listAcpSubAdapters(): readonly AcpSubAdapter[] {
  return REGISTERED_ACP_ADAPTERS
}

export function findAcpSubAdapter(kind: string | null | undefined): AcpSubAdapter | undefined {
  if (typeof kind !== 'string') return undefined
  const normalized = kind.trim().toLowerCase()
  if (!normalized) return undefined
  return adaptersById.get(normalized)
}
