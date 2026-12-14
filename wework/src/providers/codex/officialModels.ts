import {
  builtinCodexCatalogModel,
  codexCatalogModelIdForUpstream,
} from '@wegent/chat-core/codex-catalog'
import {
  CODEX_OFFICIAL_UNAVAILABLE_MODEL_NAME,
  normalizeCodexOfficialModelList,
} from '@wegent/chat-core/codex-official-models'
import { ensureLocalExecutorStarted, requestLocalExecutor } from '@/desktop/localExecutor'
import type { LocalModelCatalogEntry } from '@/features/model-settings/localModelCatalog'
import type {
  LocalExecutorRequest,
  RuntimeModelCatalogOverride,
  RuntimeOfficialModelList,
  RuntimeProviderOfficialModelsService,
} from '../contracts'

export type CodexModelCatalogOverride = RuntimeModelCatalogOverride

function catalogObject(value: unknown): LocalModelCatalogEntry | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as LocalModelCatalogEntry)
    : null
}

export async function requestLocalCodexOfficialModels(
  request: LocalExecutorRequest = requestLocalExecutor
): Promise<RuntimeOfficialModelList> {
  const response = await request<unknown>('runtime.codex.models.list', {
    includeHidden: false,
  })
  return normalizeCodexOfficialModelList(response)
}

export async function getLocalCodexOfficialModels(): Promise<RuntimeOfficialModelList> {
  await ensureLocalExecutorStarted()
  return requestLocalCodexOfficialModels()
}

export async function getLocalCodexModelCatalogOverrides(
  slugs: string[],
  request: LocalExecutorRequest = requestLocalExecutor
): Promise<CodexModelCatalogOverride[]> {
  const response = await request<unknown>('runtime.codex.catalog.overrides.read', { slugs })
  const record =
    response && typeof response === 'object' && !Array.isArray(response)
      ? (response as Record<string, unknown>)
      : {}
  if (!Array.isArray(record.models)) return []
  return record.models.flatMap(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return []
    const model = value as Record<string, unknown>
    const slug = typeof model.slug === 'string' ? model.slug.trim() : ''
    const baseline = catalogObject(model.baseline)
    const effective = catalogObject(model.effective)
    return slug && baseline && effective
      ? [{ slug, baseline, effective, overridden: model.overridden === true }]
      : []
  })
}

export async function saveLocalCodexModelCatalogOverride(
  slug: string,
  entry: LocalModelCatalogEntry,
  request: LocalExecutorRequest = requestLocalExecutor
): Promise<void> {
  await request('runtime.codex.catalog.overrides.write', { slug, entry })
}

export async function deleteLocalCodexModelCatalogOverride(
  slug: string,
  request: LocalExecutorRequest = requestLocalExecutor
): Promise<void> {
  await request('runtime.codex.catalog.overrides.delete', { slug })
}

export const codexOfficialModelsService: RuntimeProviderOfficialModelsService = {
  unavailableModelName: CODEX_OFFICIAL_UNAVAILABLE_MODEL_NAME,
  resolveBuiltinCatalogModel: builtinCodexCatalogModel,
  resolveCatalogModelIdForUpstream: codexCatalogModelIdForUpstream,
  requestOfficialModels: requestLocalCodexOfficialModels,
  getOfficialModels: getLocalCodexOfficialModels,
  getCatalogOverrides: getLocalCodexModelCatalogOverrides,
  saveCatalogOverride: saveLocalCodexModelCatalogOverride,
  deleteCatalogOverride: deleteLocalCodexModelCatalogOverride,
}
