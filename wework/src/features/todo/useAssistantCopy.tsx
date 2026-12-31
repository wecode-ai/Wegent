import { useMemo, useState, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import {
  indexTemplateCatalog,
  prepareAgentTemplate,
  templateCapabilityNeeds,
  type AgentTemplate,
  type SharedWorkspaceApi,
  type WorkspaceProjectAgent,
} from '@wegent/collaboration'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import type { ComposerCatalogBinding } from '@/components/chat/composer/ComposerCatalogContext'
import type { StandInRole } from '@/api/personalStandIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { readAgentCopy, type AgentCopySource } from './agentCopySource'
import { useStandInComposerCatalog } from './useStandInComposerCatalog'
import { runtimeProjectKey } from '@/lib/runtime-project'
import type { RuntimeWorkListResponse } from '@/types/api'
import { standInProjectWorkspace } from './useStandInRuntimeWork'
import { useTranslation } from '@/hooks/useTranslation'

export function useRequirementsCatalog(
  role: StandInRole | undefined,
  runtimeWork: RuntimeWorkListResponse | null,
  services: WorkbenchServices
) {
  const { t } = useTranslation('common')
  const projectKey = role?.workspace?.projectKey
  const deviceId = role?.executionDeviceId
  const workspacePath = useMemo(() => {
    if (!projectKey || !deviceId) return null
    const project = runtimeWork?.projects.find(row => runtimeProjectKey(row.project) === projectKey)
    return (project && standInProjectWorkspace(project, deviceId)?.workspacePath) || null
  }, [projectKey, deviceId, runtimeWork])
  return useStandInComposerCatalog(
    deviceId
      ? { deviceId, scope: 'workspace', workspacePath, runtime: role?.model?.runtime }
      : null,
    services,
    t
  )
}

export type CopyRequest = {
  source: AgentCopySource
  listed?: WorkspaceProjectAgent
  localTemplate?: AgentTemplate
}
type Fields = Pick<StandInRole, 'name' | 'prompt' | 'teamRef'>
type Import = {
  source: AgentCopySource
  target: string
  draft: ReturnType<typeof prepareAgentTemplate>
  edited?: ReturnType<typeof prepareAgentTemplate>
}
type Draft = {
  owner: string
  mode: 'blank' | 'import'
  alternate?: Fields & { device: string }
  request?: CopyRequest
  imported?: Import
  replacement?: Import
  error?: 'copy_failed' | 'target_changed'
}

function start(owner: string, initial?: AgentCopySource): Draft {
  return initial
    ? { owner, mode: 'import', request: { source: initial } }
    : { owner, mode: 'blank' }
}

export type AssistantCopy = ReturnType<typeof useAssistantCopy>

export function useAssistantCopy({
  initial,
  role,
  api,
  services,
  catalog,
  update,
  userId,
}: {
  initial?: AgentCopySource
  role?: StandInRole
  api: SharedWorkspaceApi
  services: WorkbenchServices
  catalog: ComposerCatalogBinding
  update(fields: Fields): void
  userId: number
}) {
  const owner = JSON.stringify([userId, role?.id, initial])
  const target = JSON.stringify([
    role?.executionDeviceId,
    role?.model?.runtime,
    role?.workspace?.projectKey,
  ])
  const [state, setState] = useState(() => start(owner, initial))
  if (state.owner !== owner) setState(start(owner, initial))
  const [checking, setChecking] = useState(false)
  const importing = !!role && state.owner === owner && state.mode === 'import'
  const request = importing ? state.request : undefined
  const imported = importing ? state.imported : undefined
  const changed = imported && imported.target !== target

  const load = useStableEvent(
    async (
      { source, listed, localTemplate }: CopyRequest,
      edit?: AgentTemplate
    ): Promise<Import> => {
      if (source.userId !== userId) throw Error('Assistant owner changed')
      // Preview can reuse this picker's snapshot. Save always reads the source again.
      const template =
        source.local && localTemplate
          ? localTemplate
          : await readAgentCopy(source, api, services, listed)
      const needs = templateCapabilityNeeds(template)
      if (edit) {
        const extra = templateCapabilityNeeds(edit)
        needs.skills ||= extra.skills
        needs.plugins ||= extra.plugins
      }
      const capabilities = await catalog.listCapabilities?.(needs)
      const index = indexTemplateCatalog(capabilities ?? { apps: [], skills: [] })
      return {
        source,
        target,
        draft: prepareAgentTemplate(template, index),
        edited: edit && prepareAgentTemplate(edit, index),
      }
    }
  )
  const apply = (next: Import) => {
    const { name, prompt } = next.edited ?? next.draft
    setState({
      ...state,
      request: undefined,
      imported: next,
      replacement: undefined,
      error: undefined,
    })
    update({ name, prompt, teamRef: null })
  }
  const loaded = useStableEvent((next: Import) => {
    if (!role || next.source !== request?.source || next.target !== target) return
    const previous = imported?.draft
    const edited = role.name !== (previous?.name ?? '') || role.prompt !== (previous?.prompt ?? '')
    if (!edited) return apply(next)
    if (previous && next.source === imported?.source && previous.prompt === next.draft.prompt) {
      setState({ ...state, request: undefined, imported: next, error: undefined })
      return
    }
    setState({ ...state, request: undefined, replacement: next })
  })
  // Each selection owns its request. Detached sources cannot overwrite a newer draft.
  const resource = useMemo(
    () => request && createAsyncResource(target, () => load(request), { success: loaded }),
    [target, request, load, loaded]
  )
  const status = useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot
  ).status

  function switchMode(mode: Draft['mode']) {
    if (!role || mode === state.mode) return
    const { name, prompt, teamRef, executionDeviceId: device } = role
    const alternate = state.alternate
    setState({
      ...state,
      mode,
      alternate: { name, prompt, teamRef, device },
      request: undefined,
      replacement: undefined,
    })
    update({
      name: alternate?.name ?? '',
      prompt: alternate?.prompt ?? '',
      teamRef: alternate?.device === device ? alternate.teamRef : undefined,
    })
  }

  function select(request: CopyRequest) {
    setState({ ...state, request, replacement: undefined, error: undefined })
  }
  const blocked = importing && (!imported || !!request || !!state.replacement || !!changed)
  const isCurrent = useStableEvent(
    (draft: Draft, expected: string) =>
      draft === state && expected === target && state.owner === owner && importing
  )
  async function validate() {
    if (blocked || checking || !imported || !role) return false
    setChecking(true)
    try {
      const edit =
        role.prompt !== imported.draft.prompt ? { name: role.name, prompt: role.prompt } : undefined
      const next = await load({ source: imported.source }, edit)
      if (!isCurrent(state, target)) return false
      if (next.edited && next.edited.prompt !== role.prompt) {
        setState({ ...state, replacement: next })
        return false
      }
      if (
        next.target === target &&
        next.draft.prompt === imported.draft.prompt &&
        next.draft.missing.length === imported.draft.missing.length &&
        next.draft.missing.every((name, index) => name === imported.draft.missing[index])
      ) {
        setState({ ...state, error: undefined })
        return true
      }
      setState({ ...state, error: 'target_changed' })
    } catch {
      if (isCurrent(state, target)) setState({ ...state, error: 'copy_failed' })
    } finally {
      setChecking(false)
    }
    return false
  }
  const alternate = state.alternate
  return {
    importing,
    imported,
    checking,
    validate,
    switchMode,
    select,
    blocked,
    retainedEdits: !!(alternate?.name || alternate?.prompt || alternate?.teamRef),
    loading: !!request && status !== 'error',
    failed: status === 'error',
    error: importing ? (changed ? ('target_changed' as const) : state.error) : undefined,
    replacement: state.replacement,
    accept: () => {
      if (state.replacement) apply(state.replacement)
    },
    cancel: () => setState({ ...state, request: undefined, replacement: undefined }),
    retry: () => {
      const source = request?.source ?? imported?.source
      if (source) select({ source })
    },
  }
}
