import type { TemplateAgent } from './types'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import {
  runnerModelKey,
  type RunnerModel,
  type RunnerModelIdentity,
} from '../agent-form/runnerRouting'
import type { TemplateModelConfiguration } from './TemplateModelSelection'

export function createTemplateModelSources(
  runtime: TemplateAgent['runtime'],
  { host, projectId, environmentId, location, workspaceEnvironment }: TemplateModelConfiguration
) {
  const native = createAsyncResource('template-native-models', () =>
    environmentId
      ? host.listTemplateAgentModels!(runtime, {
          ...(workspaceEnvironment ? { workspaceEnvironment } : {}),
          projectId,
          environmentId,
          location,
        })
      : Promise.resolve({ models: [] as RunnerModel[] })
  )
  const cloud = createAsyncResource(
    'template-cloud-models',
    () =>
      (runtime !== 'acp' && host.listTemplateCloudAgentModels?.(runtime, projectId, location)) ||
      Promise.resolve([] as RunnerModel[])
  )
  let previousNative: RunnerModel[] | undefined
  let previousCloud: RunnerModel[] | undefined
  let models = new Map<string, RunnerModel>()
  let catalog: RunnerModel[] = []
  let defaultModel: RunnerModel | undefined
  const read = () => {
    const state = native.getSnapshot()
    const remote = cloud.getSnapshot()
    if (state.data?.models !== previousNative || remote.data !== previousCloud) {
      previousNative = state.data?.models
      previousCloud = remote.data
      models = new Map(
        [...(previousCloud ?? []), ...(previousNative ?? [])].map(model => [
          runnerModelKey(model),
          model,
        ])
      )
      catalog = [...models.values()]
      const defaults = catalog.filter(model => model.is_default)
      defaultModel = defaults.length === 1 ? defaults[0] : undefined
    }
    const loading = state.status === 'idle' || state.status === 'loading'
    const cloudLoading =
      runtime !== 'acp' && (remote.status === 'idle' || remote.status === 'loading')
    return {
      catalog,
      models,
      defaultModel,
      loading,
      cloudLoading,
      error: !loading && state.error !== undefined,
      cloudUnavailable: !cloudLoading && remote.error !== undefined,
    }
  }
  return { native, cloud, read }
}

/** Keep each agent's pick independent while sharing the device catalog. */
export function createTemplateModelCatalog(
  sources: ReturnType<typeof createTemplateModelSources>,
  requireExplicitSelection: boolean
) {
  const { native, cloud } = sources
  type Observer = {
    notify(): void
    change(model: RunnerModelIdentity | undefined): void
  }
  const observers = new Set<Observer>()
  let selected = ''
  let chosen = false
  let stop: (() => void) | undefined
  let reported = false
  let lastReported: RunnerModel | undefined
  const read = () => {
    const { catalog, models, defaultModel, loading, cloudLoading, error, cloudUnavailable } =
      sources.read()
    if (!loading && !error) {
      const initial =
        models.get(selected) ?? (!chosen && !requireExplicitSelection ? defaultModel : undefined)
      if (initial) chosen = true
      selected = initial ? runnerModelKey(initial) : ''
    }
    const model = loading || error ? undefined : models.get(selected)
    return {
      catalog,
      selected,
      model: model?.source === 'cloud' && (cloudLoading || cloudUnavailable) ? undefined : model,
      loading,
      cloudLoading,
      error,
      cloudUnavailable,
    }
  }
  let snapshot = read()
  const publish = () => {
    snapshot = read()
    const changed = !reported || lastReported !== snapshot.model
    reported = true
    lastReported = snapshot.model
    for (const observer of observers) {
      observer.notify()
      if (changed) observer.change(snapshot.model)
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(notify: () => void, change: Observer['change']) {
      const observer = { notify, change }
      observers.add(observer)
      if (!stop) {
        const stopNative = native.subscribe(publish)
        const stopCloud = cloud.subscribe(publish)
        stop = () => {
          stopNative()
          stopCloud()
        }
        publish()
      }
      return () => {
        observers.delete(observer)
        // A callback replacement transfers the live catalogs to the new observer.
        queueMicrotask(() => {
          if (observers.size) return
          stop?.()
          stop = undefined
          reported = false
        })
      }
    },
    select(key: string) {
      selected = key
      chosen = true
      publish()
    },
    refresh() {
      void native.reload()
      void cloud.reload()
    },
  }
}
