import { acpDescriptor } from './acp/descriptor'
import { claudeCodeDescriptor } from './claudecode/descriptor'
import { codexDescriptor } from './codex/descriptor'
import type { RuntimeProviderDescriptor, RuntimeProviderHarnessLaunchPolicy } from './contracts'

export const ORDERED_PROVIDER_DESCRIPTORS: readonly RuntimeProviderDescriptor[] = [
  codexDescriptor,
  claudeCodeDescriptor,
  acpDescriptor,
]

export const DEFAULT_PROVIDER_DESCRIPTOR: RuntimeProviderDescriptor = codexDescriptor

const descriptorsByName = new Map<string, RuntimeProviderDescriptor>()
const harnessLaunchById = new Map<string, RuntimeProviderHarnessLaunchPolicy>()
const harnessLabelById = new Map<string, string>()

for (const descriptor of ORDERED_PROVIDER_DESCRIPTORS) {
  const idKey = descriptor.id.toLowerCase()
  descriptorsByName.set(idKey, descriptor)
  harnessLabelById.set(idKey, descriptor.label)
  if (descriptor.harnessLaunch) {
    harnessLaunchById.set(idKey, descriptor.harnessLaunch)
  }
  for (const alias of descriptor.aliases) {
    const key = alias.toLowerCase()
    descriptorsByName.set(key, descriptor)
    harnessLabelById.set(key, descriptor.label)
    if (descriptor.harnessLaunch) {
      harnessLaunchById.set(key, descriptor.harnessLaunch)
    }
  }
  for (const subAdapter of descriptor.subAdapters ?? []) {
    const key = subAdapter.id.toLowerCase()
    harnessLabelById.set(key, subAdapter.label)
    if (subAdapter.harnessLaunch) {
      harnessLaunchById.set(key, subAdapter.harnessLaunch)
    }
  }
}

export function resolveProviderDescriptor(
  runtime: string | null | undefined
): RuntimeProviderDescriptor {
  if (typeof runtime !== 'string' || !runtime) return DEFAULT_PROVIDER_DESCRIPTOR
  const direct = descriptorsByName.get(runtime)
  if (direct) return direct
  const normalized = runtime.trim().toLowerCase()
  return (normalized ? descriptorsByName.get(normalized) : undefined) ?? DEFAULT_PROVIDER_DESCRIPTOR
}

export function findHarnessLaunchPolicy(
  harnessId: string | null | undefined
): RuntimeProviderHarnessLaunchPolicy | undefined {
  if (typeof harnessId !== 'string' || !harnessId) return undefined
  const direct = harnessLaunchById.get(harnessId)
  if (direct) return direct
  const normalized = harnessId.trim().toLowerCase()
  return normalized ? harnessLaunchById.get(normalized) : undefined
}

export function findHarnessLabel(harnessId: string | null | undefined): string | undefined {
  if (typeof harnessId !== 'string' || !harnessId) return undefined
  const direct = harnessLabelById.get(harnessId)
  if (direct) return direct
  const normalized = harnessId.trim().toLowerCase()
  return normalized ? harnessLabelById.get(normalized) : undefined
}
