import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { readManagedMcp } from './managed-mcp.js'
import { check, hashKey } from './project-storage.js'

// Unsaved grants live only in this account-scoped process. Expire abandoned previews.
const staged = new Map()
export const hasStagedGrants = () => staged.size > 0

function discard(key) {
  clearTimeout(staged.get(key)?.timer)
  staged.delete(key)
}

function stage(key, grant) {
  discard(key)
  if (staged.size >= 64) discard(staged.keys().next().value)
  const timer = setTimeout(() => discard(key), 30 * 60_000)
  timer.unref()
  staged.set(key, { grant, timer })
}

function vaultKey({ scope, id }, ref) {
  check(hashKey(scope) && typeof id === 'string' && /^[a-zA-Z][\w-]{0,63}$/.test(id))
  check(typeof ref === 'string' && /^[0-9a-f-]{36}$/.test(ref), 'mcpAuth')
  return createHash('sha256')
    .update(JSON.stringify([scope, id, ref]))
    .digest('hex')
}

async function secure(vault, op, key, value) {
  check(vault, 'storage')
  try {
    return await vault[op](key, value)
  } catch {
    check(false, 'storage')
  }
}

async function load(vault, body) {
  const key = vaultKey(body, body.ref)
  const temporary = staged.get(key)
  if (temporary) return temporary.grant
  const raw = await secure(vault, 'get', key)
  check(raw, 'mcpAuth')
  return JSON.parse(raw)
}

function client() {
  const runtime = process.env.WEWORK_CONNECTION_RUNTIME_ROOT || process.cwd()
  return createRequire(join(runtime, 'package.json'))('@modelcontextprotocol/client')
}

async function perform(signal, settings, request, declared, revalidate) {
  try {
    return await readManagedMcp(
      {
        servers: { project: { type: 'streamable-http', ...settings } },
        server: 'project',
        readTools: declared.map(tool => ({ server: 'project', tool })),
        ...request,
      },
      { signal, clientSdk: client(), revalidate }
    )
  } catch (error) {
    signal.throwIfAborted()
    if (error.integrationCode) throw error
    if (error.code === 'connection_auth_required') check(false, 'mcpAuth')
    if (error.code === 'connection_tool_denied') check(false, 'permission')
    if (error.code === 'connection_mcp_catalog_failed') check(false, 'mcpCatalog')
    check(false, 'read')
  }
}

export async function authorize(vault, body, url, signal) {
  const {
    authorization,
    endpoint: { tools },
  } = body
  const ref = randomUUID()
  const key = vaultKey(body, ref)
  check(vault, 'storage')
  check(
    typeof authorization === 'string' &&
      /^[\x20-\x7e]{1,8192}$/.test(authorization) &&
      authorization.trim() === authorization,
    'mcpAuth'
  )
  check(
    Array.isArray(tools) &&
      tools.length &&
      new Set(tools).size === tools.length &&
      tools.every(tool => typeof tool === 'string' && tool && tool.length <= 256)
  )
  // Discovery never invokes a tool. Only the device user may classify missing hints.
  const catalog = await perform(
    signal,
    {
      url,
      enabledTools: tools,
      approvalMode: 'approve',
      headers: { Authorization: authorization },
    },
    { operation: 'listTools' },
    tools
  )
  const names = new Set(catalog.tools.map(t => t.name))
  check(
    names.size === tools.length &&
      catalog.tools.length === tools.length &&
      tools.every(tool => names.has(tool)),
    'permission'
  )
  const unannotated = catalog.tools.filter(t => !t.annotations?.readOnlyHint).map(t => t.name)
  signal.throwIfAborted()
  stage(key, { authorization, url, tools, unannotated, declared: [] })
  return { ref, unannotated }
}

export async function approve(vault, body, signal) {
  const key = vaultKey(body, body.ref)
  const grant = staged.get(key)?.grant
  check(vault && grant, 'mcpAuth')
  const tools = new Set(grant.unannotated)
  check(
    Array.isArray(body.tools) &&
      body.tools.length === tools.size &&
      new Set(body.tools).size === tools.size &&
      body.tools.every(tool => tools.has(tool)),
    'permission'
  )
  signal.throwIfAborted()
  stage(key, { ...grant, declared: grant.unannotated })
}

export async function revoke(vault, body, ref) {
  const key = vaultKey(body, ref)
  if (staged.has(key)) return discard(key)
  await secure(vault, 'delete', key)
}

// Called only after revision validation, inside the program's storage queue.
export async function commitGrants(vault, body, publish) {
  const remaining = new Set(Object.keys(body.mcp ?? {}))
  const grants = new Map()
  for (const source of body.definition.sources ?? []) {
    if (source.kind !== 'mcp' || source.auth !== 'device') continue
    const ref = body.mcp?.[source.id]
    check(remaining.delete(source.id), 'mcpAuth')
    if (!grants.has(ref)) {
      const key = vaultKey(body, ref)
      const entry = staged.get(key)
      const grant = entry?.grant ?? (await load(vault, { ...body, ref }))
      check(grant.unannotated.length === grant.declared.length, 'permission')
      grants.set(ref, { key, entry, url: grant.url, tools: new Set(grant.tools) })
    }
    const grant = grants.get(ref)
    check(grant.url === new URL(source.url).href && grant.tools.has(source.tool), 'permission')
  }
  check(!remaining.size, 'permission')
  const added = new Map()
  try {
    for (const { key, entry } of grants.values()) {
      if (!entry) continue
      check(staged.get(key) === entry, 'mcpAuth')
      added.set(key, entry)
      await secure(vault, 'set', key, JSON.stringify(entry.grant))
    }
    for (const [key, entry] of added) check(staged.get(key) === entry, 'mcpAuth')
    await publish()
  } catch (error) {
    // Never roll back grants retained from the last successfully published revision.
    const cleanup = await Promise.allSettled(
      Array.from(added.keys(), key => secure(vault, 'delete', key))
    )
    check(
      cleanup.every(result => result.status === 'fulfilled'),
      'storage'
    )
    throw error
  }
  for (const [key, entry] of added) if (staged.get(key) === entry) discard(key)
}

export async function readTool(vault, body, url, signal) {
  const {
    source: { auth, tool },
    args,
  } = body
  check(typeof tool === 'string' && tool)
  check(auth === undefined || auth === 'device')
  const grant = auth === 'device' ? await load(vault, body) : undefined
  if (grant) {
    check(grant.url === url && grant.tools.includes(tool), 'permission')
    check(grant.unannotated.length === grant.declared.length, 'permission')
  }
  const declared = grant?.declared.includes(tool) ? [tool] : []
  const result = await perform(
    signal,
    {
      url,
      enabledTools: [tool],
      approvalMode: declared.length ? 'approve' : 'writes',
      headers: grant && { Authorization: grant.authorization },
    },
    { operation: 'callTool', tool, arguments: args },
    declared,
    async current => {
      if (grant) {
        const latest = await load(vault, body)
        check(
          latest.url === url &&
            latest.authorization === grant.authorization &&
            latest.tools.includes(tool) &&
            (!declared.length || latest.declared.includes(tool)),
          'mcpAuth'
        )
      }
      current.throwIfAborted()
    }
  )
  check(!result?.isError, 'tool')
  if (result?.structuredContent !== undefined) return result.structuredContent
  if (result?.content?.length === 1 && result.content[0].type === 'text') {
    const text = result.content[0].text
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return result?.content
}
