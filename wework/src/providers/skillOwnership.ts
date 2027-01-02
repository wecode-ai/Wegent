import type { StandaloneSkill } from './pluginContracts'

export function isPluginSkill(skill: StandaloneSkill): boolean {
  return Boolean(skill.pluginId) || skill.path.replaceAll('\\', '/').includes('/plugins/')
}
