import { requestLocalExecutor } from '@/desktop/localExecutor'
import type { RuntimeProvider, RuntimeProviderUsageService } from '../contracts'
import { createDefaultConversationPolicy } from '../defaults'
import { listAcpSubAdapters } from './adapters/registry'
import { acpDescriptor } from './descriptor'
import { acpAccountAuthService, acpInstanceManagementService } from './management'
import { acpModelPolicy } from './modelPolicy'
import { acpRoutingPolicy } from './routingPolicy'
import { acpStandInPolicy } from './standInPolicy'

function resolveAcpUsageService(): RuntimeProviderUsageService | undefined {
  return listAcpSubAdapters().find(adapter => Boolean(adapter.usage))?.usage
}

export const acpProvider: RuntimeProvider = {
  ...acpDescriptor,
  nativeSessions: params => requestLocalExecutor('runtime.runner.acp_provider.sessions', params),
  modelPolicy: acpModelPolicy,
  conversationPolicy: createDefaultConversationPolicy({
    resumesGoalWithContinuationMessage: true,
    messageSequence: {
      supported: true,
      normalOnly: true,
      showDuringApproval: true,
    },
  }),
  standInPolicy: acpStandInPolicy,
  routingPolicy: acpRoutingPolicy,
  subAdapters: listAcpSubAdapters(),
  usage: resolveAcpUsageService(),
  instanceManagement: acpInstanceManagementService,
  accountAuth: acpAccountAuthService,
}
