import type { Manifest, WorkbenchParams } from '../client'
export interface FeedConnector {
  slug: string
  name?: string
  enabled: boolean
  callable: boolean
  tool_summaries?: { name: string; raw_tool_name: string | null }[]
}
export type DiscoverConnectors = () => Promise<
  {
    slug: string
    name: string
    tools(): Promise<NonNullable<FeedConnector['tool_summaries']>>
  }[]
>

type Operations = Record<string, string>
function aliases(ops?: Operations) {
  if (!ops || typeof ops !== 'object' || Array.isArray(ops)) return []
  const keys = Object.keys(ops)
  return keys.every(k => k.trim() && typeof ops[k] === 'string' && ops[k].trim()) &&
    new Set(Object.values(ops)).size === keys.length
    ? keys
    : []
}

export function eligibleFeed(manifest: Manifest) {
  const path = manifest.projectFeed
  return (
    typeof path === 'string' &&
    /^dist\/(?:[\w.-]+\/)*[\w.-]+\.js$/.test(path) &&
    !path.includes('..') &&
    Array.isArray(manifest.feedCollections) &&
    manifest.feedCollections.length > 0 &&
    manifest.feedCollections.every(item => typeof item === 'string' && item.trim()) &&
    (manifest.feedImport === true || aliases(manifest.readOperations).length > 0)
  )
}

export function feedConnection(
  ops: Operations | undefined,
  ctx: { settings?: WorkbenchParams; capabilities: string[] }
) {
  const keys = aliases(ops)
  if (
    !keys.length ||
    !ctx.capabilities.includes('connectors.invoke') ||
    !ctx.capabilities.includes('agents.invoke')
  )
    return
  const matches = Object.entries(ctx.settings?.connectors ?? {}).filter(
    ([, row]) =>
      row &&
      typeof row === 'object' &&
      keys.every(
        key =>
          Object.hasOwn(row, key) &&
          typeof Reflect.get(row, key) === 'string' &&
          Reflect.get(row, key).trim()
      )
  )
  if (matches.length === 1) return matches[0][0]
}

export function matchBindings(apps: FeedConnector[], readOperations: Operations) {
  const keys = aliases(readOperations)
  if (!keys.length) return []
  const operations = new Map(keys.map(key => [readOperations[key], key]))
  return apps.flatMap(app => {
    if (!app.enabled || !app.callable) return []
    const aliases = new Map<string, string>()
    for (const tool of app.tool_summaries ?? []) {
      const operation = operations.get(tool.raw_tool_name || tool.name)
      if (!operation) continue
      if (aliases.has(operation) || !tool.name) return []
      aliases.set(operation, tool.name)
    }
    if (aliases.size !== operations.size) return []
    return [{ slug: app.slug, name: app.name ?? app.slug, tools: Object.fromEntries(aliases) }]
  })
}
