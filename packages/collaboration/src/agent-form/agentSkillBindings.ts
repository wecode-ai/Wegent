// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { AgentCapabilitySkill } from './AgentCapabilitiesSelector'
import type { UnifiedAgentSkillRef } from './types'

type CatalogSkill = AgentCapabilitySkill & { is_public: boolean }

const scopedName = (skill: AgentCapabilitySkill | UnifiedAgentSkillRef) =>
  `${skill.namespace || 'default'}:${skill.name}`

/** A maintainer's catalog may omit existing private bindings. Never resolve one to a namesake. */
export function resolveAgentSkillBindings(
  bindings: UnifiedAgentSkillRef[],
  catalog: CatalogSkill[]
) {
  const selected: number[] = []
  const retained: UnifiedAgentSkillRef[] = []
  if (!bindings.length) return { selected, retained }
  const byId = new Map<number, CatalogSkill>()
  const byName = new Map<string, CatalogSkill | null>()
  for (const skill of catalog) {
    byId.set(skill.id, skill)
    const name = scopedName(skill)
    byName.set(name, byName.has(name) ? null : skill)
  }
  for (const binding of bindings) {
    const key = scopedName(binding)
    // Older definitions don't carry an id. Only hydrate unambiguous references.
    const match = binding.skillId ? byId.get(binding.skillId) : byName.get(key)
    if (
      match &&
      scopedName(match) === key &&
      (binding.skillId || binding.legacyNameOnly || match.is_public === binding.isPublic)
    ) {
      selected.push(match.id)
    } else {
      retained.push(binding)
    }
  }
  return { selected, retained }
}
