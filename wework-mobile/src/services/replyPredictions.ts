import { randomUUID } from 'expo-crypto'
import { modelSelectionFromRuntimeHandle } from '../../../packages/chat-core/src/runtime-model-selection'
import { isCloudModelType } from '../../../packages/chat-core/src/local-runtime-model'
import type { RuntimeTaskAddress } from '@/types/runtime'
import type { RuntimeSessionConfig } from './backendConfig'
import { isPhoneLocalDeviceId } from './localRuntime'
import { runtimeModelConfig } from './runtimeModelConfig'
import { requestReplyPrediction } from './replyPredictionRequest'
import type { RuntimeStream } from './runtimeStream'

export interface ReplyPredictionTarget {
  key: string
  owner: object
  request: (signal: AbortSignal) => Promise<string | null>
  accept: () => void
}

export function createPredictionCache() {
  return new Map<string, { key: string; text: string | null }>()
}

/** Keep only the latest result per conversation, including accepted and empty results. */
export function createReplyPredictions(
  stream: Pick<RuntimeStream, 'request'>,
  backend: Pick<RuntimeSessionConfig, 'apiBaseUrl' | 'backendUrl'> | null,
  accessToken: () => string,
  phoneResults = createPredictionCache()
) {
  const accountResults = createPredictionCache()
  return (address: RuntimeTaskAddress, latestTurnId: string): ReplyPredictionTarget => {
    const selection = modelSelectionFromRuntimeHandle(address.runtimeHandle)
    const cloud = isCloudModelType(selection?.modelType)
    const results = !cloud && isPhoneLocalDeviceId(address.deviceId) ? phoneResults : accountResults
    const scope = JSON.stringify([address.deviceId, address.taskId, address.workspacePath])
    const key = JSON.stringify([
      scope,
      address.threadId,
      latestTurnId,
      selection?.modelName,
      selection?.modelType,
      Object.entries(selection?.options ?? {}).sort(),
    ])
    return {
      key,
      owner: results,
      async request(signal) {
        const cached = results.get(scope)
        if (cached?.key === key) return cached.text
        let text: string | null = null
        try {
          const modelConfig = selection
            ? runtimeModelConfig(
                selection,
                cloud && backend ? { ...backend, token: accessToken() } : null
              ).modelConfig
            : undefined
          text = await requestReplyPrediction(
            stream,
            address,
            latestTurnId,
            modelConfig,
            `reply-prediction-${randomUUID()}`,
            signal
          )
          return text
        } finally {
          if (!signal.aborted) {
            results.set(scope, { key, text })
            if (results.size > 100) results.delete(results.keys().next().value!)
          }
        }
      },
      accept() {
        const entry = results.get(scope)
        if (entry?.key === key) entry.text = null
      },
    }
  }
}
