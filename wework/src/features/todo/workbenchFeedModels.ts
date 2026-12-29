import { isCloudModelType } from '@wegent/chat-core/local-runtime-model'
import type { FeedModel } from '@wegent/collaboration/project-workbench'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import {
  selectedModelExecutionFields,
  supportsLocalTextGeneration,
} from '@/features/workbench/runtimeModelSelection'
import { getModelDisplayLabel, modelSelectionKey } from '@/lib/model-ui'

export async function workbenchFeedModels(
  services: Pick<WorkbenchServices, 'modelApi' | 'textGenerationApi'>,
  cloudOnly = false
): Promise<FeedModel[]> {
  const generation = services.textGenerationApi
  if (!generation) return []
  const { data } = await services.modelApi.listModels()
  const available = new Map<string, FeedModel>()
  for (const model of data) {
    if (!supportsLocalTextGeneration(model) || (cloudOnly && !isCloudModelType(model.type)))
      continue
    const id = modelSelectionKey(model)
    if (available.has(id)) continue
    const selection = selectedModelExecutionFields(model, {})
    const modelId = selection.modelId
    if (!modelId) continue
    available.set(id, {
      id,
      label: getModelDisplayLabel(model) || modelId,
      generate: ({ instruction, input }, signal) =>
        generation.generateText({
          ...selection,
          modelId,
          signal,
          timeoutMs: 65_000,
          title: 'Project integration',
          prompt: instruction + '\n' + JSON.stringify(input),
        }),
    })
  }
  return Array.from(available.values())
}
