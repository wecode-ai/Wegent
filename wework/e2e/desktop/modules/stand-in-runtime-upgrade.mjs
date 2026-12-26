import assert from 'node:assert/strict'
import { readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { requestExecutor } from './executor-rpc.mjs'
import { storyUntil } from './stand-in-source-story-evidence.mjs'
import { packagedResourcesRoot } from './workbench-schema-compatibility.mjs'

export const OLD_SKILL_SAMPLE = 'Fixture documentation revision before upgrade.'
const SKILL_REVISION_FILE = '.wework-runtime-skill-sha256'

async function syncRuntime(control, manifest, uiTimeoutMs) {
  // A completed conversation can still have an independent native reply
  // prediction running. The idle-only synchronization defers without writing.
  const result = await storyUntil(
    () =>
      requestExecutor(
        control,
        'runtime.codex.plugin.sync_bundled',
        { pluginName: 'wework-runtime', marketplacePath: manifest },
        uiTimeoutMs
      ),
    value => {
      if (value.status === 'deferred') {
        assert.equal(value.updated, false)
        return false
      }
      assert.equal(value.status, 'ready')
      return true
    },
    uiTimeoutMs,
    'The legacy runtime fixture was not synchronized after native turns settled'
  )
  assert.deepEqual(result, { status: 'ready', updated: true })
}

export async function withLegacyRuntime(
  { appBinary, electronUserDataDirectory, marketplace, control, uiTimeoutMs },
  readLegacy
) {
  const components = JSON.parse(
    await readFile(join(packagedResourcesRoot(appBinary), 'components.json'), 'utf8')
  )
  const cache = await realpath(
    join(electronUserDataDirectory, 'managed-components', 'packaged', 'bundledPlugins')
  )
  const release = await realpath(join(cache, components.components.bundledPlugins.archive.sha256))
  assert.equal(dirname(release), cache, 'Only stage the legacy release in this isolated profile')
  const bundled = join(release, 'wework-personal')
  const runtime = join(bundled, 'plugins', 'wework-runtime')
  const marker = join(runtime, SKILL_REVISION_FILE)
  const revision = await readFile(marker, 'utf8')
  assert.match(revision.trim(), /^[a-f0-9]{64}$/)
  assert.equal(
    await readFile(join(marketplace, 'plugins', 'wework-runtime', SKILL_REVISION_FILE), 'utf8'),
    revision
  )
  const browser = join(runtime, 'skills', 'browser', 'SKILL.md')
  const original = await readFile(browser, 'utf8')

  // Native turns refresh from the desktop bundle before discovering skills.
  // Keep the pre-revision bundle active through the read, then upgrade on restart.
  try {
    await rm(marker)
    await writeFile(browser, original + '\n' + OLD_SKILL_SAMPLE + '\n')
    await syncRuntime(control, join(bundled, '.agents', 'plugins', 'marketplace.json'), uiTimeoutMs)
    await readLegacy()
  } finally {
    await writeFile(browser, original)
    await writeFile(marker, revision)
  }
  return revision.trim()
}
