import type { RuntimeProvider } from '../contracts'
import { createDefaultStandInPolicy, defaultRoutingPolicy } from '../defaults'
import { claudeCodeConversationPolicy } from './conversationPolicy'
import { claudeCodeDescriptor } from './descriptor'
import { claudeCodeModelPolicy } from './modelPolicy'

export const claudeCodeProvider: RuntimeProvider = {
  ...claudeCodeDescriptor,
  modelPolicy: claudeCodeModelPolicy,
  conversationPolicy: claudeCodeConversationPolicy,
  standInPolicy: createDefaultStandInPolicy({ loadNativeCatalogInitially: false }),
  routingPolicy: defaultRoutingPolicy,
}
