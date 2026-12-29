import {
  ensureLocalExecutorStarted,
  requestLocalExecutor,
  waitForBundledPluginConfiguration,
} from '@/desktop/localExecutor'
import type { RuntimeProviderSettingsService, RuntimeTransportOption } from '../contracts'
import { isCodexConfigConflict, readCodexConfig, writeCodexConfigValue } from './userConfig'

export type CodexPersonality = 'friendly' | 'pragmatic'
export type LocalCodexTransport = 'http' | 'websocket'

export const DEFAULT_CODEX_PERSONALITY: CodexPersonality = 'pragmatic'
const SUPPORTED_PERSONALITIES: readonly CodexPersonality[] = ['friendly', 'pragmatic']
const SUPPORTED_TRANSPORTS: readonly RuntimeTransportOption[] = [
  { value: 'http', label: 'HTTP', testId: 'local-codex-transport-http' },
  { value: 'websocket', label: 'WebSocket', testId: 'local-codex-transport-websocket' },
]

interface CodexPersonalityResponse {
  personality?: unknown
}

function normalizePersonality(response: CodexPersonalityResponse): CodexPersonality {
  return response.personality === 'friendly' || response.personality === 'pragmatic'
    ? response.personality
    : DEFAULT_CODEX_PERSONALITY
}

export async function getLocalCodexPersonality(): Promise<CodexPersonality> {
  await ensureLocalExecutorStarted()
  const response = await requestLocalExecutor<CodexPersonalityResponse>(
    'runtime.codex.personality.read'
  )
  return normalizePersonality(response)
}

export async function saveLocalCodexPersonality(personality: string): Promise<CodexPersonality> {
  await ensureLocalExecutorStarted()
  const response = await requestLocalExecutor<CodexPersonalityResponse>(
    'runtime.codex.personality.write',
    { personality }
  )
  return normalizePersonality(response)
}

interface CodexTransportConfig {
  version: string
  config: { model_providers?: Record<string, { name?: string; supports_websockets?: boolean }> }
  name: { type: string; profile?: string | null }
}

const WEWORK_CODEX_PROVIDER = '~'

async function readCodexTransportConfig() {
  const { layers } = await readCodexConfig<{ layers: CodexTransportConfig[] }>()
  // The shared app-server's CLI provider masks the persisted preference.
  return layers.find(layer => layer.name.type === 'user' && layer.name.profile == null)
}

export async function getLocalCodexTransport(): Promise<LocalCodexTransport> {
  const layer = await readCodexTransportConfig()
  return layer?.config.model_providers?.[WEWORK_CODEX_PROVIDER]?.supports_websockets === true
    ? 'websocket'
    : 'http'
}

async function writeLocalCodexTransport(transport: string) {
  const layer = await readCodexTransportConfig()
  const provider = layer?.config.model_providers?.[WEWORK_CODEX_PROVIDER]
  await writeCodexConfigValue({
    keyPath: `model_providers."${WEWORK_CODEX_PROVIDER}"`,
    value: {
      ...(provider?.name === undefined ? { name: 'Wework' } : {}),
      supports_websockets: transport === 'websocket',
    },
    mergeStrategy: 'upsert',
    expectedVersion: layer?.version ?? null,
  })
}

export async function saveLocalCodexTransport(transport: string) {
  try {
    await writeLocalCodexTransport(transport)
  } catch (error) {
    if (!isCodexConfigConflict(error)) throw error
    await waitForBundledPluginConfiguration()
    await writeLocalCodexTransport(transport)
  }
}

export const codexSettingsService: RuntimeProviderSettingsService = {
  defaultPersonality: DEFAULT_CODEX_PERSONALITY,
  supportedPersonalities: SUPPORTED_PERSONALITIES,
  supportedTransports: SUPPORTED_TRANSPORTS,
  getPersonality: getLocalCodexPersonality,
  savePersonality: saveLocalCodexPersonality,
  getTransport: getLocalCodexTransport,
  saveTransport: saveLocalCodexTransport,
}
