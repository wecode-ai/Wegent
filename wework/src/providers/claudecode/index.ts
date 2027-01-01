import type { RuntimeProvider } from '../contracts'
import { createDefaultStandInPolicy, defaultRoutingPolicy } from '../defaults'
import { claudeCodeConversationPolicy } from './conversationPolicy'
import { claudeCodeDescriptor } from './descriptor'
import { claudeCodeModelPolicy } from './modelPolicy'
import { claudeUsageService } from './usage'

export const claudeCodeProvider: RuntimeProvider = {
  ...claudeCodeDescriptor,
  modelPolicy: claudeCodeModelPolicy,
  conversationPolicy: claudeCodeConversationPolicy,
  usage: claudeUsageService,
  standInPolicy: createDefaultStandInPolicy({ loadNativeCatalogInitially: false }),
  routingPolicy: defaultRoutingPolicy,
}
