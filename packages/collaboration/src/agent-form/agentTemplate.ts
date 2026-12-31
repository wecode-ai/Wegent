import type { LocalDeviceApp, LocalDeviceSkill } from '@wegent/chat-core/runtime-composer-catalog'
import { appReference, skillReference } from '@wegent/chat-core/runtime-composer-references'
import {
  classifyComposerReference,
  composerSkillName,
  parseComposerReferences,
} from '../composer/composerReference'
import type { UnifiedAgentPluginRef, UnifiedAgentSkillRef } from './types'

export interface AgentTemplate {
  name: string
  prompt: string
  skills?: UnifiedAgentSkillRef[]
  plugins?: UnifiedAgentPluginRef[]
}

export function templateCapabilityNeeds(source?: AgentTemplate) {
  let skills = !!source?.skills?.length
  let plugins = !!source?.plugins?.length
  for (const { label, href } of parseComposerReferences(source?.prompt ?? '')) {
    const kind = classifyComposerReference(label, href)
    if (kind === 'plugin' || kind === 'app') plugins = true
    if (kind === 'skill' || href.startsWith('skill:///')) skills = true
  }
  return { skills, plugins }
}

export function rewriteTemplateReferences(
  prompt: string,
  replace: (name: string, href: string) => string | undefined
) {
  let result = ''
  let offset = 0
  for (const { start, end, label, href } of parseComposerReferences(prompt)) {
    if (!classifyComposerReference(label, href) && !href.startsWith('skill:///')) continue
    const value = replace(composerSkillName(label).name, href)
    if (value === undefined) continue
    result += prompt.slice(offset, start) + value
    offset = end
  }
  return result + prompt.slice(offset)
}

export function templatePlugins(plugins: UnifiedAgentPluginRef[], local = false) {
  return plugins.filter(plugin => plugin.catalogSource !== (local ? 'cloud' : 'local'))
}

export interface TemplateOption {
  id: string
  name: string
  read(refresh?: boolean): Promise<AgentTemplate>
}

export interface TemplateCatalog {
  skills: LocalDeviceSkill[]
  apps: LocalDeviceApp[]
}

// Only target catalog entries can produce active references. Never publish source device paths.
export function indexTemplateCatalog(target: TemplateCatalog) {
  const skills = new Map<string, LocalDeviceSkill | null>()
  const paths = new Map<string, LocalDeviceSkill | null>()
  for (const skill of target.skills) {
    skills.set(skill.name, skills.has(skill.name) ? null : skill)
    paths.set(skill.path, paths.has(skill.path) ? null : skill)
  }
  const apps = new Map<string, LocalDeviceApp | null>()
  for (const app of target.apps) {
    if (app.isAccessible === false || app.isEnabled === false) continue
    for (const uri of new Set([app.skillPath, app.pluginUri, 'app://' + app.id])) {
      if (uri) apps.set(uri, apps.has(uri) ? null : app)
    }
  }
  return { apps, skills, paths }
}

export function prepareAgentTemplate(
  source: AgentTemplate,
  { apps, skills, paths }: ReturnType<typeof indexTemplateCatalog>
) {
  const missing = new Set<string>()
  const references = new Map<string, string>()
  function resolveSkill(label: string, path: string) {
    if (paths.has(path)) return paths.get(path)
    const portable = path.match(/^skill:\/\/\/([^/]+)\/([^/]+)\/SKILL\.md$/)
    const candidate = skills.get(portable?.[2] ?? label)
    if (!candidate) return
    // Only unambiguous personal skills can cross the cloud/device boundary by name.
    if (portable) {
      if (
        portable[1] === 'default' &&
        !candidate.plugin_name &&
        !candidate.path.startsWith('skill:///')
      )
        return candidate
    } else if (
      /[\\/]SKILL\.md$/.test(path) &&
      !path.includes('://') &&
      candidate.path.startsWith('skill:///default/')
    ) {
      return candidate
    }
  }
  function resolve(label: string, path: string) {
    const app = apps.get(path)
    const plugin = apps.has(path) || path.startsWith('plugin://') || path.startsWith('app://')
    const skill = !plugin && resolveSkill(label, path)
    const ref = app ? appReference(app) : skill ? skillReference(skill) : undefined
    if (ref) references.set(ref, label)
    else missing.add(label)
    return ref ?? label
  }
  const prompt = rewriteTemplateReferences(source.prompt, resolve)
  const inlineCount = references.size
  for (const skill of source.skills ?? []) {
    resolve(
      skill.name,
      'skill:///' + (skill.namespace || 'default') + '/' + skill.name + '/SKILL.md'
    )
  }
  for (const plugin of source.plugins ?? []) {
    resolve(
      plugin.displayName || plugin.pluginName,
      'plugin://' + plugin.pluginName + '@' + plugin.marketplaceId
    )
  }
  const extra = [...references.keys()].slice(inlineCount)
  return {
    name: source.name,
    prompt: [prompt, extra.join(' ')].filter(Boolean).join('\n\n'),
    missing: [...missing],
    references,
  }
}
