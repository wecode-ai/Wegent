import {
  assistantDefinitionName,
  type PersonalAssistantAccount,
} from '@/api/personalAssistantAccount'
import { newStandInRole, type StandInRole } from '@/api/personalStandIn'
import { useMemo } from 'react'
import type { StandInRoleLocation } from './useStandInRoleDirectory'

export interface StandInRoleSource {
  account?: PersonalAssistantAccount
  primaryDeviceId?: string
  roleLocations?: readonly StandInRoleLocation[]
}

/** Keep discovered device locations, using drafts and account definitions for display and missing roles. */
export function useStandInRoleCatalog(
  { account, primaryDeviceId, roleLocations }: StandInRoleSource,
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
        const role = newStandInRole(
          definition.bot.spec?.execution_policy?.environment_id ?? primaryDeviceId,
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
      rolesById.delete(entry.role.id)
      return role ? { ...entry.role, name: role.name, prompt: role.prompt } : entry.role
    })
    return { primaryDeviceId, roles: [...roles, ...rolesById.values()], retired }
  }, [draft, primaryDeviceId, definitions, roleLocations, retired])
}

export type StandInRoleCatalog = ReturnType<typeof useStandInRoleCatalog>
