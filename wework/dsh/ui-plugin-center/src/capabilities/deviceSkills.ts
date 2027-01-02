import { createAsyncResource } from '@wegent/chat-core/async-resource'
import {
  isPluginSkill,
  listStandaloneSkills,
  setSkillEnabled,
  type StandaloneSkill,
} from '@/api/local/capabilities'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import {
  readRuntimeDeviceCatalog,
  type DeviceAccess,
} from '@/features/device-management/deviceInventorySource'
import { devicePluginSkillsChangedEvent } from '@/features/plugins/pluginTrial'
import { originOf } from './skillOrigin'

type SkillList = Awaited<ReturnType<typeof listStandaloneSkills>> & {
  setEnabled?: (skill: StandaloneSkill, enabled: boolean) => Promise<void>
}
async function readDeviceSkills(
  services: WorkbenchServices,
  deviceId: string,
  access: DeviceAccess,
  projectPath: string,
  peerCatalog?: () => ReturnType<typeof readRuntimeDeviceCatalog>
): Promise<SkillList> {
  if (access === 'local')
    return {
      ...(await listStandaloneSkills(projectPath || undefined, true)),
      setEnabled: (skill, enabled) => setSkillEnabled(skill.path, enabled),
    }
  if (access === 'peer') {
    // Remote access to another desktop permits the composer catalog, not configuration RPCs.
    const snapshot = await (peerCatalog
      ? peerCatalog()
      : readRuntimeDeviceCatalog(services, deviceId))
    if (snapshot.unavailableSources?.includes('codex-skills'))
      throw new Error('Skill catalog unavailable')
    return {
      skills: snapshot.skills
        .filter(skill => !skill.plugin_name)
        .map(skill => ({ ...skill, enabled: true, scope: skill.scope ?? 'user' })),
      errors: [],
    }
  }
  const api = services.projectDevicePluginApi?.(deviceId)
  if (!api?.readRemoteSkills) throw new Error('Remote skill inventory unavailable')
  const inventory = await api.readRemoteSkills()
  return {
    ...inventory,
    async setEnabled(skill, enabled) {
      await inventory.setEnabled(skill, enabled)
      window.dispatchEvent(new Event(devicePluginSkillsChangedEvent(deviceId)))
    },
  }
}

export function createDeviceSkills(
  services: WorkbenchServices,
  deviceId: string,
  access: DeviceAccess,
  projectPath: string,
  resourceKey = deviceId,
  peerCatalog?: () => ReturnType<typeof readRuntimeDeviceCatalog>
) {
  return createAsyncResource(resourceKey, async () => {
    const { skills, setEnabled, errors } = await readDeviceSkills(
      services,
      deviceId,
      access,
      projectPath,
      peerCatalog
    )
    const rows = skills
      .filter(skill => !isPluginSkill(skill))
      .map((skill, index) => {
        const origin = access === 'local' ? originOf(skill.path) : undefined
        const title = origin?.title || skill.name
        return {
          key: skill.path,
          index,
          enabled: skill.enabled,
          title,
          skill,
          origin,
          kind: origin?.kind ?? ('imported' as const),
          description: skill.description,
          text: [title, skill.name, skill.description, skill.path].join(' ').toLowerCase(),
        }
      })
    return { rows, setEnabled, errors, writing: false }
  })
}
export type DeviceSkillList = NonNullable<
  ReturnType<ReturnType<typeof createDeviceSkills>['getSnapshot']>['data']
>
