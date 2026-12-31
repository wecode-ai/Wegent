import { useMemo, useReducer } from 'react'
import { createRuntimeComposerPluginSource } from '@wegent/chat-core/runtime-composer-plugin-source'
import { readWorkspaceFileBytes } from '@wegent/chat-core/workspace-file-bytes'
import { createComposerCatalogStore } from '@wegent/collaboration/composer/createComposerCatalogStore'
import { createComposerPluginAssetReader } from '@wegent/collaboration/composer/pluginAssetReader'
import type { ComposerCatalogBinding } from '@/components/chat/composer/ComposerCatalogContext'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import {
  devicePluginSkillsChangedEvent,
  LOCAL_PLUGIN_SKILLS_CHANGED_EVENT,
} from '@/features/plugins/pluginTrial'
import { beginPluginRefreshDiagnostics } from '@/lib/plugin-refresh-diagnostics'
import type {
  RuntimeComposerCatalogTarget,
  RuntimeComposerCommand,
} from '@wegent/chat-core/runtime-composer-snapshot'

const emptyCatalog = async () => []

export function useRuntimeComposerCatalog(
  address: RuntimeComposerCatalogTarget | null,
  services: WorkbenchServices | undefined,
  translate: (key: string) => string
): ComposerCatalogBinding {
  const deviceId = address?.deviceId
  const [revision, invalidate] = useReducer((value: number) => value + 1, 0)
  useDOMEvent('window', devicePluginSkillsChangedEvent(deviceId ?? ''), invalidate, {
    enabled: Boolean(deviceId),
  })
  const taskId = address?.taskId
  const runtime = address?.runtime
  const scope = address && 'scope' in address ? address.scope : undefined
  const workspacePath = address && 'scope' in address ? address.workspacePath : null
  const readCatalog = services?.composerCatalogApi?.readCatalog
  const readPluginImage = services?.composerCatalogApi?.readPluginImage
  const readChunk = services?.deviceApi?.readWorkspaceFileChunk
  return useMemo(() => {
    if (import.meta.env.VITE_WEWORK_E2E === 'true') {
      console.debug(
        '[Wework] Composer catalog bound',
        JSON.stringify({ deviceId, taskId, scope, workspacePath, runtime, revision })
      )
    }
    const binding: ComposerCatalogBinding = {
      appsStore: createComposerCatalogStore(),
      catalogEvents: { catalogChanged: LOCAL_PLUGIN_SKILLS_CHANGED_EVENT },
    }
    // Each binding owns its device and task or workspace; catalogs never cross scopes.
    if (!deviceId || (!taskId && !scope))
      return { ...binding, listApps: emptyCatalog, listSkills: emptyCatalog }
    const nativeCommandsStore = createComposerCatalogStore<RuntimeComposerCommand>()
    const source = createRuntimeComposerPluginSource(
      async (target, refresh) => {
        if (!readCatalog) throw new Error('Composer catalog service is unavailable')
        const finishObservation = beginPluginRefreshDiagnostics('catalog')
        let snapshot
        try {
          snapshot = await readCatalog(target, refresh)
        } catch (error) {
          finishObservation?.('failed')
          throw error
        }
        finishObservation?.()
        nativeCommandsStore.replace(snapshot.nativeCommands ?? [])
        if (import.meta.env.VITE_WEWORK_E2E === 'true') {
          console.debug(
            '[Wework] Composer catalog resolved',
            JSON.stringify({
              target,
              workspacePath: snapshot.workspacePath,
              skills: snapshot.skills.map(skill => skill.name),
            })
          )
        }
        return snapshot
      },
      scope
        ? { deviceId, scope, workspacePath, ...(runtime ? { runtime } : {}) }
        : { deviceId, taskId: taskId!, ...(runtime ? { runtime } : {}) },
      translate,
      createComposerPluginAssetReader(
        async (reference, mimeType) => {
          if (!readChunk) throw new Error('Workspace file reader is unavailable')
          const bytes = await readWorkspaceFileBytes(reference, readChunk)
          return new Blob([bytes], { type: mimeType })
        },
        deviceId,
        readPluginImage
      )
    )
    return {
      ...binding,
      listCapabilities: source.listCapabilities,
      listApps: source.listApps,
      listSkills: source.listSkills,
      nativeCommandsStore,
    }
  }, [
    deviceId,
    revision,
    taskId,
    scope,
    workspacePath,
    runtime,
    readCatalog,
    readPluginImage,
    readChunk,
    translate,
  ])
}
