// Publish from an isolated signing job. Only the output directory is mounted by the server.
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign } from 'node:crypto'
import { mkdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

async function readIndex(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return {}
  }
}

async function atomicWrite(path, data) {
  const temp = path + '.' + randomUUID()
  await writeFile(temp, data, { flag: 'wx' })
  await rename(temp, path)
}

export async function publish(source, output, key) {
  const read = name => readFile(join(source, name), 'utf8')
  const { id, version } = JSON.parse(await read('manifest.json'))
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw Error('Invalid plugin id')
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version))
    throw Error('Invalid version')
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Expected an Ed25519 signing key')
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'pem' })
  const host = await read('host.mjs')
  const client = await read('client.mjs')
  const payload = Buffer.from(JSON.stringify([id, version, host, client]))
  const digest = createHash('sha256').update(payload).digest('hex')
  const signature = sign(null, payload, key).toString('base64')
  const bundle = JSON.stringify({ id, version, host, client, signature })
  const bytes = Buffer.byteLength(bundle)
  if (bytes > 990000) throw Error('Plugin exceeds the desktop response budget')
  await mkdir(output, { recursive: true })
  const lock = join(output, '.publishing')
  await mkdir(lock)
  try {
    const path = join(output, 'catalog.json')
    const catalog = await readIndex(path)
    const newKey = !Object.hasOwn(catalog, id)
    if (newKey) catalog[id] = { publicKey, releases: {} }
    const entry = catalog[id]
    if (entry.publicKey !== publicKey) throw Error('Signing key mismatch')
    if (entry.releases[version]) throw Error('Version already published')
    entry.releases[version] = { digest, bytes }
    await atomicWrite(join(output, digest + '.json'), bundle)
    if (newKey)
      await atomicWrite(
        join(output, 'trust.json'),
        JSON.stringify(Object.entries(catalog).map(([id, { publicKey }]) => ({ id, publicKey })))
      )
    await atomicWrite(path, JSON.stringify(catalog))
  } finally {
    await rmdir(lock)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , source, output] = process.argv
  if (!source || !output || !process.env.WEWORK_MANAGED_SIGNING_KEY)
    throw Error('Set WEWORK_MANAGED_SIGNING_KEY and specify source and output directories')
  await publish(
    source,
    output,
    createPrivateKey(await readFile(process.env.WEWORK_MANAGED_SIGNING_KEY))
  )
}
