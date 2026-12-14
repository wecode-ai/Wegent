import type { AcpSubAdapter } from '../contracts'
import { openCodeAcpDescriptor } from '../descriptors'
import { usesReadOnlyOpenCodeModelBinding } from './rolePolicy'

export const openCodeAcpAdapter: AcpSubAdapter = {
  ...openCodeAcpDescriptor,
  managedCapabilities: {
    connectInstalled: true,
    disconnectedStatus: 'workbench.opencode_provider_disconnected',
    missingExecutableKey: 'workbench.opencode_provider_not_installed',
    connectLabel: 'workbench.opencode_provider_connect',
    connectTestId: 'conversation-provider-connect-opencode',
  },
  usesReadOnlyModelBinding: usesReadOnlyOpenCodeModelBinding,
}
