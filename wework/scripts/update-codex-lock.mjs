import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'

const path = new URL('../codex-binaries.lock.json', import.meta.url)
const lock = JSON.parse(await readFile(path, 'utf8'))
const packageName = '@openai/codex'

async function manifest(version) {
  const response = await fetch(`${lock.registry}/${packageName}/${version}`)
  if (!response.ok) throw new Error(`Codex ${version}: HTTP ${response.status}`)
  const data = await response.json()
  if (data.name !== packageName || (version !== 'latest' && data.version !== version)) {
    throw new Error(`Unexpected npm manifest for ${packageName}@${version}`)
  }
  return data
}

const { version, optionalDependencies } = await manifest('latest')
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Expected stable Codex, got ${version}`)

async function updateTarget(entry) {
  const suffix = entry.version.slice(lock.codexVersion.length)
  const alias = optionalDependencies[packageName + suffix]
  const targetVersion = version + suffix
  if (alias !== `npm:${packageName}@${targetVersion}`) {
    throw new Error(`Missing Codex platform dependency for ${suffix}`)
  }
  const { tarball, integrity } = (await manifest(targetVersion)).dist
  if (
    new URL(tarball).origin !== new URL(lock.registry).origin ||
    !integrity?.startsWith('sha512-')
  ) {
    throw new Error(`Invalid distribution for ${targetVersion}`)
  }
  Object.assign(entry, { version: targetVersion, tarball, integrity })
}

await Promise.all(Object.values(lock.targets).map(updateTarget))
lock.codexVersion = version
const temporary = new URL(path.href + '.' + randomUUID() + '.tmp')
try {
  await writeFile(temporary, JSON.stringify(lock, null, 2) + '\n', { flag: 'wx' })
  await rename(temporary, path)
} catch (error) {
  await rm(temporary, { force: true })
  throw error
}
