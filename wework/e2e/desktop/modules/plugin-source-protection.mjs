import assert from 'node:assert/strict'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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

  const ordinaryRoot = join(marketplacePath, 'plugins', NAME)
  await assert.rejects(stat(ordinaryRoot), { code: 'ENOENT' })
  await mkdir(join(ordinaryRoot, '.codex-plugin'), { recursive: true })
  await writeFile(
    join(ordinaryRoot, '.codex-plugin/plugin.json'),
    JSON.stringify({
      name: NAME,
      version: '0.1.0',
      description: 'Ordinary same-name author source',
    })
  )
  const catalogPath = join(marketplacePath, '.agents/plugins/marketplace.json')
  const originalCatalogBytes = await readFile(catalogPath)
  const originalCatalog = JSON.parse(originalCatalogBytes)
  assert.ok(!originalCatalog.plugins.some(plugin => plugin.name === NAME))
  await writeFile(
    catalogPath,
    JSON.stringify({
      ...originalCatalog,
      plugins: [
        ...originalCatalog.plugins,
        { name: NAME, source: { source: 'local', path: `./plugins/${NAME}` } },
      ],
    })
  )
  const deleted = await requestPluginExecutor(control, 'executor.plugins.personal.delete', {
    marketplacePath,
    pluginName: NAME,
  })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.payload.ok, true)
  await assert.rejects(stat(ordinaryRoot), { code: 'ENOENT' })
  assert.deepEqual(
    JSON.parse(await readFile(catalogPath, 'utf8')),
    originalCatalog,
    'Deleting an ordinary same-name source changed another marketplace entry'
  )
  await writeFile(catalogPath, originalCatalogBytes)
  await assertBundledSourceUnchanged()
}
