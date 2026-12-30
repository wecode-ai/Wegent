import type { RuntimeLocalPluginApi as LocalCodexPluginApi } from '@/providers'
import type { SkillRef, UnifiedSkill } from '@/types/api'
import type { useWorkbenchAttachments } from './useWorkbenchAttachments'
import { getProjectChatScopeKey, hasBlankComposerContent } from './workbenchProviderHelpers'
// Keep memoized callbacks in independent scopes so they cannot retain prior provider renders.
import { localSkillReference } from '@/lib/local-skill-reference'
import { navigateTo } from '@/lib/navigation'
import { requestNewChatComposerFocus } from '@/lib/workbenchComposerFocus'
import type {
  LocalDeviceSkill,
  RuntimeGlobalIMNotificationUpdateRequest,
  RuntimeTaskAddress,
  RuntimeTaskIMNotificationSubscriptionRequest,
  User,
} from '@/types/api'
import type { WorkbenchState } from '@/types/workbench'
import type { ActionDispatch, RefObject } from 'react'
import { useCallback } from 'react'
import type { WorkbenchAction } from './workbenchReducer'
import type { ProjectInventory } from './workbenchContextTypes'
import {
  findSelectableProject,
  getDefaultProjectDeviceWorkspaceId,
  getRememberedStandaloneDeviceId,
  ordinaryStandaloneDeviceId,
  writeLastProjectId,
} from './workbenchRuntimeHelpers'
import type { WorkbenchServices } from './workbenchServices'
export function useListLocalSkills({
  localSkillsWorkspacePath,
  localPluginApi,
}: {
  localSkillsWorkspacePath: string | null
  localPluginApi: LocalCodexPluginApi
}) {
  return useCallback(() => {
    const cwds = localSkillsWorkspacePath ? [localSkillsWorkspacePath] : []
    return localPluginApi.listSkills({ cwds, forceReload: true })
  }, [localPluginApi, localSkillsWorkspacePath])
}

export function useStartNewSkillChat({
  availableSkills,
  listLocalSkills,
  state,
  setSelectedSkillsForScope,
  setDraftInputForScope,
  ownershipKey,
  dispatch,
  user,
  workspaceTabId,
}: {
  availableSkills: UnifiedSkill[]
  listLocalSkills: () => Promise<LocalDeviceSkill[]>
  state: WorkbenchState
  setSelectedSkillsForScope: (targetScopeKey: string, nextSkills: SkillRef[]) => void
  setDraftInputForScope: (scopeKey: string, value: string) => void
  ownershipKey: string
  dispatch: ActionDispatch<[action: WorkbenchAction]>
  user: User
  workspaceTabId: string | undefined
}) {
  const ordinaryDeviceId = ordinaryStandaloneDeviceId(state)
  return useCallback(
    async (
      skillNames: string[],
      options: { allowLocalSkills?: boolean; initialText?: string } = {}
    ): Promise<boolean> => {
      const requestedNames = skillNames.map(name => name.trim()).filter(Boolean)
      if (requestedNames.length === 0) {
        return false
      }

      const requestedUnifiedSkills = requestedNames.map(name =>
        availableSkills.find(
          skill =>
            skill.is_active && (skill.name === name || `${skill.namespace}:${skill.name}` === name)
        )
      )
      const unresolvedNames = requestedNames.filter((_, index) => !requestedUnifiedSkills[index])
      const localSkills =
        options.allowLocalSkills !== false && unresolvedNames.length > 0
          ? await listLocalSkills()
          : []
      const requestedLocalSkills = unresolvedNames.map(name =>
        localSkills.find(
          skill =>
            skill.name === name || (!skill.name.includes(':') && name.endsWith(`:${skill.name}`))
        )
      )
      if (requestedLocalSkills.some(skill => !skill)) return false
      const resolvedLocalSkills = requestedLocalSkills.filter((skill): skill is LocalDeviceSkill =>
        Boolean(skill)
      )

      const nextScopeKey = getProjectChatScopeKey({
        currentRuntimeTask: null,
        standaloneChatKey: state.standaloneChatKey + 1,
      })
      setSelectedSkillsForScope(
        nextScopeKey,
        requestedUnifiedSkills.flatMap(skill =>
          skill
            ? [
                {
                  name: skill.name,
                  namespace: skill.namespace,
                  is_public: skill.is_public,
                },
              ]
            : []
        )
      )
      if (resolvedLocalSkills.length > 0) {
        const references = resolvedLocalSkills.map((skill, index) => {
          const requestedName = unresolvedNames[index]
          const namespaceSeparator = requestedName.indexOf(':')
          const mentionName =
            namespaceSeparator > 0 ? requestedName.slice(0, namespaceSeparator) : skill.name
          return localSkillReference(skill, mentionName)
        })
        setDraftInputForScope(nextScopeKey, `${references.join(' ')} ${options.initialText ?? ''}`)
      }
      writeLastProjectId(ownershipKey, null)
      dispatch({
        type: 'project_cleared',
        standaloneDeviceId: getRememberedStandaloneDeviceId(user, state.devices, ordinaryDeviceId),
        standaloneWorkspacePath: null,
        startFreshChat: true,
      })
      navigateTo('/')
      requestNewChatComposerFocus(workspaceTabId)
      return true
    },
    [
      listLocalSkills,
      state.standaloneChatKey,
      state.devices,
      ordinaryDeviceId,
      setSelectedSkillsForScope,
      ownershipKey,
      dispatch,
      user,
      workspaceTabId,
      availableSkills,
      setDraftInputForScope,
    ]
  )
}

