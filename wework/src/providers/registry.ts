import { acpProvider } from './acp'
import { claudeCodeProvider } from './claudecode'
import { codexProvider } from './codex'
import type { RuntimeProvider, RuntimeProviderId, RuntimeProviderShellType } from './contracts'
export {
  findHarnessLabel as findRegisteredHarnessLabel,
  findHarnessLaunchPolicy as findRegisteredHarnessLaunchPolicy,
} from './descriptors'

const ORDERED_PROVIDERS: readonly RuntimeProvider[] = [
  codexProvider,
  claudeCodeProvider,
  acpProvider,
]

const DEFAULT_PROVIDER: RuntimeProvider = codexProvider

const providersById = new Map<RuntimeProviderId, RuntimeProvider>()
const providersByName = new Map<string, RuntimeProvider>()
const providersByShell = new Map<RuntimeProviderShellType, RuntimeProvider>()

for (const provider of ORDERED_PROVIDERS) {
  providersById.set(provider.id, provider)
  providersByName.set(provider.id.toLowerCase(), provider)
  for (const alias of provider.aliases) {
    providersByName.set(alias.toLowerCase(), provider)
  }
  providersByShell.set(provider.shellType, provider)
}

export function listRegisteredRuntimeProviders(): readonly RuntimeProvider[] {
  return ORDERED_PROVIDERS
}

export function getDefaultRegisteredRuntimeProvider(): RuntimeProvider {
  return DEFAULT_PROVIDER
}

export function getRegisteredRuntimeProvider(id: RuntimeProviderId): RuntimeProvider {
  return providersById.get(id) ?? DEFAULT_PROVIDER
}

export function findRegisteredRuntimeProvider(
  runtime: string | null | undefined
): RuntimeProvider | undefined {
  if (typeof runtime !== 'string' || !runtime) return undefined
  const direct = providersByName.get(runtime)
  if (direct) return direct
  const normalized = runtime.trim().toLowerCase()
  return normalized ? providersByName.get(normalized) : undefined
}

export function findRegisteredRuntimeProviderByShell(
  shellType: string | null | undefined
): RuntimeProvider | undefined {
  if (typeof shellType !== 'string') return undefined
  return providersByShell.get(shellType as RuntimeProviderShellType)
}
