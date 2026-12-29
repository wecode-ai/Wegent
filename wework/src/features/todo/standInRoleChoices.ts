import { standInRoleName, type StandInRole } from '@/api/personalStandIn'

/** Role IDs can be repeated across devices. Disambiguate only those names. */
export function standInRoleChoices(roles: readonly StandInRole[], unnamed: string) {
  const directory = new Map(
    roles.map(role => [JSON.stringify([role.id, role.executionDeviceId]), role])
  )
  const repeatedIds = new Set<string>()
  const seen = new Set<string>()
  for (const role of directory.values()) {
    if (seen.has(role.id)) repeatedIds.add(role.id)
    seen.add(role.id)
  }
  const choices = [...directory].map(([value, role], index) => {
    const name = standInRoleName(role, index, unnamed)
    return { value, label: repeatedIds.has(role.id) ? `${name} · ${role.executionDeviceId}` : name }
  })
  return { directory, choices, repeatedIds }
}
