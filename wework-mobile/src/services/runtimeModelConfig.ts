import {
  applyRuntimeModelOptionValues,
  resolveLocalRuntimeModelConfig,
} from '../../../packages/chat-core/src/local-runtime-model'
import type { RuntimeSessionConfig } from './backendConfig'
import type { ModelSelectionConfig } from '@/types/runtime'

export function runtimeModelConfig(
  selection: ModelSelectionConfig,
  context: (Pick<RuntimeSessionConfig, 'apiBaseUrl' | 'backendUrl'> & { token: string }) | null
) {
  const gateway = context
    ? {
        baseUrl: `${context.apiBaseUrl.replace(/\/+$/, '')}/runtime-work/llm-responses-proxy`,
        backendUrl: context.backendUrl,
        apiKey: context.token,
      }
    : undefined
  const modelConfig = applyRuntimeModelOptionValues(
    resolveLocalRuntimeModelConfig({
      runtime: 'codex',
      modelName: selection.modelName,
      modelType: selection.modelType,
      modelOptions: selection.options,
      cloudModelGateway: gateway,
    }),
    selection.options
  )
  return { modelConfig, gateway }
}
