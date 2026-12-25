import { createHash, randomBytes } from 'node:crypto'
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'

const CATALOG_SCHEMA_VERSION = 1
const ARCHIVE_FILENAME_RE = /^[0-9a-f]{64}\.zip$/
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
const DOS_TIME_EPOCH = 0x0000
const DOS_DATE_EPOCH = 0x0021 // 1980-01-01 00:00:00 UTC
const MAX_UINT32 = 0xffff_ffff

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let bit = 0; bit < 8; bit += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffff_ffff
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffff_ffff) >>> 0
}

function compareUtf8(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * Build a deterministic ZIP archive (PKWARE APPNOTE 2.0) from `{ path, data, mode }` entries.
 */
export function buildDeterministicZip(entries) {
  const sorted = [...entries].sort((a, b) => compareUtf8(a.path, b.path))
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const entry of sorted) {
    const nameBytes = Buffer.from(entry.path, 'utf8')
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
    if (nameBytes.length > 0xffff) {
      throw new Error(`ZIP entry path too long: ${entry.path}`)
    }
    if (rawData.length > MAX_UINT32) {
      throw new Error(`ZIP entry exceeds 4 GiB limit: ${entry.path}`)
    }
    const deflated = deflateRawSync(rawData, { level: 9 })
    const useDeflate = deflated.length < rawData.length
    const method = useDeflate ? 8 : 0
    const payload = useDeflate ? deflated : rawData
    const checksum = crc32(rawData)
    const unixMode = (entry.mode & 0o111) !== 0 ? 0o100755 : 0o100644
    const externalAttrs = ((unixMode & 0xffff) << 16) >>> 0

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0) // Local file header signature
    localHeader.writeUInt16LE(20, 4) // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(DOS_TIME_EPOCH, 10)
    localHeader.writeUInt16LE(DOS_DATE_EPOCH, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(payload.length, 18)
    localHeader.writeUInt32LE(rawData.length, 22)
    localHeader.writeUInt16LE(nameBytes.length, 26)
    localHeader.writeUInt16LE(0, 28) // Extra field length

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0) // Central directory header signature
    centralHeader.writeUInt16LE(0x0314, 4) // Version made by: Unix (3), ZIP 2.0 (20)
    centralHeader.writeUInt16LE(20, 6) // Version needed to extract
    centralHeader.writeUInt16LE(0x0800, 8) // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(DOS_TIME_EPOCH, 12)
    centralHeader.writeUInt16LE(DOS_DATE_EPOCH, 14)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(payload.length, 20)
    centralHeader.writeUInt32LE(rawData.length, 24)
    centralHeader.writeUInt16LE(nameBytes.length, 28)
    centralHeader.writeUInt16LE(0, 30) // Extra field length
    centralHeader.writeUInt16LE(0, 32) // File comment length
    centralHeader.writeUInt16LE(0, 34) // Disk number start
    centralHeader.writeUInt16LE(0, 36) // Internal file attributes
    centralHeader.writeUInt32LE(externalAttrs, 38)
    centralHeader.writeUInt32LE(offset, 42)

    localParts.push(localHeader, nameBytes, payload)
    centralParts.push(centralHeader, nameBytes)
    offset += localHeader.length + nameBytes.length + payload.length
    if (offset > MAX_UINT32) {
      throw new Error('ZIP archive exceeds 4 GiB limit')
    }
  }

  const centralDirectory = Buffer.concat(centralParts)
  if (sorted.length > 0xffff) {
    throw new Error('ZIP archive exceeds 65535 entry limit')
  }
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0) // End of central directory signature
  eocd.writeUInt16LE(0, 4) // Disk number
  eocd.writeUInt16LE(0, 6) // Central directory start disk
  eocd.writeUInt16LE(sorted.length, 8)
  eocd.writeUInt16LE(sorted.length, 10)
  eocd.writeUInt32LE(centralDirectory.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20) // Comment length

  return Buffer.concat([...localParts, centralDirectory, eocd])
}

