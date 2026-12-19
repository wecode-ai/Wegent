import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { valid as validVersion } from 'semver'
import * as tar from 'tar'
import { validateCoreDshDevelopmentPlugin } from '../runtime/core-dsh-plugin-manager.js'
import { sha256 } from '../runtime/component-content-hash.js'
import { copySmartAppDeliveryFiles } from './smart-app-package-validator.js'

/** Keep the package manager's file dependency independent of the editable workspace. */
export async function prepareConnectionPluginPackage(source: string, cache: string) {
  await mkdir(cache, { recursive: true, mode: 0o700 })
  const fromSource = relative(await realpath(source), await realpath(cache))
  if (!isAbsolute(fromSource) && fromSource !== '..' && !fromSource.startsWith(`..${sep}`))
    throw new Error('Plugin source cannot contain the package cache')
  await validateCoreDshDevelopmentPlugin(source)
  const staging = await mkdtemp(join(cache, '.prepare-'))
  try {
    const root = join(staging, 'package')
    await copySmartAppDeliveryFiles(source, root, false)
    const plugin = await validateCoreDshDevelopmentPlugin(root)
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    if (!manifest.wework?.connections || !validVersion(plugin.version))
      throw new Error('A versioned DSH connection plugin is required')
    const archive = join(staging, 'package.tgz')
    await tar.c({ cwd: staging, file: archive, gzip: true, portable: true, noMtime: true }, [
      'package',
    ])
    const digest = await sha256(archive)
    const directory = join(cache, digest)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const target = join(directory, `${plugin.name.replace('/', '-')}-${plugin.version}.tgz`)
    try {
      await link(archive, target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if ((await sha256(target)) !== digest)
        throw new Error('Cached DSH package digest mismatch', { cause: error })
    }
    return { target, name: plugin.name, version: plugin.version, sha256: digest }
  } finally {
    await rm(staging, { force: true, recursive: true })
  }
}

export async function approveTemporaryConnectionPackage(
  source: string,
  cache: string,
  approve: (identity: { name: string; version: string; sha256: string }) => Promise<boolean>
) {
  const { target, ...identity } = await prepareConnectionPluginPackage(source, cache)
  if (!(await approve(identity))) throw new Error('Temporary connection activation was cancelled')
  return expandTemporaryPackage(cache, target, identity)
}

interface ApprovedConnection {
  name: string
  version: string
  sha256: string
}

function receiptPath(cache: string, account: string, scope: string, sha256: string): string {
  if (account !== 'local' && !/^[a-f0-9]{64}$/.test(account))
    throw new Error('Invalid temporary connection approval account')
  if (!/^(task|assistant):[^\0\r\n]{1,512}$/.test(scope) || !/^[a-f0-9]{64}$/.test(sha256))
    throw new Error('Invalid temporary connection approval identity')
  const directory = createHash('sha256').update(scope).digest('hex')
  return join(cache, 'temporary-approvals', account, directory, `${sha256}.json`)
}

export async function saveTemporaryConnectionApproval(
  cache: string,
  account: string,
  scope: string,
  identity: ApprovedConnection
): Promise<boolean> {
  const path = receiptPath(cache, account, scope, identity.sha256)
  const directory = dirname(path)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(join(directory, '.receipt-'))
  try {
    const candidate = join(staging, 'approval.json')
    const { name, version, sha256 } = identity
    await writeFile(candidate, JSON.stringify({ name, version, sha256 }), { mode: 0o600 })
    try {
      await link(candidate, path)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function listTemporaryConnectionApprovals(
  cache: string,
  account: string,
  scope: string
) {
  const directory = dirname(receiptPath(cache, account, scope, '0'.repeat(64)))
  try {
    return (await readdir(directory)).flatMap(file =>
      /^[a-f0-9]{64}\.json$/.test(file) ? [file.slice(0, 64)] : []
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export async function restoreTemporaryConnectionPackage(
  cache: string,
  account: string,
  scope: string,
  sha256: string
) {
  const path = receiptPath(cache, account, scope, sha256)
  const identity = JSON.parse(await readFile(path, 'utf8')) as ApprovedConnection
  if (
    identity.sha256 !== sha256 ||
    !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(identity.name) ||
    !validVersion(identity.version)
  )
    throw new Error('Invalid temporary connection approval')
  const target = join(cache, sha256, `${identity.name.replace('/', '-')}-${identity.version}.tgz`)
  return expandTemporaryPackage(cache, target, identity)
}

export async function revokeTemporaryConnectionApproval(
  cache: string,
  account: string,
  scope: string,
  sha256: string
): Promise<void> {
  await rm(receiptPath(cache, account, scope, sha256), { force: true })
}

async function expandTemporaryPackage(cache: string, target: string, identity: ApprovedConnection) {
  const bytes = await readFile(target)
  if (createHash('sha256').update(bytes).digest('hex') !== identity.sha256)
    throw new Error('The DSH package no longer matches the approved SHA-256')
  const home = await mkdtemp(join(cache, '.temporary-connection-'))
  try {
    await pipeline(Readable.from([bytes]), tar.x({ cwd: home, strict: true }))
    return { ...identity, root: join(home, 'package'), home }
  } catch (error) {
    await rm(home, { force: true, recursive: true })
    throw error
  }
}
