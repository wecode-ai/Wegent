import * as Crypto from 'expo-crypto'
import * as SecureStore from 'expo-secure-store'
import {
  modelInterfaceProviderId,
  modelInterfaceRuntimeConfig,
} from '../../../wework/electron/src/host/model-interface-runtime'
import type { RunnerModel } from '@/types/runtime'
import type { LocalRuntime } from './localRuntime'
import { phoneModelProviders } from './phoneModelProviders'

const MODELS_KEY = 'wework.mobile.responses-models.v1'
export interface PhoneLocalModel {
  id: string
  displayName: string
  baseUrl: string
  modelId: string
  apiKey: string
}
export type PhoneLocalModelInput = Omit<PhoneLocalModel, 'id'> & { id?: string }

export function normalizePhoneLocalModel(input: PhoneLocalModelInput): PhoneLocalModel {
  let url: URL
  try {
    url = new URL(input.baseUrl.trim())
  } catch (cause) {
    throw new Error('请填写完整的 HTTP / HTTPS 模型服务地址', { cause })
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error('请填写 HTTP / HTTPS 服务地址，账号密钥请使用 API Key 字段')
  const modelId = input.modelId.trim()
  if (!modelId) throw new Error('请输入模型 ID')
  return {
    id: input.id ?? Crypto.randomUUID(),
    displayName: input.displayName.trim() || modelId,
    baseUrl: url.toString().replace(/\/+$/, ''),
    modelId,
    apiKey: input.apiKey.trim(),
  }
}

export function phoneResponsesUrl(baseUrl: string): string {
  const url = new URL(baseUrl)
  const prefix = url.pathname.replace(/\/+$/, '').replace(/\/responses$/i, '')
  url.pathname = `${prefix}/responses`
  return url.toString()
}

/** Uses the PC model-interface contract; secrets never enter public catalog options. */
export function phoneLocalRunnerModel(model: PhoneLocalModel) {
  const name = `local-model:${model.id}`
  return {
    runtime: 'codex',
    provider: modelInterfaceProviderId(model.id),
    model_id: name,
    local_model_id: name,
    label: model.displayName,
    account_label: model.displayName,
    is_default: false,
    modelConfig: modelInterfaceRuntimeConfig({
      ...model,
      apiFormat: 'openai-responses',
      requestUrl: phoneResponsesUrl(model.baseUrl),
    }),
  }
}

class CatalogPendingError extends Error {}

export class PhoneLocalModelStore {
  private mutation: Promise<unknown> = Promise.resolve()
  private listeners = new Set<() => void>()
  private synchronizations = new WeakMap<object, Promise<void>>()
  private syncedModels = new WeakMap<
    object,
    {
      generation: number
      incomplete?: boolean
      model: string | undefined
      providers: object
      local: object
    }
  >()
  private pending = new WeakMap<object, 'task' | 'terminal' | 'request'>()

  hasPendingCatalog(runtime: object, commandExit = false) {
    return commandExit ? this.pending.get(runtime) === 'terminal' : this.pending.has(runtime)
  }

  private appliedCatalogs = new WeakMap<
    object,
    {
      generation?: number
      key: string
      entries: Map<string, Record<string, unknown>>
    }
  >()

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async list(): Promise<PhoneLocalModel[]> {
    await this.mutation
    return this.read()
  }

  save(input: PhoneLocalModelInput): Promise<PhoneLocalModel> {
    return this.change(async models => {
      const model = normalizePhoneLocalModel(input)
      if (input.id && !models.some(row => row.id === input.id))
        throw new Error('模型已被删除，请重新添加')
      return { models: [...models.filter(row => row.id !== model.id), model], result: model }
    })
  }

  remove(id: string): Promise<void> {
    return this.change(async models => ({
      models: models.filter(row => row.id !== id),
      result: undefined,
    }))
  }

  private savedPending = new WeakMap<
    object,
    { error: CatalogPendingError; generation: number; providers: object; local: object }
  >()

  async applySavedChanges(runtime: LocalRuntime, refresh: () => Promise<void>) {
    if (runtime.status.state !== 'running') return
    const generation = runtime.status.generation
    const providers = phoneModelProviders.configurationVersion
    const local = this.mutation
    try {
      await this.sync(runtime)
    } catch (error) {
      // A successful save can finish while the picker reports pending capabilities.
      if (!(error instanceof CatalogPendingError)) throw error
      const pending = { error, generation, providers, local }
      this.savedPending.set(runtime, pending)
      try {
        await refresh()
      } finally {
        if (this.savedPending.get(runtime) === pending) this.savedPending.delete(runtime)
      }
      return
    }
    await refresh()
  }

  sync(
    runtime: Pick<LocalRuntime, 'request'> & { status?: { generation: number } },
    selectedModelId?: string,
    reuseCurrent = false,
    retainCatalog?: (catalog: { models: RunnerModel[]; errors?: string[] }) => void
  ): Promise<void> {
    const previous = this.synchronizations.get(runtime) ?? Promise.resolve()
    const operation = previous
      .catch(() => undefined)
      .then(async () => {
        const generation = runtime.status?.generation
        const providers = phoneModelProviders.configurationVersion
        const local = this.mutation
        const synced = this.syncedModels.get(runtime)
        if (
          reuseCurrent &&
          generation !== undefined &&
          synced?.generation === generation &&
          !synced.incomplete &&
          synced.model === selectedModelId &&
          synced.providers === providers &&
          synced.local === local
        )
          return
        if (synced) synced.incomplete = true
        const listing = selectedModelId === undefined && reuseCurrent
        const [provider, standalone] = await Promise.allSettled([
          phoneModelProviders.runtimeConfiguration(),
          this.list(),
        ])
        const configuration = provider.status === 'fulfilled' ? provider.value : null
        const models = [
          ...(standalone.status === 'fulfilled' ? standalone.value.map(phoneLocalRunnerModel) : []),
          ...(configuration?.models ?? []),
        ]
        let failure =
          provider.status === 'rejected'
            ? provider.reason
            : standalone.status === 'rejected'
              ? standalone.reason
              : null
        if (
          failure &&
          !listing &&
          (!selectedModelId || !models.some(m => m.model_id === selectedModelId))
        )
          throw failure
        if (failure) {
          // Replacement is authoritative. Never drop an entry from an unreadable source.
          const existing = await runtime.request<{
            models: RunnerModel[]
            errors?: string[]
          }>('runtime.runner.catalog')
          const ids = new Set(models.map(model => model.model_id))
          if (
            !Array.isArray(existing.models) ||
            existing.models.some(row => {
              const id = row.local_model_id || row.model_id
              return id?.startsWith('local-model:') && !ids.has(id)
            })
          ) {
            retainCatalog?.(existing)
            // A partial read cannot replace the catalog. Reuse only a verified, unchanged source.
            const unchanged =
              provider.status === 'fulfilled'
                ? synced?.providers === providers &&
                  phoneModelProviders.configurationVersion === providers
                : synced?.local === local && this.mutation === local
            if (
              selectedModelId &&
              unchanged &&
              generation !== undefined &&
              synced?.generation === generation &&
              runtime.status?.generation === generation &&
              Array.isArray(existing.models) &&
              existing.models.some(
                row => (row.local_model_id || row.model_id) === selectedModelId
              ) &&
              (!configuration?.catalogByModel.has(selectedModelId) ||
                this.isApplied(runtime, generation, selectedModelId, configuration.catalogByModel))
            )
              return
            throw failure
          }
        }
        this.syncedModels.delete(runtime)
        const saved = listing ? this.savedPending.get(runtime) : undefined
        if (
          saved &&
          saved.generation === generation &&
          saved.providers === providers &&
          saved.local === local
        ) {
          this.savedPending.delete(runtime)
          failure ??= saved.error
        } else if (
          configuration &&
          (selectedModelId === undefined ||
            (configuration.catalogByModel.has(selectedModelId) &&
              !this.isApplied(runtime, generation, selectedModelId, configuration.catalogByModel)))
        ) {
          try {
            await this.prepareProviderCatalog(runtime, configuration.catalogByModel)
            this.pending.delete(runtime)
          } catch (error) {
            if (!listing) throw error
            failure ??= error
          }
        }
        if (new Set(models.map(model => model.model_id)).size !== models.length)
          throw new Error('本机模型 ID 重复，请检查单模型和服务商配置')
        await runtime.request('runtime.runner.local_models.replace', { models })
        await runtime.request('runtime.models.sync_creation_profiles', {
          profiles: models.map(model => ({
            runtime: model.runtime,
            modelName: model.model_id,
            label: model.label,
            modelConfig: model.modelConfig,
          })),
        })
        if (failure && listing) throw failure
        if (!failure && generation !== undefined && generation === runtime.status?.generation)
          this.syncedModels.set(runtime, { generation, model: selectedModelId, providers, local })
      })
    this.synchronizations.set(runtime, operation)
    return operation
  }

  private isApplied(
    runtime: object,
    generation: number | undefined,
    id: string,
    entries: Map<string, Record<string, unknown>>
  ) {
    const applied = this.appliedCatalogs.get(runtime)
    return (
      !!applied &&
      applied.generation === generation &&
      JSON.stringify(applied.entries.get(id)) === JSON.stringify(entries.get(id))
    )
  }

  private async prepareProviderCatalog(
    runtime: Pick<LocalRuntime, 'request'> & { status?: { generation: number } },
    catalogByModel: Map<string, Record<string, unknown>>
  ): Promise<void> {
    const models = [...catalogByModel.values()]
    const key = JSON.stringify(models)
    const previous = this.appliedCatalogs.get(runtime)
    if (
      !this.pending.has(runtime) &&
      ((!models.length && !previous) ||
        (previous?.key === key && previous.generation === runtime.status?.generation))
    )
      return
    const catalog = await runtime.request<{ alreadyLoaded?: boolean }>(
      'runtime.codex.catalog.custom.write',
      { models, checkLoaded: true }
    )
    if (!catalog.alreadyLoaded) {
      const result = await runtime.request<{
        restarted?: boolean
        activeTaskCount?: number
        backgroundTerminalCount?: number
      }>('runtime.codex.app_server.restart', { ifIdle: true })
      if (!result.restarted) {
        this.pending.set(
          runtime,
          result.activeTaskCount ? 'task' : result.backgroundTerminalCount ? 'terminal' : 'request'
        )
        throw new CatalogPendingError('模型配置已保存，执行器正忙，部分模型能力待应用')
      }
    }
    this.appliedCatalogs.set(runtime, {
      generation: runtime.status?.generation,
      key,
      entries: catalogByModel,
    })
  }

  private async read(): Promise<PhoneLocalModel[]> {
    const raw = await SecureStore.getItemAsync(MODELS_KEY)
    if (raw === null) return []
    const data: unknown = JSON.parse(raw)
    if (
      !Array.isArray(data) ||
      !data.every(isStoredModel) ||
      new Set(data.map(row => row.id)).size !== data.length
    )
      throw new Error('本机模型配置已损坏，请修复后重试')
    return data
  }

  private change<T>(
    operation: (models: PhoneLocalModel[]) => Promise<{ models: PhoneLocalModel[]; result: T }>
  ): Promise<T> {
    const pending = this.mutation.then(async () => {
      const { models, result } = await operation(await this.read())
      await SecureStore.setItemAsync(MODELS_KEY, JSON.stringify(models), {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      })
      for (const listener of this.listeners) listener()
      return result
    })
    this.mutation = pending.catch(() => undefined)
    return pending
  }
}

function isStoredModel(value: unknown): value is PhoneLocalModel {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  if (
    !['id', 'displayName', 'baseUrl', 'modelId', 'apiKey'].every(
      key => typeof row[key] === 'string'
    ) ||
    !row.id
  )
    return false
  try {
    normalizePhoneLocalModel(row as unknown as PhoneLocalModel)
    return true
  } catch {
    return false
  }
}

export const phoneLocalModels = new PhoneLocalModelStore()
