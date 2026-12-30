import type { RuntimeProvider } from '../contracts'
import {
  createDefaultConversationPolicy,
  createDefaultStandInPolicy,
  defaultRoutingPolicy,
} from '../defaults'
import { codexAuthService } from './auth'
import { codexDescriptor } from './descriptor'
import { codexInstructionsService } from './instructions'
import { codexModelPolicy } from './modelPolicy'
import { codexOfficialModelsService } from './officialModels'
import { codexPluginService } from './plugins'
import { codexProviderProxyService } from './providerProxy'
import { codexLifecycleService } from './runtimeLifecycle'
import { codexSettingsService } from './settings'
import { codexUsageService } from './usage'

export const codexProvider: RuntimeProvider = {
  ...codexDescriptor,
  modelPolicy: codexModelPolicy,
  conversationPolicy: createDefaultConversationPolicy({
    compactMode: 'rpc',
    usesLegacyHistory: true,
    preparesRollbackPayload: true,
    omitRuntimeInTaskAddress: true,
    preloadTurnNavigationOnPartialTranscript: true,
    resolveMessageEditPolicy() {
      return { kind: 'all' }
    },
    resolveImplicitThreadId(task) {
      const taskId = task.taskId.trim()
      return !task.optimistic && taskId ? taskId : null
    },
  }),
  standInPolicy: createDefaultStandInPolicy({ loadNativeCatalogInitially: true }),
  routingPolicy: defaultRoutingPolicy,
  auth: codexAuthService,
  officialModels: codexOfficialModelsService,
  instructions: codexInstructionsService,
  usage: codexUsageService,
  settings: codexSettingsService,
  providerProxy: codexProviderProxyService,
  lifecycle: codexLifecycleService,
  plugins: codexPluginService,
}
