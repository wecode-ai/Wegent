import { createHash } from 'node:crypto'

const leaseMs = 300000
const validPluginId = id => typeof id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(id)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

async function readManifest(response) {
  const reader = response.body?.getReader()
  if (!reader || !response.ok) throw Error('Module request failed')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let remaining = 1000000
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode())
      remaining -= value.byteLength
      if (remaining < 0) throw Error('Module response too large')
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel()
  }
}

function validate(plugins) {
  if (!Array.isArray(plugins)) throw Error('Invalid manifest')
  const seen = new Set()
  for (const { id, version, host, client, enabled_by_default } of plugins) {
    if (
      !validPluginId(id) ||
      typeof version !== 'string' ||
      !/^\d+\.\d+\.\d+$/.test(version) ||
      typeof host !== 'string' ||
      typeof client !== 'string' ||
      typeof enabled_by_default !== 'boolean' ||
      seen.has(id)
    )
      throw Error('Invalid managed plugin')
    seen.add(id)
  }
  return seen
}

async function assertAccount(desktop, apiBaseUrl, userId) {
  const { cloudConnection } = await desktop.preferences.get()
  if (
    !apiBaseUrl ||
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    cloudConnection?.apiBaseUrl !== apiBaseUrl ||
    cloudConnection.user?.id !== userId
  )
    throw Error('Invalid account')
}

// Only fetch code from the saved account. RPC callers cannot supply modules.
async function fetchGrants(desktop, { apiBaseUrl, userId, token }, revision, request, signal) {
  const url = new URL(apiBaseUrl + '/users/me/managed-plugins')
  if (!['https:', 'http:'].includes(url.protocol) || !token) throw Error('Invalid connection')
  if (revision) url.searchParams.set('revision', revision)
  const body = await readManifest(
    await request(url, {
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    })
  )
  if (body.user_id !== userId) throw Error('Invalid account')
  await assertAccount(desktop, apiBaseUrl, userId)
  return body
}

export function registerManagedPlugins(ctx, service, request = fetch) {
  let active
  let pending = Promise.resolve()
  let closed = false
  let fetching

  async function clear() {
    const previous = active
    active = undefined
    if (!previous) return
    clearTimeout(previous.timer)
    await Promise.all(Array.from(previous.fibers.values(), fiber => fiber.dispose()))
  }

  function enqueue(operation) {
    const result = pending.then(operation)
    pending = result.catch(() => {})
    return result
  }

  function renew(owner) {
    clearTimeout(active.timer)
    active.timer = setTimeout(
      () =>
        void enqueue(() => {
          if (active?.owner === owner) return clear()
        }),
      leaseMs
    )
  }

  async function reconcile(selected, config) {
    const keep = new Set(selected.map(p => p.hash))
    for (const [hash, fiber] of active.fibers) {
      if (keep.has(hash)) continue
      active.fibers.delete(hash)
      await fiber.dispose()
    }
    for (const { hash, host, version } of selected) {
      if (active.fibers.has(hash)) continue
      const module = await import(
        'data:text/javascript;base64,' + Buffer.from(host).toString('base64')
      )
      const fiber = ctx.plugin(module, { ...config, version })
      active.fibers.set(hash, fiber)
      await fiber
    }
  }

  async function sync(input, signal) {
    const { owner, userId, apiBaseUrl, change } = input
    if (closed || typeof owner !== 'string' || !owner || 'plugins' in input)
      throw Error('Invalid session')
    const desktop = ctx.get('weworkDesktop')
    await assertAccount(desktop, apiBaseUrl, userId)
    const scope = digest([apiBaseUrl, userId])
    const current = active?.owner === owner && active.scope === scope ? active : undefined
    if (change) {
      if (typeof change.enabled !== 'boolean' || !validPluginId(change.id))
        throw Error('Invalid choice')
      // An in-flight refresh may already have removed the clicked plugin.
      if (current && !current.ids.has(change.id)) return null
    }
    const revision = current?.revision
    const body = await fetchGrants(desktop, input, revision, request, signal)
    signal.throwIfAborted()
    if (revision && body.plugins === null && !change) {
      renew(owner)
      return null
    }
    const unchanged = revision && body.plugins === null
    const plugins = unchanged ? current.plugins : body.plugins
    const ids = unchanged ? current.ids : validate(plugins)
    if (!unchanged) {
      for (const p of plugins) p.hash = digest([p.id, p.version, p.host, p.client])
    }
    const key = 'managed.' + scope
    const choices = new Map(JSON.parse((await desktop.secureStorage.get(key)) ?? '[]'))
    // A revocation during the request supersedes the choice. Reconcile the remaining grants.
    if (change && ids.has(change.id)) {
      choices.set(change.id, change.enabled)
      await desktop.secureStorage.set(key, JSON.stringify([...choices]))
    }
    signal.throwIfAborted()
    const selected = plugins.filter(p => (choices.get(p.id) ?? p.enabled_by_default) === true)
    if (active?.scope !== scope || active.owner !== owner) await clear()
    active ??= { scope, owner, fibers: new Map() }
    try {
      await reconcile(selected, { userId, apiBaseUrl })
      signal.throwIfAborted()
    } catch (error) {
      await clear()
      throw error
    }
    active.plugins = plugins
    active.ids = ids
    active.revision = unchanged ? revision : body.revision
    renew(owner)
    const enabled = new Set(selected.map(p => p.id))
    return {
      items: plugins.map(({ id, version }) => ({ id, version, enabled: enabled.has(id) })),
      clients: selected.map(({ client, hash }) => ({ client, hash })),
    }
  }

  service.register(ctx, {
    id: 'managed-plugins',
    methods: {
      sync: input => {
        fetching?.controller.abort()
        const controller = new AbortController()
        fetching = { owner: input.owner, controller }
        return enqueue(() => sync(input, controller.signal))
      },
      release: ({ owner }) => {
        if (fetching?.owner === owner) fetching.controller.abort()
        return enqueue(async () => {
          if (active?.owner === owner) await clear()
          return true
        })
      },
    },
  })
  ctx.effect(
    () => () => {
      closed = true
      fetching?.controller.abort()
      return enqueue(clear)
    },
    'Dispose managed modules'
  )
}
