// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { testId, until } from './plugin-regression-fixture.mjs'

const slug = 'ap-jira'

async function buildCatalog(source, stage) {
  const files = new Set([
    'package.json',
    'package-lock.json',
    'directory',
    'activepieces.jsonl',
    'personal.json',
  ])
  await cp(source, stage, {
    recursive: true,
    filter: path => path === source || path.endsWith('.mjs') || files.has(basename(path)),
  })
  const run = promisify(execFile)
  await run(
    'npm',
    ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'],
    {
      cwd: stage,
      timeout: 45_000,
    }
  )
  await run(process.execPath, ['build.mjs'], { cwd: stage, timeout: 10_000 })
  // The built runtime must still provide the Jira discovery contract used
  // by the existing multi-field credential scenario.
  const { pieceInfo, toolsFor } = await import(pathToFileURL(join(stage, 'catalog.mjs')).href)
  const fixture = new URL('../fixtures/jira-credential-catalog.json', import.meta.url)
  const { 'jira-cloud': jira } = JSON.parse(await readFile(fixture, 'utf8'))
  assert.deepEqual({ info: pieceInfo('jira-cloud'), tools: toolsFor('jira-cloud') }, jira)
}

// Publish the lockfile's real JSON parser as a private, local-only release.
// A saved watch can run immediately, so never arm one against a vendor account.
async function publishLocalRecords(stage, library) {
  const { inspect, publish } = await import(pathToFileURL(join(stage, 'import.mjs')).href)
  const pkg = join(stage, 'local-records')
  await cp(join(stage, 'node_modules/@activepieces/piece-json'), pkg, { recursive: true })
  const path = join(pkg, 'package.json')
  const metadata = JSON.parse(await readFile(path, 'utf8'))
  metadata.name = '@activepieces/piece-local-records'
  await writeFile(path, JSON.stringify(metadata))
  const tool = 'convert_text_to_json'
  const review = { ...inspect(pkg).review, tools: [tool], outputs: { [tool]: ['records'] } }
  publish(pkg, review, library, join(stage, 'directory/private'), {
    [tool]: { path: '/records', id: '/id' },
  })
}

// Share production discovery, installation and execution across both stories.
// Stage the pinned runtime separately so parallel shards cannot mutate its dependencies.
export async function startCredentialCatalog() {
  const source = fileURLToPath(new URL('../../../../packages/activepieces/runtime', import.meta.url))
  const stage = await mkdtemp(join(tmpdir(), 'wework-credentials-'))
  const key = randomBytes(32).toString('hex')
  const servers = []
  async function listen(server) {
    servers.push(server)
    const listening = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await listening
    return `http://127.0.0.1:${server.address().port}`
  }
  async function close() {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
    await rm(stage, { recursive: true, force: true })
  }
  try {
    await buildCatalog(source, stage)
    const { createRuntime } = await import(pathToFileURL(join(stage, 'server.mjs')).href)
    const { createInstaller } = await import(pathToFileURL(join(stage, 'installer.mjs')).href)
    const marketplaceDir = join(stage, 'market')
    await publishLocalRecords(stage, marketplaceDir)
    const installer = await createInstaller({ key, libraryDir: marketplaceDir })
    return {
      backendEnv: {
        PIECE_RUNTIME_KEY: key,
        PIECE_INSTALLER_URL: await listen(installer),
        PIECE_RUNTIME_URL: await listen(createRuntime({ key, marketplaceDir })),
        WEGENT_PIECE_PROFILES_FILE: join(source, 'profiles.example.json'),
      },
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

export async function setCredentialProfileEnabled(api, enabled) {
  const profiles = await api('/api/admin/connector-profiles')
  const profile = profiles.find(app => app.slug === slug)
  assert.ok(profile, 'The deployment did not expose the multi-field Jira profile')
  const active = await api(`/api/admin/connector-profiles/${slug}`, {
    method: 'PUT',
    body: { enabled, revision: profile.revision },
  })
  assert.equal(active.enabled, enabled)
}

async function saveCredentials(control, beforeSave) {
  await control.command('clickWhenEnabled', testId(`connector-credentials-${slug}`))
  const secret = testId('connector-credential-apiToken')
  await control.command('waitFor', secret)
  assert.equal(await control.command('getAttribute', secret, { value: 'type' }), 'password')
  assert.ok((await control.command('getValue', secret)) === '', 'Never redisplay a saved secret')
  await control.command('fill', testId('connector-credential-instanceUrl'), {
    value: 'https://desktop-e2e.atlassian.net',
  })
  await control.command('fill', testId('connector-credential-email'), {
    value: 'member@example.invalid',
  })
  await control.command('fill', secret, { value: randomBytes(24).toString('hex') })
  await beforeSave?.()
  await control.command('clickWhenEnabled', testId('save-connector-credentials'))
  await control.command('waitFor', testId('connector-credentials-dialog'), { visible: false })
}

/** Continue in the ordinary member's settings, after the account switch has settled. */
export async function verifyPersonalCredentials({ control, status, api, authToken }) {
  const readGrant = async () => {
    const apps = await api('/api/connector-apps', { authToken })
    return apps.find(app => app.slug === slug)
  }
  // A disconnected app can retain authorization guidance in place of a callable skill.
  const localAccess = async () => {
    const snapshot = await status()
    assert.ok(snapshot.configured)
    const app = snapshot.apps.find(app => app.slug === slug)
    if (!app) return false
    try {
      const skill = await readFile(app.skillPath, 'utf8')
      if (skill.includes('connector_auth_required')) return false
      return skill.includes(`_wegent_call__${slug}`) ? true : undefined
    } catch (error) {
      // Removal can race the read. Wait for the executor to confirm removal.
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  }
  const disconnect = testId(`connector-disconnect-${slug}`)
  await saveCredentials(control)
  await control.command('waitFor', disconnect)
  await until(localAccess, Boolean, 'Saving credentials did not publish the local connector')
  const first = await readGrant()
  assert.equal(first.connection.status, 'connected')
  assert.ok(first.credential_revision)
  await saveCredentials(control)
  const second = await readGrant()
  assert.equal(second.connection.status, 'connected')
  assert.ok(second.credential_revision)
  assert.notEqual(
    second.credential_revision,
    first.credential_revision,
    'Replacement did not persist'
  )
  await control.command('clickWhenEnabled', disconnect)
  await control.command('clickWhenEnabled', testId('confirm-connector-disconnect'))
  await control.command('waitFor', disconnect, { visible: false })
  assert.equal((await readGrant()).connection.status, 'disconnected')
  await until(
    localAccess,
    callable => callable === false,
    'Disconnecting left the personal connector callable in the local catalog'
  )

  // The form was valid when opened. An administrator withdraws access before submit.
  await saveCredentials(control, () => setCredentialProfileEnabled(api, false))
  const retry = testId(`reload-connector-catalog-${slug}`)
  await control.command('waitFor', retry, { visible: true })
  assert.equal(await readGrant(), undefined)
  await control.command('clickWhenEnabled', retry)
  await control.command('waitFor', retry, { visible: false })
  assert.equal(
    Number(await control.command('getElementCount', testId(`connector-connection-${slug}`))),
    0
  )
}
