import { useMemo } from 'react'
import { createRuntimeComposerPluginSource } from '@wegent/chat-core/runtime-composer-plugin-source'
import { readWorkspaceFileBytes } from '@wegent/chat-core/workspace-file-bytes'
import { createComposerCatalogStore } from '@wegent/collaboration/composer/createComposerCatalogStore'
import { createComposerPluginAssetReader } from '@wegent/collaboration/composer/pluginAssetReader'
import type { ComposerCatalogBinding } from '@/components/chat/composer/ComposerCatalogContext'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { LOCAL_PLUGIN_SKILLS_CHANGED_EVENT } from '@/features/plugins/pluginTrial'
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
  const taskId = address?.taskId
  const runtime = address?.runtime
  const scope = address && 'scope' in address ? address.scope : undefined
  const workspacePath = address && 'scope' in address ? address.workspacePath : null
  const readCatalog = services?.composerCatalogApi?.readCatalog
  const readChunk = services?.deviceApi?.readWorkspaceFileChunk
  return useMemo(() => {
    if (import.meta.env.VITE_WEWORK_E2E === 'true') {
      console.debug(
        '[Wework] Composer catalog bound',
        JSON.stringify({ deviceId, taskId, scope, workspacePath, runtime })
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
      createComposerPluginAssetReader(async (reference, mimeType) => {
        if (!readChunk) throw new Error('Workspace file reader is unavailable')
        try {
          const bytes = await readWorkspaceFileBytes(reference, readChunk)
          return new Blob([bytes], { type: mimeType })
        } catch (error) {
          if (import.meta.env.VITE_WEWORK_E2E === 'true') {
            // Native errors may contain user paths. Record only the operation and OS code.
            const message = error instanceof Error ? error.message : ''
            const operation = message.match(
              /^(Invalid workspace path|Failed to resolve workspace file|Failed to read file metadata|Failed to open file|Failed to read file|File path is outside workspace|Executor returned an invalid workspace image chunk)/
            )?.[1]
            console.warn(
              '[Wework] Composer plugin image read failed',
              JSON.stringify({
                operation: operation ?? 'other',
                osCode: message.match(/os error (\d+)/)?.[1],
                pathLength: reference.workspace_path.length + reference.path.length + 1,
                mimeType,
              })
            )
          }
          throw error
        }
      }, deviceId)
    )
    return {
      ...binding,
      listApps: source.listApps,
      listSkills: source.listSkills,
      nativeCommandsStore,
    }
  }, [deviceId, taskId, scope, workspacePath, runtime, readCatalog, readChunk, translate])
}
