import { resolveAssistantExecutionDevice } from '@/api/assistantChatDirectory'
import {
  assistantDefinitionName,
  type PersonalAssistantAccount,
} from '@/api/personalAssistantAccount'
import { newStandInRole, type StandInRole } from '@/api/personalStandIn'
import { useMemo } from 'react'
import type { StandInRoleLocation } from './useStandInRoleDirectory'

export interface StandInRoleSource {
  isKnownAssistantDevice?: (id: string) => boolean
  account?: PersonalAssistantAccount
  primaryDeviceId?: string
  roleLocations?: readonly StandInRoleLocation[]
}

/** Keep discovered device locations, using drafts and account definitions for display and missing roles. */
export function useStandInRoleCatalog(
  { account, primaryDeviceId, roleLocations, isKnownAssistantDevice }: StandInRoleSource,
  draft?: readonly StandInRole[]
) {
  const definitions = account?.definitions
  const retired = useMemo(() => new Set(account?.retiredRoleIds), [account?.retiredRoleIds])
  return useMemo(() => {
    const rolesById = new Map(draft?.map(role => [role.id, role]))
    if (primaryDeviceId) {
      for (const definition of definitions ?? []) {
        const { roleId } = definition
        if (roleId === '@primary' || rolesById.has(roleId)) continue
        const configured = definition.bot.spec?.execution_policy?.environment_id
        const role = newStandInRole(
          isKnownAssistantDevice
            ? resolveAssistantExecutionDevice(
                configured,
                primaryDeviceId,
                primaryDeviceId,
                isKnownAssistantDevice
              )
            : (configured ?? primaryDeviceId),
          roleId
        )
        rolesById.set(roleId, {
          ...role,
          name: assistantDefinitionName(definition) ?? role.name,
          prompt: definition.ghost.spec.systemPrompt,
        })
      }
    }
    const roles = (roleLocations ?? []).map(entry => {
      const role = rolesById.get(entry.role.id)
      // Another device can publish the same ID before this role's device responds.
      if (!role || role.executionDeviceId !== entry.deviceId) return entry.role
      rolesById.delete(entry.role.id)
      return { ...entry.role, name: role.name, prompt: role.prompt }
    })
    return {
      primaryDeviceId,
      unlocatedRoles: rolesById,
      roles: [...roles, ...rolesById.values()],
      retired,
    }
  }, [draft, primaryDeviceId, definitions, roleLocations, retired, isKnownAssistantDevice])
}

export type StandInRoleCatalog = ReturnType<typeof useStandInRoleCatalog>
