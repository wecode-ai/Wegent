import {
  mkdir,
  readFile,
  readdir,
  lstat,
  realpath,
  writeFile,
  rm,
} from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const manifestName = 'project-app.json'
const sdkPath = 'dist/wegent.js'
const supported = /\.(?:m?js|html|css|json|svg|png|webp|jpe?g|gif|woff2?)$/

function check(condition, reason) {
  if (!condition) throw new Error(reason)
}

async function fileSize(path, limit) {
  const stat = await lstat(path)
  check(
    stat.isFile() && stat.size <= limit,
    'Expected a regular file within the size limit: ' + path
  )
  return stat.size
}

async function readManifest(root) {
  const path = join(root, manifestName)
  await fileSize(path, 65536)
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  check(
    manifest?.schemaVersion === 1 &&
      manifest.protocolMajor === 1 &&
      manifest.surface === 'project' &&
      manifest.runtime === 'web',
    'Invalid project Web contract'
  )
  check(
    typeof manifest.version === 'string' &&
      /^[A-Za-z0-9.+-]{1,64}$/.test(manifest.version),
    'Invalid release version'
  )
  check(
    typeof manifest.entry === 'string' && manifest.entry.endsWith('.html'),
    'Expected HTML entry'
  )
  for (const list of [
    manifest.required,
    manifest.optional === undefined ? [] : manifest.optional,
  ]) {
    check(
      Array.isArray(list) &&
        list.length <= 128 &&
        list.every(
          (c) =>
            typeof c === 'string' && c.length > 0 && Buffer.byteLength(c) <= 128
        ),
      'Invalid capability list'
    )
  }
  return manifest
}

async function collect(root, directory, bundle) {
  const folder = join(root, directory)
  check(
    (await lstat(folder)).isDirectory(),
    'Expected regular directory: ' + folder
  )
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = directory + '/' + entry.name
    check(
      /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(entry.name) &&
        path.length <= 255 &&
        path.split('/').length <= 4 &&
        !entry.isSymbolicLink(),
      'Unsafe or unsupported path: ' + path
    )
    if (entry.isDirectory()) {
      await collect(root, path, bundle)
      continue
    }
    check(
      supported.test(path) && entry.isFile(),
      'Unsupported project asset: ' + path
    )
    if (path === sdkPath) continue
    await addAsset(bundle, path, join(root, path))
  }
}

async function addAsset(bundle, path, source) {
  const size = await fileSize(source, 8 * 1024 * 1024)
  bundle.bytes += 4 * Math.ceil(size / 3)
  check(
    bundle.bytes <= 8 * 1024 * 1024 && bundle.assets.size < 512,
    'Project upload limit exceeded'
  )
  bundle.assets.set(path, await readFile(source))
}

export async function build(root, output) {
  root = await realpath(root)
  const manifest = await readManifest(root)
  const bundle = { assets: new Map(), bytes: 0 }
  await collect(root, 'dist', bundle)
  await addAsset(
    bundle,
    sdkPath,
    fileURLToPath(new URL('./wegent.js', import.meta.url))
  )
  check(
    bundle.assets.has(manifest.entry),
    'Missing HTML entry: ' + manifest.entry
  )

  const parent = await realpath(dirname(resolve(output)))
  const target = join(parent, resolve(output).split(sep).at(-1))
  check(
    !target.startsWith(join(root, 'dist') + sep),
    'Output must be outside dist'
  )
  await mkdir(target)
  try {
    for (const [path, content] of bundle.assets) {
      await mkdir(dirname(join(target, path)), { recursive: true })
      await writeFile(join(target, path), content, { flag: 'wx' })
    }
    await writeFile(
      join(target, manifestName),
      JSON.stringify(manifest, null, 2) + '\n',
      { flag: 'wx' }
    )
  } catch (error) {
    await rm(target, { recursive: true })
    throw error
  }
  return target
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === (await realpath(process.argv[1]))
) {
  check(
    process.argv.length === 4,
    'Usage: node build.mjs <app-directory> <new-output-directory>'
  )
  console.log(await build(process.argv[2], process.argv[3]))
}
