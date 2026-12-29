// Only the generated release directory is mounted by the server.
import { createHash, randomUUID } from 'node:crypto'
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

export async function publish(source, output) {
  const read = name => readFile(join(source, name), 'utf8')
  const { id, version } = JSON.parse(await read('manifest.json'))
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw Error('Invalid plugin id')
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version))
    throw Error('Invalid version')
  const host = await read('host.mjs')
  const client = await read('client.mjs')
  const payload = Buffer.from(JSON.stringify([id, version, host, client]))
  const digest = createHash('sha256').update(payload).digest('hex')
  const bundle = JSON.stringify({ id, version, host, client })
  const bytes = Buffer.byteLength(bundle)
  if (bytes > 990000) throw Error('Plugin exceeds the desktop response budget')
  await mkdir(output, { recursive: true })
  const lock = join(output, '.publishing')
  await mkdir(lock)
  try {
    const path = join(output, 'catalog.json')
    const catalog = await readIndex(path)
    const previous = Object.hasOwn(catalog, id) && catalog[id].releases[version]
    if (previous && previous.digest !== digest) throw Error('Version already published')
    catalog[id] = { releases: { [version]: { digest, bytes } } }
    await atomicWrite(join(output, digest + '.json'), bundle)
    await atomicWrite(path, JSON.stringify(catalog))
  } finally {
    await rmdir(lock)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , source, output] = process.argv
  if (!source || !output) throw Error('Specify source and output directories')
  await publish(source, output)
}
