import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, it } from 'node:test'

import {
  createZipFixture,
  extractSingleRootZipFixture,
} from '../e2e/desktop/modules/zip-fixtures.mjs'

const temporaryDirectories = []

async function createTemporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'wework-zip-fixture-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(
  async () => {
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map(directory => rm(directory, { recursive: true, force: true }))
    )
  },
  { timeout: 5000 }
)

describe('desktop ZIP fixtures', () => {
  it(
    'creates and extracts a single-root archive without workspace dependencies',
    { timeout: 5000 },
    async () => {
      const root = await createTemporaryDirectory()
      const archivePath = join(root, 'fixture.zip')
      const targetPath = join(root, 'extracted')

      await createZipFixture(archivePath, {
        'fixture/PLUGIN.md': '# fixture\n',
        'fixture/nested/value.txt': 'value\n',
      })
      await extractSingleRootZipFixture(archivePath, targetPath)

      assert.equal(await readFile(join(targetPath, 'PLUGIN.md'), 'utf8'), '# fixture\n')
      assert.equal(await readFile(join(targetPath, 'nested/value.txt'), 'utf8'), 'value\n')
    }
  )

  it('rejects archives without one directory root', { timeout: 5000 }, async () => {
    const root = await createTemporaryDirectory()
    const archivePath = join(root, 'fixture.zip')

    await createZipFixture(archivePath, {
      'first.txt': 'first\n',
      'second.txt': 'second\n',
    })

    await assert.rejects(
      extractSingleRootZipFixture(archivePath, join(root, 'extracted')),
      /ZIP fixture must contain exactly one root entry/
    )
  })
})
