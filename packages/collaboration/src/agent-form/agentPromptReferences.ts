// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { AgentCapabilitySkill } from './AgentCapabilitiesSelector'
import { parseComposerReferences } from '../composer/composerReference'
import type { UnifiedAgentPluginRef, UnifiedAgentSkillRef } from './types'

export function createAgentPromptResolver(
  plugins: UnifiedAgentPluginRef[],
  skills: AgentCapabilitySkill[]
) {
  const pluginIds = new Map<string, string>()
  const skillPaths = new Map<string, AgentCapabilitySkill>()
  for (const plugin of plugins) {
    const href = 'plugin://' + plugin.pluginName + '@' + plugin.marketplaceId
    if (!pluginIds.has(href)) pluginIds.set(href, plugin.id)
    pluginIds.set('app://' + plugin.id, plugin.id)
  }
  for (const skill of skills) {
    const path = (skill.namespace || 'default') + '/' + skill.name
    if (!skillPaths.has(path)) skillPaths.set(path, skill)
  }
  return (value: string, retained?: ReadonlyMap<string, UnifiedAgentSkillRef>) =>
    resolveReferences(value, pluginIds, skillPaths, retained)
}

function resolveReferences(
  value: string,
  plugins: ReadonlyMap<string, string>,
  skills: ReadonlyMap<string, AgentCapabilitySkill>,
  retained?: ReadonlyMap<string, UnifiedAgentSkillRef>
): {
  pluginIds: Set<string>
  skillIds: Set<number>
  skillKeys: Set<string>
  retainedSkillNames: Set<string>
} {
  const pluginIds = new Set<string>()
  const skillKeys = new Set<string>()
  const skillIds = new Set<number>()
  const retainedSkillNames = new Set<string>()

  for (const { href } of parseComposerReferences(value)) {
    const plugin = plugins.get(href)
    if (plugin !== undefined) {
      pluginIds.add(plugin)
      continue
    }
    if (!href.startsWith('skill:///') || !href.endsWith('/SKILL.md')) continue
    const path = href.slice('skill:///'.length, -'/SKILL.md'.length)
    const separator = path.indexOf('/')
    if (separator <= 0) continue
    const namespace = path.slice(0, separator)
    const name = path.slice(separator + 1)
    const saved = retained?.get(name)
    if (saved) {
      if (saved.legacyNameOnly || (saved.namespace || 'default') === namespace)
        retainedSkillNames.add(name)
      continue
    }
    const skill = skills.get(path)
    if (skill) {
      skillKeys.add(agentPromptSkillKey(skill))
      skillIds.add(skill.id)
    }
  }

  return { pluginIds, skillIds, skillKeys, retainedSkillNames }
}

function agentPromptSkillKey(skill: AgentCapabilitySkill): string {
  return `${skill.namespace || 'default'}:${skill.name}`
}
