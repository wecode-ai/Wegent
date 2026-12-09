import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { sourceFiles } from './plugin-personal-uninstall-flow.mjs'
import { requestPluginExecutor } from './plugin-regression-fixture.mjs'

const NAME = 'wework-image-generation-builtin'
const MANIFESTS = ['.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json']

export async function verifyBundledPluginSourceDeletion(control, marketplacePath) {
  const { marketplace } = JSON.parse(await control.command('getBundledPluginUpdates', 'body'))
  assert.ok(
    marketplace?.path && marketplace.defaultPluginNames?.includes(NAME),
    'Source protection requires the real initialized bundled image plugin'
  )
  const bundledRoot = join(marketplace.path, 'plugins', NAME)
  const originalFiles = await sourceFiles(bundledRoot)
  const originalManifests = await Promise.all(
    MANIFESTS.map(name => readFile(join(marketplace.path, name)))
  )
  const assertBundledSourceUnchanged = async () => {
    assert.deepEqual(await sourceFiles(bundledRoot), originalFiles, 'Bundled source files changed')
    assert.deepEqual(
      await Promise.all(MANIFESTS.map(name => readFile(join(marketplace.path, name)))),
      originalManifests,
      'Bundled marketplace manifests changed'
    )
  }
  const denied = await requestPluginExecutor(control, 'executor.plugins.personal.delete', {
    marketplacePath: marketplace.path,
    pluginName: NAME,
  })
  assert.equal(denied.status, 500)
  assert.equal(denied.payload.ok, false)
  assert.equal(denied.payload.error?.code, 'plugin_delete_failed')
  assert.equal(denied.payload.error?.message, 'PLUGIN_BUNDLED_SOURCE_DELETE_FORBIDDEN')
  await assertBundledSourceUnchanged()

  const catalogPath = join(marketplacePath, '.agents/plugins/marketplace.json')
  const originalCatalogBytes = await readFile(catalogPath)
  const originalCatalog = JSON.parse(originalCatalogBytes)
  assert.ok(!originalCatalog.plugins.some(plugin => plugin.name === NAME))
  const temporary = await mkdtemp(join(dirname(marketplacePath), 'plugin-source-deletion-'))
  try {
    const ordinaryMarketplace = join(temporary, 'personal')
    const ordinaryRoot = join(ordinaryMarketplace, 'plugins', NAME)
    await assert.rejects(stat(ordinaryRoot), { code: 'ENOENT' })
    await mkdir(join(ordinaryRoot, '.codex-plugin'), { recursive: true })
    assert.notEqual(
      await realpath(ordinaryMarketplace),
      await realpath(marketplace.path),
      'The ordinary personal source must have a different canonical marketplace root'
    )
    await writeFile(
      join(ordinaryRoot, '.codex-plugin/plugin.json'),
      JSON.stringify({
        name: NAME,
        version: '0.1.0',
        description: 'Ordinary same-name author source',
      })
    )
    for (const manifest of MANIFESTS) {
      const path = join(ordinaryMarketplace, manifest)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(
        path,
        JSON.stringify({
          name: 'wework-personal',
          plugins: [{ name: NAME, source: { source: 'local', path: `./plugins/${NAME}` } }],
        })
      )
    }
    const deleted = await requestPluginExecutor(control, 'executor.plugins.personal.delete', {
      marketplacePath: ordinaryMarketplace,
      pluginName: NAME,
    })
    assert.equal(deleted.status, 200)
    assert.equal(deleted.payload.ok, true)
    await assert.rejects(stat(ordinaryRoot), { code: 'ENOENT' })
    for (const manifest of MANIFESTS) {
      assert.deepEqual(JSON.parse(await readFile(join(ordinaryMarketplace, manifest), 'utf8')), {
        name: 'wework-personal',
        plugins: [],
      })
    }
    assert.deepEqual(
      await readFile(catalogPath),
      originalCatalogBytes,
      'Deleting an ordinary same-name source changed the original marketplace'
    )
    await assertBundledSourceUnchanged()
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
