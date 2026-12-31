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
    const retired = new Set(account.retiredRoleIds)
    return account.definitions
      .filter(
        item =>
          !retired.has(item.roleId) &&
          !item.stopped &&
          !item.stopPending &&
          (item.team?.spec.members.length ?? 1) <= 1
      )
      .map(item => {
        const name =
          assistantDefinitionName(item) ||
          (item.roleId === '@primary' ? primaryName : item.bot.metadata.name)
        return {
          id: item.roleId,
          name,
          read: async () => ({ name, prompt: item.ghost.spec.systemPrompt }),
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
    read: async () => {
      if (!teamRef?.startsWith('LA-')) return { name, prompt }
      const current = await get(id)
      const role = id === '@primary' ? current.primary : current.roles.find(item => item.id === id)
      if (role?.teamRef !== teamRef || typeof current.referencedTeamPrompt !== 'string')
        throw new Error('Assistant reference changed')
      return { name, prompt: current.referencedTeamPrompt }
    },
  }))
}
