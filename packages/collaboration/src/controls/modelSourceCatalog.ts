import { useMemo, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { UnifiedModel } from '@wegent/chat-core/models'
import { buildModelGroups, type groupModelsByFamily } from './model-ui'
import { modelSource } from './model-selector-utils'

type ModelGroups = ReturnType<typeof groupModelsByFamily>
type Catalog = Parameters<typeof groupModelsByFamily>[0]
export const MODEL_WINDOW_THRESHOLD = 64
type Source = { groups: ModelGroups; models: UnifiedModel[]; rows: SourceRows }
type Sources = Record<ReturnType<typeof modelSource>, Source>
const catalogs = new WeakMap<ModelGroups, Sources>()
type Row = { model: UnifiedModel } | { header: ModelGroups[number]['config'] }
export type SourceRows = {
  items: Row[]
  first: number
  last: number
  positions: Map<UnifiedModel, number>
}
function* buildSources(families: ModelGroups, incremental: boolean) {
  const cached = catalogs.get(families)
  if (cached) return cached
  const source = (): Source => ({
    groups: [],
    models: [],
    rows: { items: [], first: -1, last: -1, positions: new Map() },
  })
  const sources: Sources = {
    account: source(),
    cloud: source(),
    executor: source(),
    custom: source(),
  }
  for (const family of families) {
    const groups = new Map<Source, UnifiedModel[]>()
    for (const model of family.models) {
      if (incremental) yield
      const bucket = sources[modelSource(model)]
      let models = groups.get(bucket)
      if (!models) {
        models = []
        groups.set(bucket, models)
        bucket.groups.push({ config: family.config, models })
        bucket.rows.items.push({ header: family.config })
      }
      const { rows } = bucket
      const index = rows.items.length
      rows.items.push({ model })
      rows.positions.set(model, index)
      if (!model.compatibilityDisabled) {
        if (rows.first < 0) rows.first = index
        rows.last = index
      }
      bucket.models.push(model)
      models.push(model)
    }
  }
  catalogs.set(families, sources)
  return sources
}

export function desktopSources(families: ModelGroups) {
  const cached = catalogs.get(families)
  if (cached) return cached
  const builder = buildSources(families, false)
  let step = builder.next()
  while (!step.done) step = builder.next()
  return step.value
}

function* prepareGroups(models: Catalog, includeHidden: boolean) {
  const groups = yield* buildModelGroups(models, includeHidden, true)
  yield* buildSources(groups, true)
  return groups
}

async function loadGroups(models: Catalog, includeHidden: boolean, signal: AbortSignal) {
  const builder = prepareGroups(models, includeHidden)
  let start = performance.now()
  for (;;) {
    const next = builder.next()
    if (next.done) return next.value
    if (performance.now() - start < 4) continue
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    signal.throwIfAborted()
    start = performance.now()
  }
}

export function useModelGroupPreview(models: Catalog | undefined, includeHidden = false) {
  const resource = useMemo(
    () =>
      models
        ? createAsyncResource('model-groups', signal => loadGroups(models, includeHidden, signal))
        : undefined,
    [models, includeHidden]
  )
  return useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
}
