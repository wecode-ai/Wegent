import { antigravityAcpAdapter, antigravityAppAdapter } from './antigravity'
import type { AcpSubAdapter } from './contracts'
import { customAcpAdapter } from './custom'
import { installedAcpPresets } from './descriptors'

const REGISTERED_ACP_ADAPTERS: readonly AcpSubAdapter[] = [
  ...installedAcpPresets.map(
    (preset): AcpSubAdapter => ({
      ...preset,
      managedCapabilities: {
        connectInstalled: true,
        disconnectedStatus: 'workbench.conversation_provider_disconnected',
      },
    })
  ),
  antigravityAcpAdapter,
  antigravityAppAdapter,
  customAcpAdapter,
]

const adaptersById = new Map<string, AcpSubAdapter>()
const installedByInstance = new Map(installedAcpPresets.map(preset => [preset.instanceId, preset]))

for (const adapter of REGISTERED_ACP_ADAPTERS) {
  adaptersById.set(adapter.id.toLowerCase(), adapter)
}

export function listAcpSubAdapters(): readonly AcpSubAdapter[] {
  return REGISTERED_ACP_ADAPTERS
}

export function findInstalledAcpPreset(instanceId: string | undefined | null) {
  return instanceId ? installedByInstance.get(instanceId) : undefined
}

export function findAcpSubAdapter(kind: string | null | undefined): AcpSubAdapter | undefined {
  if (typeof kind !== 'string') return undefined
  const normalized = kind.trim().toLowerCase()
  if (!normalized) return undefined
  return adaptersById.get(normalized)
}
