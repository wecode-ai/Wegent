import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

test(
  'loads a generated DSH package without installing it into the active profile',
  { timeout: 10_000 },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'connection-package-worker-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const packages = join(root, 'node_modules', '@wegent')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(packages, { recursive: true })
    await symlink(
      fileURLToPath(new URL('../plugin-runtime/', import.meta.url)),
      join(packages, 'dsh-plugin-runtime'),
      linkType
    )
    await cp(new URL('./package-worker.js', import.meta.url), join(root, 'package-worker.js'))
    const connector = join(root, 'connector')
    const example =
      '../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/connection-provider/assets/npm-release/'
    await cp(new URL(example, import.meta.url), connector, { recursive: true })
    for (const file of [
      'package-worker-process.js',
      'package-process.js',
      'scoped-packages.js',
      'account-packages.js',
    ])
      await cp(new URL(file, import.meta.url), join(root, file))
    let version = '1.0.0'
    const startupEntered = Promise.withResolvers()
    const server = createServer((request, response) => {
      if (request.url === '/starting') {
        startupEntered.resolve()
        return
      }
      assert.equal(request.url, '/example')
      response.setHeader('Content-Type', 'application/json')
      response.end(
        JSON.stringify({
          name: 'example',
          'dist-tags': { latest: version },
          time: { [version]: '2026-11-25T00:00:01Z' },
        })
      )
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => server.close(resolve)))
    const entry = join(connector, 'index.js')
    const sourceCode = await readFile(entry, 'utf8')
    await writeFile(
      entry,
      sourceCode.replace(
        'https://registry.npmjs.org/',
        `http://127.0.0.1:${server.address().port}/`
      )
    )
    const { createScopedPackages } = await import(pathToFileURL(join(root, 'scoped-packages.js')))
    const runtime = createScopedPackages()
    t.after(() => runtime.dispose())
    const scope = 'task:release-watcher'
    const startWorker = () =>
      runtime.start(scope, connector, {
        home: root,
        sha256: '1'.repeat(64),
      })
    const receiver = await startWorker()
    const [provider] = await runtime.catalog(scope)
    const id = provider.id
    assert.equal(receiver.providers[0], id)
    assert.deepEqual(await runtime.catalog(scope, { providerId: id }), [provider])
    const [metadata] = await runtime.catalog(scope, { providerId: id, checkAccounts: false })
    assert.equal(metadata.availability.status, 'unchecked')
    assert.deepEqual(await runtime.catalog('task:other', { providerId: id }), [])
    assert.deepEqual(await runtime.catalog(), [])
    assert.deepEqual(await runtime.catalog('task:other'), [])
    assert.deepEqual(await runtime.catalog('assistant:7:@primary'), [])
    const secondConnector = join(root, 'second-connector')
    await cp(connector, secondConnector, { recursive: true })
    const secondManifest = join(secondConnector, 'package.json')
    const manifest = JSON.parse(await readFile(secondManifest, 'utf8'))
    manifest.name += '-second'
    await writeFile(secondManifest, JSON.stringify(manifest))
    const accountKey = 'test-account'
    const releases = [
      { key: 'first', checksum: 'sha256:' + '1'.repeat(64), root: connector },
      { key: 'second', checksum: 'sha256:' + '2'.repeat(64), root: secondConnector },
    ]
    let firstCheckFails = false
    let switchAccountDuringCheck = false
    let authenticatedOwner = accountKey
    const { createAccountPackages } = await import(pathToFileURL(join(root, 'account-packages.js')))
    const account = createAccountPackages(async ({ accountOnly, key, authorizeOnly }) => {
      if (accountOnly) return { accountKey: authenticatedOwner }
      if (!key) return { accountKey, items: releases }
      if (authorizeOnly) {
        if (key === 'first' && firstCheckFails) throw new Error('Unavailable')
        if (key === 'first' && switchAccountDuringCheck) authenticatedOwner = 'next-account'
        return { accountKey: authenticatedOwner, authorized: true }
      }
      return { accountKey, root: releases.find(release => release.key === key).root }
    })
    try {
      await account.refresh()
      assert.equal((await account.catalog({ checkAccounts: false })).length, 2)
      firstCheckFails = true
      const healthy = await account.catalog()
      assert.equal(healthy.length, 1)
      assert.ok(healthy[0].id.startsWith(manifest.name + '/'))
      firstCheckFails = false
      switchAccountDuringCheck = true
      assert.deepEqual(await account.catalog(), [])
      switchAccountDuringCheck = false
      authenticatedOwner = accountKey
      assert.equal((await account.catalog()).length, 2)
    } finally {
      await account.dispose()
    }
    await assert.rejects(runtime.call('task:other', id, 'listResources', {}), {
      code: 'connection_unavailable',
    })
    const {
      items: [source],
    } = await runtime.call(scope, id, 'listResources', { kind: 'package', query: 'example' })
    assert.equal(source.providerId, id)
    const baseline = await runtime.call(scope, id, 'initializeObservation', source)
    assert.equal(baseline.source.providerId, id)
    const firstPage = await runtime.call(scope, id, 'collectObservation', baseline)
    assert.deepEqual(firstPage.events, [])
    version = '2.0.0'
    const page = await runtime.call(scope, id, 'collectObservation', baseline)
    assert.deepEqual(
      page.events.map(event => event.id),
      ['example@2.0.0']
    )
    await receiver.stop()
    await assert.rejects(runtime.call(scope, id, 'collectObservation', baseline), {
      code: 'connection_unavailable',
    })

    // Restart from the committed checkpoint, never from the start of history.
    const reopened = await startWorker()
    assert.deepEqual(reopened.providers, receiver.providers)
    assert.deepEqual(
      (
        await runtime.call(scope, id, 'collectObservation', {
          source,
          checkpoint: page.nextCheckpoint,
        })
      ).events,
      []
    )

    // An account can change while the package is still loading its entry point.
    await writeFile(
      entry,
      `await fetch(${JSON.stringify(
        `http://127.0.0.1:${server.address().port}/starting`
      )})\n${sourceCode}`
    )
    const pendingStart = startWorker()
    const rejected = assert.rejects(pendingStart, { code: 'connection_unavailable' })
    await startupEntered.promise
    await runtime.dispose()
    await rejected
    assert.deepEqual(await runtime.catalog(scope), [])
  }
)
