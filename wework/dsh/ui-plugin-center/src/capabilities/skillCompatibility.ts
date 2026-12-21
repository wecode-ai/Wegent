import type { SkillRequirements } from '@/api/local/capabilities'
import type { SkillCatalogEntry } from '@/api/wegentSkillSource'

// Catalog responses omit frontmatter. Only hint for reviewed releases of
// built-in Wegent skills, never for a personal or team skill with the same name.
// A preview of the actual archive takes precedence, including an empty declaration.
const builtinRequirements = new Map<string, 'mcp' | 'provider'>([
  ['prompt-optimization@2.0.0', 'mcp'],
  ['subscription-manager@1.0.0', 'mcp'],
  ['interactive-form-question@2.0.0', 'mcp'],
  ['web-tools@1.0.0', 'mcp'],
  ['image-tools@1.0.0', 'mcp'],
  ['dingtalk-table@1.0.0', 'mcp'],
  ['dingtalk-ai-table@1.0.0', 'mcp'],
  ['mermaid-diagram@2.0.0', 'provider'],
  ['sandbox@2.1.0', 'provider'],
  ['subagent@1.0.0', 'provider'],
])

export type PreviewCheck =
  | { status: 'unavailable' | 'archiveFailed' }
  | { status: 'downloaded'; requirements?: SkillRequirements }

export function checkKey(item: SkillCatalogEntry) {
  return JSON.stringify([item.id, item.namespace, item.name, item.version, item.updated_at])
}

export function localCompatibility(item: SkillCatalogEntry, requirements?: SkillRequirements) {
  if (requirements) {
    if (requirements.provider && requirements.mcp) return 'both'
    if (requirements.provider) return 'provider'
    if (requirements.mcp) return 'mcp'
    if (requirements.scripts) return 'scripts'
    return 'noDeclaredTools'
  }
  const builtin =
    item.official && item.namespace === 'default'
      ? builtinRequirements.get(item.name + '@' + item.version)
      : undefined
  if (builtin) return builtin
  const shells = item.bindShells ?? []
  if (shells.includes('Codex') || shells.includes('ClaudeCode')) return 'localShell'
  return shells.length ? 'otherShell' : 'unchecked'
}

export function needsSetup(local: ReturnType<typeof localCompatibility>) {
  return local === 'provider' || local === 'mcp' || local === 'both'
}
