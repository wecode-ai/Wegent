import type { AcpSubAdapter } from '../contracts'
import { customAcpDescriptor } from '../descriptors'

export const customAcpAdapter: AcpSubAdapter = {
  ...customAcpDescriptor,
  managedCapabilities: {
    editable: true,
    custom: true,
  },
}