export function useStartStandaloneChat({
  ownershipKey,
  dispatch,
  user,
  state,
}: {
  ownershipKey: string
  dispatch: ActionDispatch<[action: WorkbenchAction]>
  user: User
  state: WorkbenchState
}) {
  const ordinaryDeviceId = ordinaryStandaloneDeviceId(state)
  return useCallback(
    (deviceId?: string) => {
      writeLastProjectId(ownershipKey, null)
      dispatch({
        type: 'project_cleared',
        standaloneDevicePinned: Boolean(deviceId),
        standaloneDeviceId:
          deviceId ?? getRememberedStandaloneDeviceId(user, state.devices, ordinaryDeviceId),
        standaloneWorkspacePath: null,
        startFreshChat: true,
      })
      navigateTo('/')
    },
    [ownershipKey, dispatch, user, state.devices, ordinaryDeviceId]
  )
}

export function useStartNewProjectChat({
  state,
  attachmentSelection,
  draftStore,
  projectSelectionStartedRef,
  ownershipKey,
  dispatch,
  workspaceTabId,
}: {
  state: WorkbenchState
  attachmentSelection: ReturnType<typeof useWorkbenchAttachments>
  draftStore: import('./scopedDraftStore').ScopedDraftStore
  projectSelectionStartedRef: RefObject<boolean>
  ownershipKey: string
  dispatch: ActionDispatch<[action: WorkbenchAction]>
  workspaceTabId: string | undefined
}) {
  const { projects, runtimeWork } = state
  return useCallback(
    (projectId: number, inventory: ProjectInventory = { projects, runtimeWork }) => {
      const deviceWorkspaceId = getDefaultProjectDeviceWorkspaceId(inventory.runtimeWork, projectId)
      const project = findSelectableProject(inventory.projects, inventory.runtimeWork, projectId)
      if (!project) return
      projectSelectionStartedRef.current = true
      writeLastProjectId(ownershipKey, project.id)
      dispatch({
        type: 'project_workspace_selected',
        project,
        deviceWorkspaceId,
        startFreshChat: Boolean(
          state.currentRuntimeTask &&
          !hasBlankComposerContent(state.standaloneChatKey, draftStore, attachmentSelection.model)
        ),
      })
      navigateTo('/')
      requestNewChatComposerFocus(workspaceTabId)
    },
    [
      runtimeWork,
      projects,
      state.standaloneChatKey,
      state.currentRuntimeTask,
      attachmentSelection.model,
      draftStore,
      projectSelectionStartedRef,
      ownershipKey,
      dispatch,
      workspaceTabId,
    ]
  )
}

export function useListImPrivateSessions({
  resolvedServices,
}: {
  resolvedServices: WorkbenchServices
}) {
  return useCallback(
    () =>
      resolvedServices.imSessionApi?.listPrivateSessions() ??
      Promise.resolve({ total: 0, items: [] }),
    [resolvedServices]
  )
}

export function useGetImNotificationSettings({
  resolvedServices,
}: {
  resolvedServices: WorkbenchServices
}) {
  return useCallback(() => {
    if (!resolvedServices.runtimeWorkApi) {
      return Promise.reject(new Error('Runtime work API is unavailable'))
    }
    return resolvedServices.runtimeWorkApi.getImNotificationSettings()
  }, [resolvedServices])
}

export function useUpdateGlobalImNotification({
  resolvedServices,
}: {
  resolvedServices: WorkbenchServices
}) {
  return useCallback(
    (data: RuntimeGlobalIMNotificationUpdateRequest) => {
      if (!resolvedServices.runtimeWorkApi) {
        return Promise.reject(new Error('Runtime work API is unavailable'))
      }
      return resolvedServices.runtimeWorkApi.updateGlobalImNotification(data)
    },
    [resolvedServices]
  )
}

export function useSubscribeRuntimeTaskNotifications({
  resolvedServices,
}: {
  resolvedServices: WorkbenchServices
}) {
  return useCallback(
    (data: RuntimeTaskIMNotificationSubscriptionRequest) => {
      if (!resolvedServices.runtimeWorkApi) {
        return Promise.reject(new Error('Runtime work API is unavailable'))
      }
      return resolvedServices.runtimeWorkApi.subscribeRuntimeTaskNotifications(data)
    },
    [resolvedServices]
  )
}

export function useUnsubscribeRuntimeTaskNotifications({
  resolvedServices,
}: {
  resolvedServices: WorkbenchServices
}) {
  return useCallback(
    (address: RuntimeTaskAddress) => {
      if (!resolvedServices.runtimeWorkApi) {
        return Promise.reject(new Error('Runtime work API is unavailable'))
      }
      return resolvedServices.runtimeWorkApi.unsubscribeRuntimeTaskNotifications(address)
    },
    [resolvedServices]
  )
}

export function useSetWorkbenchError({
  dispatch,
}: {
  dispatch: ActionDispatch<[action: WorkbenchAction]>
}) {
  return useCallback((error: string | null) => dispatch({ type: 'error_set', error }), [dispatch])
}
