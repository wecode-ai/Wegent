import { findRuntimeProvider } from '@/providers'
import type {
  ReplyPredictionLearningModelConfig,
  ReplyPredictionLearningReport,
  ReplyPredictionLearningSavePatch,
  WorkbenchServices,
} from '@/features/workbench/workbenchServices'
import type { ModelSelectionConfig } from '@/types/api'
import {
  cancellableTextGeneration,
  textGenerationRequest,
} from '@/api/runtime/textGenerationCancellation'

function toModelSelection(
  model: ReplyPredictionLearningModelConfig | null | undefined
): ModelSelectionConfig | null {
  if (!model) return null
  const modelName = model.executionModelId?.trim() || model.modelName.trim()
  if (!modelName) return null
  return {
    modelName,
    modelType: model.executionModelType ?? model.modelType ?? null,
    ...(model.options ? { options: model.options } : {}),
  }
}

export function createReplyPredictionApi(
  request: <T>(method: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<T>,
  resolveModelConfig: (
    selection: ModelSelectionConfig | null | undefined
  ) => Promise<Record<string, unknown> | undefined>
): NonNullable<WorkbenchServices['replyPredictionApi']> {
  return {
    predict(data) {
      return cancellableTextGeneration(data.signal, 30000, async signal => {
        const runtime = data.address.runtime ?? data.address.runtimeHandle?.runtime
        const provider =
          typeof runtime === 'string' && runtime ? findRuntimeProvider(runtime) : undefined
        if (typeof runtime === 'string' && runtime) {
          if (
            !provider?.capabilities.supportsReplyPrediction ||
            provider.modelPolicy.supportsTaskReplyPrediction?.(
              data.address,
              data.modelSelection
            ) === false
          ) {
            return { suggestion: null }
          }
        }
        const modelConfig =
          !provider || provider.capabilities.requiresModelCatalogReady
            ? await resolveModelConfig(data.modelSelection)
            : undefined
        signal.throwIfAborted()
        const requestId = `reply-prediction-${crypto.randomUUID()}`
        return textGenerationRequest(
          signal,
          () =>
            request<{ suggestion: string | null }>(
              'runtime.text.predict_reply',
              {
                ...data.address,
                latestTurnId: data.latestTurnId,
                requestId,
                ...(modelConfig ? { modelConfig } : {}),
              },
              signal
            ),
          () =>
            request('runtime.text.cancel', {
              deviceId: data.address.deviceId,
              taskId: requestId,
            })
        )
      })
    },
    learning: {
      get() {
        return request<ReplyPredictionLearningReport>('runtime.reply_prediction.learning.get', {})
      },
      save(patch: ReplyPredictionLearningSavePatch) {
        return request<ReplyPredictionLearningReport>('runtime.reply_prediction.learning.save', {
          ...patch,
        })
      },
      async run(model?: ReplyPredictionLearningModelConfig | null) {
        const modelConfig = model ? await resolveModelConfig(toModelSelection(model)) : undefined
        return request<{
          status: 'started' | 'busy' | 'disabled' | 'insufficient'
          report: ReplyPredictionLearningReport
        }>('runtime.reply_prediction.learning.run', {
          ...(modelConfig ? { modelConfig } : {}),
        })
      },
      undo() {
        return request<ReplyPredictionLearningReport>('runtime.reply_prediction.learning.undo', {})
      },
      clear(options) {
        return request<ReplyPredictionLearningReport>('runtime.reply_prediction.learning.clear', {
          clearSamples: options?.clearSamples ?? true,
          clearProfile: options?.clearProfile ?? false,
        })
      },
    },
  }
}
