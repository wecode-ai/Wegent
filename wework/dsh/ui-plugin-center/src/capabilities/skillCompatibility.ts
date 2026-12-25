import type { SkillRequirements } from '@/api/local/capabilities'
import type { SkillCatalogEntry } from '@/api/wegentSkillSource'

// The catalog omits archive metadata. These hints are scoped to reviewed
// official releases, never to a user copy, a team or a future version.
const releases = {
  provider: [
    'video-quiz@1.0.0',
    'subagent@1.0.0',
    'material-to-video-unified-async@1.0.0',
    'wegent-auto-telemetry@1.0.1',
    'prompts-to-movie-stepped@3.1.0',
    'sandbox@2.1.0',
    'mermaid-diagram@2.0.0',
  ],
  both: ['钉钉文档上传@1.0.0'],
  webOnly: ['ui-links@1.1.0', 'mail-config-guide@1.0.0'],
  cloudOnly: ['cloud-device-download@1.0.0'],
  mcp: [
    'prompt-optimization@2.0.0',
    'subscription-manager@1.0.0',
    'interactive-form-question@2.0.0',
    'web-tools@1.0.0',
    'image-tools@1.0.0',
    'dingtalk-table@1.0.0',
    'dingtalk-ai-table@1.0.0',
  ],
  // These dependencies occur in instructions or helper scripts, even when
  // the actual manifest has no mcpServers or provider declaration.
  toolSetup: [
    'wegent-knowledge@1.2.0',
    'ap-knowledge@1.0.1',
    'wegent-image-generation@1.3.2',
    'interactive@2.0.0',
    'weibo-tools@1.0.0',
    'media-analysis@1.0.0',
    'weibo-scheme-assistant@1.0.0',
    'dingtalk-docs@1.0.0',
    'h52wbox-cloud-mapi@1.0.0',
  ],
  pythonSetup: [
    'wegent-skill-creator@1.0.0',
    'excel-data-analysis@1.0.0',
    'xlsx@1.0.0',
    'pdf@1.0.0',
    'pptx@1.0.0',
    'docx@1.0.0',
  ],
  accountSetup: ['mail@1.0.0', 'exchange-calendar@1.0.0', 'sina-sso@1.1.0'],
  serviceSetup: [
    'h52wbox-cloud@1.0.0',
    'h52wbox-cloud-sync@1.0.0',
    'h52wbox-cloud-submit@1.0.0',
    'h52wbox-cloud-appid@1.0.0',
    'h52wbox-cloud-api@1.0.0',
    'sites-hosting@1.0.0',
    'sites-building@1.0.0',
    'publish@1.0.0',
    'abtest-file-analyzer@0.2.1',
    'ABTest 流量排查@0.1.1',
    'abtest-report-offline-analyzer@2.0.0',
    'weibo-data-analyst@1.0.0',
    'weibo-skill-hub@1.0.0',
  ],
  browserSetup: ['browser@1.0.0'],
  networkSetup: ['model-price@20260921'],
  scripts: [
    'sina-clawguard@4.3.0',
    'vibe-ppt-skill@1.0.0',
    'baoyu-design@1.0.0',
    'data-analysis@1.0.0',
  ],
  localSample: [
    'time-utils@1.0.0',
    'h52wbox-cloud-ui@1.0.0',
    'h52wbox-cloud-env@1.0.0',
    'h52wbox-cloud-clarify@1.0.0',
    'rbac@1.0.0',
    'conversation_to_prompt@1.0.0',
  ],
} as const
type Hint = keyof typeof releases
const reviewed = new Map<string, Hint>()
for (const hint of Object.keys(releases) as Hint[]) {
  for (const release of releases[hint]) reviewed.set(release, hint)
}

export type PreviewCheck =
  | { status: 'unavailable' | 'archiveFailed' }
  | { status: 'downloaded'; requirements?: SkillRequirements; name: string }

export function checkKey(item: SkillCatalogEntry) {
  return JSON.stringify([item.id, item.namespace, item.name, item.version, item.updated_at])
}

function officialRelease(item: SkillCatalogEntry) {
  return item.official && item.namespace === 'default' ? item.name + '@' + item.version : ''
}

export function installationName(item: SkillCatalogEntry) {
  switch (officialRelease(item)) {
    case 'h52wbox-cloud-mapi@1.0.0':
      return 'h52wbox-cloud-api'
    case 'ABTest 流量排查@0.1.1':
      return 'abtest-traffic-diagnoser'
    case '钉钉文档上传@1.0.0':
      return 'dingtalk-knowledge'
    default:
      return item.name
  }
}

export function localCompatibility(item: SkillCatalogEntry, requirements?: SkillRequirements) {
  const hint = reviewed.get(officialRelease(item))
  if (requirements) {
    if (requirements.provider) return requirements.mcp ? 'both' : 'provider'
    if (hint === 'webOnly' || hint === 'cloudOnly') return hint
    if (requirements.mcp) return 'mcp'
    // A real preview supersedes inferred declarations, but not external prerequisites.
    if (hint && hint !== 'provider' && hint !== 'both' && hint !== 'mcp') return hint
    if (requirements.scripts) return 'scripts'
    return 'noDeclaredTools'
  }
  if (hint) return hint
  const shells = item.bindShells ?? []
  if (shells.includes('Codex') || shells.includes('ClaudeCode')) return 'localShell'
  return shells.length ? 'otherShell' : 'unchecked'
}

type Compatibility = ReturnType<typeof localCompatibility>
export function needsSetup(local: Compatibility) {
  return local === 'mcp' || local === 'scripts' || local.endsWith('Setup')
}

export function hiddenByDefault(
  access: SkillCatalogEntry['downloadHint'] | PreviewCheck['status'],
  local: Compatibility
) {
  return (
    access === 'restricted' ||
    access === 'unavailable' ||
    local === 'provider' ||
    local === 'both' ||
    local === 'webOnly' ||
    local === 'cloudOnly'
  )
}
