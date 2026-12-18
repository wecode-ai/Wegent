import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto'
import keys from './managed-trust.json' with { type: 'json' }

const releaseKeys = new Map(keys.map(({ id, publicKey }) => [id, publicKey]))
const leaseMs = 300000

function verify({ id, version, host, client, signature }, trusted) {
  if (
    !trusted.has(id) ||
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    typeof host !== 'string' ||
    typeof client !== 'string' ||
    typeof signature !== 'string' ||
    !/^[A-Za-z0-9+/]{86}==$/.test(signature)
  )
    throw Error('Untrusted module')
  const key = createPublicKey(trusted.get(id))
  const payload = Buffer.from(JSON.stringify([id, version, host, client]))
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !verifySignature(null, payload, key, Buffer.from(signature, 'base64'))
  )
    throw Error('Untrusted module')
  return createHash('sha256').update(payload).digest('hex')
}

export function registerManagedPlugins(ctx, service, trusted = releaseKeys) {
  if (!trusted.size) return
  let active
  let pending = Promise.resolve()
  let closed = false

  async function clear() {
    const previous = active
    active = undefined
    if (!previous) return
    clearTimeout(previous.timer)
    await Promise.all(previous.fibers.map(fiber => fiber.dispose()))
  }

  function enqueue(operation) {
    const result = pending.then(operation)
    pending = result.catch(() => {})
    return result
  }

  function renew(owner) {
    if (!active || active.owner !== owner) return false
    clearTimeout(active.timer)
    const timer = setTimeout(
      () =>
        void enqueue(() => {
          if (active?.timer === timer) return clear()
        }),
      leaseMs
    )
    active.timer = timer
    return true
  }

  async function sync({ owner, userId, apiBaseUrl, plugins }) {
    if (
      closed ||
      !owner ||
      !Number.isInteger(userId) ||
      typeof apiBaseUrl !== 'string' ||
      !Array.isArray(plugins) ||
      plugins.length > trusted.size
    )
      throw Error('Invalid session')
    const hashes = plugins.map(plugin => verify(plugin, trusted))
    if (new Set(plugins.map(plugin => plugin.id)).size !== hashes.length)
      throw Error('Duplicate module')
    const key = JSON.stringify([userId, apiBaseUrl, hashes])
    if (key !== active?.key) {
      await clear()
      if (!plugins.length) return []
      active = { key, fibers: [] }
      try {
        for (const { host, version } of plugins) {
          const module = await import(
            'data:text/javascript;base64,' + Buffer.from(host).toString('base64')
          )
          const fiber = ctx.plugin(module, { userId, apiBaseUrl, version })
          active.fibers.push(fiber)
          await fiber
        }
      } catch (error) {
        await clear()
        throw error
      }
    }
    active.owner = owner
    renew(owner)
    return hashes
  }

  service.register(ctx, {
    id: 'managed-plugins',
    methods: {
      renew: ({ owner }) => enqueue(() => renew(owner)),
      sync: input => enqueue(() => sync(input)),
      release: ({ owner }) =>
        enqueue(async () => {
          if (active?.owner === owner) await clear()
          return true
        }),
    },
  })
  ctx.effect(
    () => () => {
      closed = true
      return enqueue(clear)
    },
    'Dispose managed modules'
  )
}
