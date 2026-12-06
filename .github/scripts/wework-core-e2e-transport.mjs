import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  linkSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'

const codexTarget = 'x86_64-unknown-linux-gnu'
const archivePartCount = 4

function files(root) {
  if (!lstatSync(root).isDirectory())
    throw new Error(`Expected directory: ${root}`)
  const result = []
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile()) result.push(path)
    }
  }
  visit(root)
  return result
}

async function checksum(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function archiveParts(archive) {
  return Array.from({ length: archivePartCount }, (_, index) => `${archive}.part-${index}`)
}

export async function splitArchive(archive) {
  const stat = lstatSync(archive)
  if (!stat.isFile() || stat.size < archivePartCount) throw new Error('Invalid archive')
  for (const [index, part] of archiveParts(archive).entries()) {
    const start = Math.floor((stat.size * index) / archivePartCount)
    const end = Math.floor((stat.size * (index + 1)) / archivePartCount) - 1
    await pipeline(createReadStream(archive, { start, end }), createWriteStream(part))
  }
  writeFileSync(`${archive}.sha256`, `${await checksum(archive)}\n`)
}

export async function joinArchive(archive) {
  const manifest = `${archive}.sha256`
  const expected = readFileSync(manifest, 'utf8').trim()
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Invalid archive checksum')
  const parts = archiveParts(archive)
  const directory = mkdtempSync(join(dirname(archive), '.ci-archive-'))
  try {
    const complete = join(directory, 'archive')
    for (const part of parts) {
      const stat = lstatSync(part)
      if (!stat.isFile() || !stat.size) throw new Error(`Invalid archive part: ${part}`)
      await pipeline(createReadStream(part), createWriteStream(complete, { flags: 'a' }))
    }
    if ((await checksum(complete)) !== expected) throw new Error('Archive checksum mismatch')
    renameSync(complete, archive)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  for (const part of [...parts, manifest]) unlinkSync(part)
  console.log(`[ci-archive] verified joined archive sha256=${expected}`)
}

export async function deduplicateCodex(buildDir) {
  const packaged = join(buildDir, 'electron-app/resources/codex')
  const external = join(buildDir, 'codex', codexTarget)
  const candidates = new Map(
    files(packaged).map((path) => [relative(packaged, path), path]),
  )
  let bytes = 0
  let count = 0
  for (const path of files(external)) {
    const source = candidates.get(relative(external, path))
    if (!source) continue
    const actual = lstatSync(path)
    const expected = lstatSync(source)
    if (
      actual.size !== expected.size ||
      (actual.mode & 0o7777) !== (expected.mode & 0o7777)
    )
      continue
    if ((await checksum(path)) !== (await checksum(source))) continue
    // Only the disposable staging copy shares an inode; managed source bytes stay untouched.
    unlinkSync(path)
    linkSync(source, path)
    bytes += actual.size
    count += 1
  }
  console.log(
    `[wework-core-e2e-build] transport-deduplicate files=${count} bytes=${bytes}`,
  )
  return { files: count, bytes }
}

export function materializeCodex(buildDir) {
  let count = 0
  for (const path of files(join(buildDir, 'codex', codexTarget))) {
    const stat = lstatSync(path)
    if (stat.nlink <= 1) continue
    const directory = mkdtempSync(join(dirname(path), '.ci-codex-copy-'))
    try {
      const copy = join(directory, 'file')
      copyFileSync(path, copy)
      chmodSync(copy, stat.mode & 0o7777)
      utimesSync(copy, stat.atime, stat.mtime)
      // A replace or in-place update of the external CLI must never alter the packaged component.
      renameSync(copy, path)
      count += 1
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
  console.log(`[wework-core-e2e-build] transport-materialize files=${count}`)
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode, path] = process.argv.slice(2)
  if (!path) throw new Error('A transport path is required')
  if (mode === 'deduplicate') await deduplicateCodex(path)
  else if (mode === 'materialize') materializeCodex(path)
  else if (mode === 'split') await splitArchive(path)
  else if (mode === 'join') await joinArchive(path)
  else throw new Error(`Unknown transport operation: ${mode}`)
}
