import type { Manifest } from './client'

// Keep aliases aligned with workbench sessions::allows. Granting one operation
// never authorizes a sibling or the larger capability group.
const aliases = new Map<string, string>([
  ['project.members', 'members.read'],
  ['project.statuses', 'project.context'],
  ['issues.get', 'issues.read'],
  ['issues.list', 'issues.read'],
  ['issues.update', 'issues.write'],
  ['issues.transition', 'issues.write'],
  ['comments.list', 'comments.read'],
  ['files.list', 'files.read'],
  ['resources.unlink', 'resources.link'],
  ['resources.listByIssue', 'resources.link'],
  ['resources.listIssues', 'resources.link'],
  ['data.get', 'data.read'],
  ['data.list', 'data.read'],
  ['data.put', 'data.write'],
  ['data.delete', 'data.write'],
  ['models.list', 'models.decide'],
  ['actions.status', 'actions.run'],
])

// Event types are authorized separately against the corresponding read grant.
const infrastructure = new Set([
  'navigation.setLocation',
  'ui.setDirty',
  'events.subscribe',
  'events.unsubscribe',
])
const operations = new Set([
  ...aliases.keys(),
  ...infrastructure,
  'ui.openIssue',
  'ui.selectMember',
  'ui.openAssistant',
  'issues.create',
  'comments.create',
  'files.pick',
  'files.preview',
  'resources.link',
  'agents.invoke',
  'actions.run',
  'models.decide',
  'connectors.invoke',
])
const supported = new Set([...operations, ...aliases.values(), 'ui.issuePanel'])

function available(key: string, disabled: readonly string[]) {
  return (
    supported.has(key) && !disabled.includes(key) && !disabled.includes(aliases.get(key) ?? key)
  )
}

export function negotiateCapabilities(
  manifest: Manifest,
  approved: readonly string[],
  disabled: readonly string[] = [],
  session: readonly string[] = approved,
): string[] | null {
  if (
    manifest.protocolMajor !== 1 ||
    !Array.isArray(manifest.required) ||
    !Array.isArray(manifest.optional ?? []) ||
    !Array.isArray(approved) ||
    !Array.isArray(session)
  )
    return null
  const authorized = new Set(approved)
  const granted = new Set(session)
  const declared = new Set([...manifest.required, ...(manifest.optional ?? [])])
  const effective = new Set<string>()
  for (const key of declared) {
    if (authorized.has(key) && granted.has(key) && available(key, disabled)) effective.add(key)
  }
  return manifest.required.every(key => effective.has(key)) ? [...effective] : null
}

export function permitsOperation(
  method: string,
  capabilities: ReadonlySet<string>,
  disabled: readonly string[] = [],
): boolean {
  if (!operations.has(method) || !available(method, disabled)) return false
  return (
    infrastructure.has(method) ||
    capabilities.has(method) ||
    capabilities.has(aliases.get(method) ?? method)
  )
}
