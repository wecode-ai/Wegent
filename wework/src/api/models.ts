export { createModelApi } from '@wegent/chat-core/model-api'

import type { HttpRequestOptions } from './http'
import type { UnifiedModel, UnifiedModelListResponse } from '@/types/api'

export interface ModelApi {
  listModels(
    options?: HttpRequestOptions & {
      forceRefresh?: boolean
      cloudOnly?: boolean
      waitForCatalogs?: 'local' | 'all'
      deviceId?: string | null
    }
  ): Promise<UnifiedModelListResponse>
  /** Resolve one model even when it is hidden from the selector catalog. */
  getModel?(
    modelName: string,
    modelType?: string,
    clientOrigin?: string,
    modelCategoryType?: string
  ): Promise<UnifiedModel>
  /** The local scope invalidates reads started before a committed local edit. */
  refresh?(options?: { scope?: 'local' | 'cloud' | 'device'; deviceId?: string | null }): void
  subscribe?(onChange: () => void, options?: { deviceId?: string | null }): () => void
}
