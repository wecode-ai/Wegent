export const name = 'wework-connection-npm-release'
export const inject = ['weworkConnections']

function validate(source) {
  if (
    source.kind !== 'package' ||
    source.profile !== 'npmjs' ||
    typeof source.id !== 'string' ||
    source.id.length > 214 ||
    !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(source.id)
  )
    throw new Error('Select an exact public npm package name')
  return source
}

async function latest(context, source) {
  validate(source)
  const url = new URL(encodeURIComponent(source.id), 'https://registry.npmjs.org/')
  const response = await fetch(url, { signal: context.signal, redirect: 'error' })
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}`)
  const metadata = await response.json()
  const version = metadata['dist-tags']?.latest
  const at = metadata.time?.[version]
  if (
    metadata.name !== source.id ||
    typeof version !== 'string' ||
    !Number.isFinite(Date.parse(at))
  )
    throw new Error('Missing npm latest release identity or publication time')
  return { version, at: new Date(at).toISOString() }
}

const release = {
  check: () => ({ status: 'ready' }),
  async listResources(context, { kind, query }) {
    const source = validate({ profile: 'npmjs', kind, id: query, name: query })
    await latest(context, source)
    return { items: [source], hasMore: false }
  },
  validate: (_context, source) => validate(source),
  async initialize(context, source) {
    const { version } = await latest(context, source)
    return { version }
  },
  async collect(context, { source, checkpoint }) {
    const { version, at } = await latest(context, source)
    const id = `${source.id}@${version}`
    const events =
      version === checkpoint.version ? [] : [{ id, at, text: id, eventType: 'npm.release' }]
    return { events, nextCheckpoint: { version }, hasMore: false }
  },
}

export async function apply(ctx) {
  await ctx.weworkConnections.register(ctx, new URL('./package.json', import.meta.url), { release })
}