function isInsideRoot(realRoot, targetPath) {
  const rel = relative(realRoot, targetPath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function normalizeArchivePath(relPath) {
  const normalized = relPath.split(sep).join('/')
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.includes('\0') ||
    normalized.split('/').some(segment => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new Error(`Unsafe archive entry path: ${relPath}`)
  }
  return normalized
}

async function collectPackageFiles(packageDir) {
  const realRoot = await realpath(packageDir)
  const files = []
  const seenPaths = new Set()

  async function walk(currentDir, ancestorRealDirs) {
    const dirents = await readdir(currentDir, { withFileTypes: true })
    dirents.sort((a, b) => compareUtf8(a.name, b.name))

    for (const dirent of dirents) {
      if (dirent.name === 'node_modules' || dirent.name === '.DS_Store') {
        continue
      }
      const fullPath = join(currentDir, dirent.name)
      const relPath = relative(packageDir, fullPath)
      const linfo = await lstat(fullPath)

      if (linfo.isSymbolicLink()) {
        let targetReal
        try {
          targetReal = await realpath(fullPath)
        } catch {
          throw new Error(`Symlink escapes package root or is broken: ${fullPath}`)
        }
        if (!isInsideRoot(realRoot, targetReal)) {
          throw new Error(`Symlink escapes package root: ${fullPath} -> ${targetReal}`)
        }
        const targetInfo = await stat(targetReal)
        if (targetInfo.isDirectory()) {
          if (ancestorRealDirs.has(targetReal)) {
            throw new Error(`Symlink cycle detected in package: ${fullPath}`)
          }
          const nextAncestors = new Set(ancestorRealDirs)
          nextAncestors.add(targetReal)
          await walk(fullPath, nextAncestors)
          continue
        }
        if (targetInfo.isFile()) {
          if (dirent.name.endsWith('.test.mjs')) {
            continue
          }
          const archivePath = normalizeArchivePath(relPath)
          if (seenPaths.has(archivePath)) {
            throw new Error(`Duplicate archive entry path: ${archivePath}`)
          }
          seenPaths.add(archivePath)
          files.push({
            path: archivePath,
            data: await readFile(targetReal),
            mode: targetInfo.mode,
          })
          continue
        }
        throw new Error(`Unsupported symlink target type: ${fullPath}`)
      }

      if (linfo.isDirectory()) {
        const nextReal = await realpath(fullPath)
        if (!isInsideRoot(realRoot, nextReal)) {
          throw new Error(`Directory escapes package root: ${fullPath}`)
        }
        const nextAncestors = new Set(ancestorRealDirs)
        nextAncestors.add(nextReal)
        await walk(fullPath, nextAncestors)
        continue
      }

      if (linfo.isFile()) {
        if (dirent.name.endsWith('.test.mjs')) {
          continue
        }
        const archivePath = normalizeArchivePath(relPath)
        if (seenPaths.has(archivePath)) {
          throw new Error(`Duplicate archive entry path: ${archivePath}`)
        }
        seenPaths.add(archivePath)
        files.push({
          path: archivePath,
          data: await readFile(fullPath),
          mode: linfo.mode,
        })
        continue
      }

      throw new Error(`Unsupported filesystem entry in package: ${fullPath}`)
    }
  }

  await walk(packageDir, new Set([realRoot]))
  return files
}

function validateConnectionManifest(manifest, packageDir, filePaths) {
  const connections = manifest?.wework?.connections
  if (connections === undefined) {
    return false
  }
  if (!connections || typeof connections !== 'object' || Array.isArray(connections)) {
    throw new Error(`Invalid wework.connections object in ${packageDir}`)
  }
  if (connections.apiVersion !== 1) {
    throw new Error(
      `Unsupported wework.connections.apiVersion (${String(connections.apiVersion)}) in ${packageDir}; expected 1`,
    )
  }
  if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0) {
    throw new Error(`Connection package is missing a valid name in ${packageDir}`)
  }
  if (typeof manifest.version !== 'string' || manifest.version.trim().length === 0) {
    throw new Error(`Connection package ${manifest.name} is missing a valid version`)
  }
  if (typeof manifest.main !== 'string' || manifest.main.trim().length === 0) {
    throw new Error(`Connection package ${manifest.name} is missing a valid main entrypoint`)
  }
  const normalizedMain = manifest.main.replace(/^\.\//, '')
  if (!filePaths.has(normalizedMain)) {
    throw new Error(
      `Connection package ${manifest.name} main entrypoint "${manifest.main}" was not found in archive`,
    )
  }
  if (!Array.isArray(connections.providers) || connections.providers.length === 0) {
    throw new Error(`Connection package ${manifest.name} must declare at least one provider`)
  }
  const providerIds = new Set()
  for (const provider of connections.providers) {
    if (!provider || typeof provider !== 'object' || typeof provider.id !== 'string' || !provider.id.trim()) {
      throw new Error(`Connection package ${manifest.name} declares a provider without a valid id`)
    }
    if (providerIds.has(provider.id)) {
      throw new Error(`Connection package ${manifest.name} declares duplicate provider id "${provider.id}"`)
    }
    providerIds.add(provider.id)
  }
  return true
}

async function discoverCandidateDirectories(sourceDir) {
  const info = await stat(sourceDir)
  if (!info.isDirectory()) {
    throw new Error(`Managed connection package source is not a directory: ${sourceDir}`)
  }
  const directManifest = join(sourceDir, 'package.json')
  try {
    const directInfo = await stat(directManifest)
    if (directInfo.isFile()) {
      return [sourceDir]
    }
  } catch {
    // Source directory is a parent directory containing package subdirectories.
  }
  const dirents = await readdir(sourceDir, { withFileTypes: true })
  dirents.sort((a, b) => compareUtf8(a.name, b.name))
  const candidates = []
  for (const dirent of dirents) {
    if (!dirent.isDirectory() && !dirent.isSymbolicLink()) {
      continue
    }
    const candidateDir = join(sourceDir, dirent.name)
    try {
      const candidateStat = await stat(candidateDir)
      if (!candidateStat.isDirectory()) continue
      const pkgStat = await stat(join(candidateDir, 'package.json'))
      if (pkgStat.isFile()) {
        candidates.push(candidateDir)
      }
    } catch {
      continue
    }
  }
  return candidates
}

async function atomicWriteFile(targetPath, data) {
  const tempPath = join(
    dirname(targetPath),
    `.${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
  )
  try {
    await writeFile(tempPath, data)
    await rename(tempPath, targetPath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

export async function stageManagedConnectionPackages({
  sources,
  outDir,
  maxArchiveBytes = MAX_ARCHIVE_BYTES,
}) {
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new Error('At least one --source directory must be provided')
  }
  if (typeof outDir !== 'string' || outDir.trim().length === 0) {
    throw new Error('A non-empty --out directory must be provided')
  }

  const resolvedOut = resolve(outDir)
  const seenNames = new Map()
  const staged = []

  for (const rawSource of sources) {
    const sourceDir = resolve(rawSource)
    const candidates = await discoverCandidateDirectories(sourceDir)
    for (const packageDir of candidates) {
      const manifestRaw = await readFile(join(packageDir, 'package.json'), 'utf8')
      const manifest = JSON.parse(manifestRaw)
      if (manifest?.wework?.connections === undefined) {
        continue
      }
      const files = await collectPackageFiles(packageDir)
      const filePaths = new Set(files.map(file => file.path))
      validateConnectionManifest(manifest, packageDir, filePaths)

      if (seenNames.has(manifest.name)) {
        throw new Error(
          `Duplicate managed connection package name "${manifest.name}" found in ${packageDir} and ${seenNames.get(manifest.name)}`,
        )
      }
      seenNames.set(manifest.name, packageDir)

      const archive = buildDeterministicZip(files)
      if (archive.length > maxArchiveBytes) {
        throw new Error(
          `Managed connection package "${manifest.name}" archive (${archive.length} bytes) exceeds delivery limit (${maxArchiveBytes} bytes)`,
        )
      }
      const sha256 = sha256Hex(archive)
      staged.push({
        item: {
          name: manifest.name,
          version: manifest.version,
          sha256,
          bytes: archive.length,
        },
        archive,
      })
    }
  }

  staged.sort((a, b) => compareUtf8(a.item.name, b.item.name))
  const items = staged.map(entry => entry.item)
  const revision = sha256Hex(
    Buffer.from(JSON.stringify({ schemaVersion: CATALOG_SCHEMA_VERSION, items }), 'utf8'),
  )
  const catalog = {
    schemaVersion: CATALOG_SCHEMA_VERSION,
    revision,
    items,
  }

  await mkdir(resolvedOut, { recursive: true })
  const activeArchives = new Set()
  for (const entry of staged) {
    const archiveFilename = `${entry.item.sha256}.zip`
    activeArchives.add(archiveFilename)
    await atomicWriteFile(join(resolvedOut, archiveFilename), entry.archive)
  }
  await atomicWriteFile(
    join(resolvedOut, 'catalog.json'),
    `${JSON.stringify(catalog, null, 2)}\n`,
  )

  // Clean up unreferenced staged archives after catalog.json is atomically updated.
  const existing = await readdir(resolvedOut)
  for (const name of existing) {
    if (ARCHIVE_FILENAME_RE.test(name) && !activeArchives.has(name)) {
      await rm(join(resolvedOut, name), { force: true })
    }
  }

  return { outDir: resolvedOut, catalog }
}

function parseCliArgs(argv) {
  const workspaceRoot = fileURLToPath(new URL('../', import.meta.url))
  const sources = []
  let outDir = resolve(workspaceRoot, 'backend-rs/init_data/managed-connection-packages')

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--source') {
      const next = argv[i + 1]
      if (!next) throw new Error('--source requires a directory path')
      sources.push(next)
      i += 1
    } else if (arg.startsWith('--source=')) {
      sources.push(arg.slice('--source='.length))
    } else if (arg === '--out') {
      const next = argv[i + 1]
      if (!next) throw new Error('--out requires a directory path')
      outDir = next
      i += 1
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  if (sources.length === 0) {
    sources.push(resolve(workspaceRoot, 'wework/dsh'))
  }
  return { sources, outDir }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseCliArgs(process.argv.slice(2))
  const result = await stageManagedConnectionPackages(options)
  console.log(
    JSON.stringify({
      outDir: result.outDir,
      revision: result.catalog.revision,
      count: result.catalog.items.length,
    }),
  )
}
