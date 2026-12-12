import type { RuntimeProvider } from '../contracts'
import { createDefaultConversationPolicy } from '../defaults'
import { listAcpSubAdapters } from './adapters/registry'
import { acpDescriptor } from './descriptor'
import { acpAccountAuthService, acpInstanceManagementService } from './management'
import { acpModelPolicy } from './modelPolicy'
import { acpRoutingPolicy } from './routingPolicy'
import { acpStandInPolicy } from './standInPolicy'

export const acpProvider: RuntimeProvider = {
  ...acpDescriptor,
  modelPolicy: acpModelPolicy,
  conversationPolicy: createDefaultConversationPolicy({
    messageSequence: {
      supported: true,
      normalOnly: true,
      showDuringApproval: true,
    },
  }),
  standInPolicy: acpStandInPolicy,
  routingPolicy: acpRoutingPolicy,
  subAdapters: listAcpSubAdapters(),
  instanceManagement: acpInstanceManagementService,
  accountAuth: acpAccountAuthService,
}
