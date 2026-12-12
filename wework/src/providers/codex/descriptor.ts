import type { RuntimeProviderDescriptor } from '../contracts'
import { codexCapabilities } from './capabilities'

export const codexDescriptor: RuntimeProviderDescriptor = {
  id: 'codex',
  aliases: [],
  shellType: 'Codex',
  label: 'Codex',
  accentColor: '#14B8A6',
  capabilities: codexCapabilities,
}
