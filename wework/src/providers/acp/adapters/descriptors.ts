import presets from '../../../../../executor/crates/config/src/acp-presets.json'
import { OPENCODE_ACP_PROVIDER_ID, type RuntimeSubProvider } from '../../contracts'
import { openCodeHarnessLaunchPolicy } from './opencode/harnessLaunch'
import { usesReadOnlyOpenCodeModelBinding } from './opencode/rolePolicy'

// These instances use a fixed command owned by the executor, never a user-supplied launch spec.
export const installedAcpPresets = presets.map(({ id, kind, label }) => ({
  id: kind,
  instanceId: id,
  label,
  ...(id === OPENCODE_ACP_PROVIDER_ID && {
    harnessLaunch: openCodeHarnessLaunchPolicy,
    usesReadOnlyModelBinding: usesReadOnlyOpenCodeModelBinding,
  }),
}))

export const antigravityAcpDescriptor: RuntimeSubProvider = {
  id: 'antigravity',
  label: 'Antigravity',
}

export const antigravityAppDescriptor: RuntimeSubProvider = {
  id: 'antigravity_app',
  label: 'Antigravity · App Key',
}

export const customAcpDescriptor: RuntimeSubProvider = {
  id: 'acp',
  label: 'ACP',
}

export const ACP_SUB_ADAPTER_DESCRIPTORS: readonly RuntimeSubProvider[] = [
  ...installedAcpPresets,
  antigravityAcpDescriptor,
  antigravityAppDescriptor,
  customAcpDescriptor,
]
