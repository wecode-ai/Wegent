import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { stageManagedConnectionPackages } from './stage-managed-connection-packages.mjs'

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'wegent-stage-conn-pkg-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function createPackage(parentDir, folderName, manifest, extraFiles = {}) {
  const pkgDir = join(parentDir, folderName)
  await mkdir(pkgDir, { recursive: true })
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify(manifest, null, 2))
  await writeFile(join(pkgDir, 'index.js'), 'export default {}\n')
  for (const [relPath, content] of Object.entries(extraFiles)) {
    const full = join(pkgDir, relPath)
    await mkdir(join(full, '..'), { recursive: true })
    await writeFile(full, content)
  }
  return pkgDir
}

function baseManifest(name, overrides = {}) {
  return {
    name,
    version: '0.1.0',
    type: 'module',
    main: 'index.js',
    wework: {
      connections: {
        apiVersion: 1,
        dependencies: {},
        providers: [{ id: name.replace(/[^a-z0-9]/gi, '-') }],
      },
    },
    ...overrides,
  }
}

test('stages deterministic ZIPs across multiple sources and excludes node_modules and *.test.mjs', async () => {
  await withTempDir(async root => {
    const sourceA = join(root, 'source-a')
    const sourceB = join(root, 'source-b')
    const out1 = join(root, 'out-1')
    const out2 = join(root, 'out-2')

    await createPackage(sourceA, 'non-connection', { name: '@example/plain', version: '1.0.0' })
    await createPackage(sourceA, 'conn-alpha', baseManifest('@example/conn-alpha'), {
      'helper.js': 'export const ok = true\n',
      'helper.test.mjs': 'throw new Error("must not be packaged")\n',
      'node_modules/ignored/index.js': 'module.exports = {}\n',
    })
    await createPackage(sourceB, 'conn-beta', baseManifest('@example/conn-beta'), {
      'nested/provider.js': 'export const provider = 1\n',
    })

    const first = await stageManagedConnectionPackages({
      sources: [sourceA, sourceB],
      outDir: out1,
    })
    const second = await stageManagedConnectionPackages({
      sources: [sourceA, sourceB],
      outDir: out2,
    })

    assert.equal(first.catalog.schemaVersion, 1)
    assert.equal(first.catalog.revision, second.catalog.revision)
    assert.match(first.catalog.revision, /^[0-9a-f]{64}$/)
    assert.deepEqual(
      first.catalog.items.map(item => item.name),
      ['@example/conn-alpha', '@example/conn-beta'],
    )

    for (const item of first.catalog.items) {
      const zipPath = join(out1, `${item.sha256}.zip`)
      const zipBytes = await readFile(zipPath)
      assert.equal(zipBytes.length, item.bytes)
      assert.equal(createHash('sha256').update(zipBytes).digest('hex'), item.sha256)
      assert.deepEqual(zipBytes, await readFile(join(out2, `${item.sha256}.zip`)))

      // Verify ZIP integrity and entry list with system unzip.
      execFileSync('unzip', ['-t', zipPath], { stdio: 'pipe' })
      const listing = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
        .trim()
        .split('\n')
      assert.ok(listing.includes('package.json'))
      assert.ok(listing.includes('index.js'))
      assert.ok(!listing.some(entry => entry.includes('node_modules')))
      assert.ok(!listing.some(entry => entry.endsWith('.test.mjs')))
    }

    // Re-staging removes stale archives while preserving current ones.
    const staleArchive = join(out1, `${'0'.repeat(64)}.zip`)
    await writeFile(staleArchive, 'stale')
    await stageManagedConnectionPackages({ sources: [sourceA, sourceB], outDir: out1 })
    const remaining = await readdir(out1)
    assert.ok(!remaining.includes(`${'0'.repeat(64)}.zip`))
  })
})

test('rejects duplicate package names across sources', async () => {
  await withTempDir(async root => {
    const sourceA = join(root, 'source-a')
    const sourceB = join(root, 'source-b')
    await createPackage(sourceA, 'pkg-1', baseManifest('@example/duplicate'))
    await createPackage(sourceB, 'pkg-2', baseManifest('@example/duplicate'))

    await assert.rejects(
      stageManagedConnectionPackages({
        sources: [sourceA, sourceB],
        outDir: join(root, 'out'),
      }),
      /Duplicate managed connection package name "@example\/duplicate"/,
    )
  })
})

test('rejects symlinks escaping package root', async () => {
  await withTempDir(async root => {
    const source = join(root, 'source')
    const outsideSecret = join(root, 'outside.txt')
    await writeFile(outsideSecret, 'outside')
    const pkgDir = await createPackage(source, 'conn-symlink', baseManifest('@example/conn-symlink'))
    await symlink(outsideSecret, join(pkgDir, 'escape.txt'))

    await assert.rejects(
      stageManagedConnectionPackages({
        sources: [source],
        outDir: join(root, 'out'),
      }),
      /Symlink escapes package root/,
    )
  })
})

test('rejects unsupported wework.connections.apiVersion', async () => {
  await withTempDir(async root => {
    const source = join(root, 'source')
    await createPackage(
      source,
      'conn-v2',
      baseManifest('@example/conn-v2', {
        wework: { connections: { apiVersion: 2, providers: [{ id: 'bad' }] } },
      }),
    )

    await assert.rejects(
      stageManagedConnectionPackages({
        sources: [source],
        outDir: join(root, 'out'),
      }),
      /Unsupported wework\.connections\.apiVersion/,
    )
  })
})

test('rejects archives exceeding the delivery size limit before publishing output', async () => {
  await withTempDir(async root => {
    const source = join(root, 'source')
    const outDir = join(root, 'out')
    const pkgDir = await createPackage(source, 'conn-large', baseManifest('@example/conn-large'))
    await writeFile(join(pkgDir, 'asset.bin'), Buffer.alloc(4096, 0x41))

    await assert.rejects(
      stageManagedConnectionPackages({
        sources: [source],
        outDir,
        maxArchiveBytes: 256,
      }),
      /exceeds delivery limit/,
    )
    await assert.rejects(readdir(outDir))
  })
})
