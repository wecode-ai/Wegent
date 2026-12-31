import type { TemplateOption } from '@wegent/collaboration'
import { LOCAL_USER } from '@/api/local/localSession'
import { assistantDefinitionName } from '@/api/personalAssistantAccount'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'

export type AssistantTemplateServices = Pick<
  WorkbenchServices,
  'standInApi' | 'getLocalRuntimeSidebarIdentity' | 'personalAssistantAccountApi'
> & { userId: number }

export async function assistantTemplates(
  services: AssistantTemplateServices,
  primaryName: string,
  device?: string
): Promise<TemplateOption[]> {
  const { userId, personalAssistantAccountApi, standInApi } = services
  const account = !device && userId !== LOCAL_USER.id && (await personalAssistantAccountApi?.get())
  if (account) {
    const available = (item: (typeof account.definitions)[number]) =>
      !item.stopped && !item.stopPending && (item.team?.spec.members.length ?? 1) <= 1
    const retired = new Set(account.retiredRoleIds)
    return account.definitions
      .filter(item => !retired.has(item.roleId) && available(item))
      .map(item => {
        const name =
          assistantDefinitionName(item) ||
          (item.roleId === '@primary' ? primaryName : item.bot.metadata.name)
        return {
          id: item.roleId,
          name,
          read: async (refresh = false) => {
            if (!refresh) return { name, prompt: item.ghost.spec.systemPrompt }
            const fresh = await personalAssistantAccountApi?.get()
            const role = fresh?.definitions.find(role => role.roleId === item.roleId)
            if (!role || fresh?.retiredRoleIds.includes(item.roleId) || !available(role))
              throw new Error('Assistant unavailable')
            return { name, prompt: role.ghost.spec.systemPrompt }
          },
        }
      })
  }
  const local = device ? { deviceId: device } : await services.getLocalRuntimeSidebarIdentity?.()
  if (!local || !standInApi) return []
  const get = async (promptTeamRoleId?: string) => {
    const profile = await standInApi.personalGet(userId, local.deviceId, {
      deviceSettingsOnly: true,
      promptTeamRoleId,
    })
    if (profile.userId !== userId || profile.executionDeviceId !== local.deviceId)
      throw new Error('Assistant identity changed')
    return profile
  }
  const profile = await get()
  const roles = profile.primary
    ? [{ ...profile.primary, id: '@primary', name: primaryName }, ...profile.roles]
    : profile.roles
  return roles.map(({ id, name, prompt, teamRef }) => ({
    id,
    name,
    read: async (refresh = false) => {
      const linked = teamRef?.startsWith('LA-')
      if (!refresh && !linked) return { name, prompt }
      const current = await get(linked ? id : undefined)
      const role = id === '@primary' ? current.primary : current.roles.find(item => item.id === id)
      if (!role || role.teamRef !== teamRef) throw new Error('Assistant reference changed')
      if (!linked) return { name, prompt: role.prompt }
      if (typeof current.referencedTeamPrompt !== 'string')
        throw new Error('Assistant reference changed')
      return { name, prompt: current.referencedTeamPrompt }
    },
  }))
}
