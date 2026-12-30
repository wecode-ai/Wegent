import type { RuntimeProviderDescriptor } from '../contracts'
import { ACP_SUB_ADAPTER_DESCRIPTORS } from './adapters/descriptors'
import { acpCapabilities } from './capabilities'

export const acpDescriptor: RuntimeProviderDescriptor = {
  id: 'acp',
  aliases: [],
  shellType: 'ACP',
  label: 'ACP',
  accentColor: '#9B6BE8',
  capabilities: acpCapabilities,
  subAdapters: ACP_SUB_ADAPTER_DESCRIPTORS,
}
