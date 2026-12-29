import type { RuntimeSubProvider } from '../../contracts'
import { openCodeHarnessLaunchPolicy } from './opencode/harnessLaunch'

export const openCodeAcpDescriptor: RuntimeSubProvider = {
  id: 'opencode',
  label: 'OpenCode',
  harnessLaunch: openCodeHarnessLaunchPolicy,
}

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
  openCodeAcpDescriptor,
  antigravityAcpDescriptor,
  antigravityAppDescriptor,
  customAcpDescriptor,
]
