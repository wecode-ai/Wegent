import { isCodexConfigConflict, type createConfigClient } from './configClient'

type Client = ReturnType<typeof createConfigClient>
interface Layer {
  name: { type: string; profile?: string | null }
  version: string
  config: { shell_environment_policy?: { set?: unknown } }
}

export async function readShellEnvironment(client: Client) {
  const { layers } = await client.readCodexConfig<{ layers: Layer[] }>()
  const users = layers.filter(layer => layer.name.type === 'user' && layer.name.profile == null)
  const user = users[0]
  if (users.length !== 1 || !user?.version || !user.config)
    throw new Error('Invalid Codex user configuration')
  const values = user.config.shell_environment_policy?.set ?? {}
  if (
    typeof values !== 'object' ||
    Array.isArray(values) ||
    Object.values(values).some(v => typeof v !== 'string')
  )
    throw new Error('Invalid Codex shell environment')
  return { version: user.version, values: new Map(Object.entries(values) as [string, string][]) }
}

export async function writeShellEnvironment(
  client: Client,
  version: string,
  values: ReadonlyMap<string, string>
) {
  if (!version) throw new Error('Missing Codex configuration version')
  await client.writeCodexConfigValue({
    keyPath: 'shell_environment_policy.set',
    value: Object.fromEntries(values),
    mergeStrategy: 'replace',
    expectedVersion: version,
  })
}
export { isCodexConfigConflict }
