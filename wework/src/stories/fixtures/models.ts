import type { UnifiedModel } from '@wegent/chat-core/models'
import { localCodexModelSource } from '@wegent/chat-core/runtime-model-catalog'

export const astra: UnifiedModel = {
  name: 'gpt-6.3-astra',
  modelId: 'gpt-6.3-astra',
  displayName: 'GPT-6.3 Astra',
  type: 'runtime',
  ...localCodexModelSource({
    providerId: 'openai',
    providerName: 'ChatGPT',
    providerType: 'official',
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  }),
}
