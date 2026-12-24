import type { UnifiedModel } from './models'
import { getClientRequestCache, withRequestDeadline } from './request-cache'

export interface ModelRequestOptions {
  signal?: AbortSignal
  forceRefresh?: boolean
  clientOrigin?: string
}

export function createModelApi(client: {
  get<T>(path: string, options?: ModelRequestOptions): Promise<T>
  getCacheScope?(): unknown
}) {
  const catalog = getClientRequestCache(client)

  async function loadModels(endpoint: string): Promise<{ data: UnifiedModel[] }> {
    return withRequestDeadline(signal =>
      client.get<{ data: UnifiedModel[] }>(endpoint, {
        signal,
      })
    )
  }

  return {
    listModels(options?: ModelRequestOptions): Promise<{ data: UnifiedModel[] }> {
      const query = new URLSearchParams()
      query.set('include_config', 'true')
      query.set('scope', 'all')
      query.set('model_category_type', 'llm')
      query.set('client_origin', options?.clientOrigin ?? 'wework')
      const endpoint = `/models/unified?${query.toString()}`
      return catalog.get<{ data: UnifiedModel[] }>(
        endpoint,
        () => loadModels(endpoint),
        options?.forceRefresh ? 0 : 300_000,
        options?.signal
      )
    },
    getModel(
      modelName: string,
      modelType?: string,
      clientOrigin?: string,
      modelCategoryType?: string
    ): Promise<UnifiedModel> {
      // The single-model endpoint still resolves public models hidden from the
      // selector, which lets an existing conversation keep its recorded model.
      const query = new URLSearchParams()
      if (modelType) query.set('model_type', modelType)
      if (clientOrigin) query.set('client_origin', clientOrigin)
      if (modelCategoryType) query.set('model_category_type', modelCategoryType)
      const suffix = query.toString()
      return withRequestDeadline(signal =>
        client.get<UnifiedModel>(
          `/models/unified/${encodeURIComponent(modelName)}${suffix ? `?${suffix}` : ''}`,
          { signal }
        )
      )
    },
  }
}
