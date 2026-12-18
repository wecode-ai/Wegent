import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { publish } from '../../../scripts/publish-managed-plugin.mjs'

export async function verifyManagedPluginGrants(cloud, root) {
  const source = join(root, 'source')
  const { privateKey } = generateKeyPairSync('ed25519')
  await mkdir(source, { recursive: true })
  for (const version of ['1.0.0', '2.0.0']) {
    await writeFile(join(source, 'manifest.json'), JSON.stringify({ id: 'sample', version }))
    await writeFile(join(source, 'host.mjs'), 'export function apply() {}')
    await writeFile(join(source, 'client.mjs'), 'export function apply() {}')
    await publish(source, root, privateKey)
  }
  const request = async (path, method = 'GET', body, token = cloud.authToken, status = 200) => {
    const response = await fetch(cloud.backendUrl + '/api' + path, {
      method,
      body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(response.status, status, method + ' ' + path + ' returned ' + response.status)
    return response.json()
  }
  const credentials = { user_name: 'plugin-' + randomUUID(), password: randomUUID() + 'A1!' }
  const user = await request(
    '/admin/users',
    'POST',
    { ...credentials, role: 'user', auth_source: 'password' },
    cloud.authToken,
    201
  )
  const { access_token: token } = await request('/auth/login', 'POST', credentials)
  assert.ok(token)
  const admin = '/admin/managed-plugins'
  const query = admin + '?user_id=' + user.id
  const current = '/users/me/managed-plugins'
  const manifest = revision =>
    request(current + (revision ? '?revision=' + revision : ''), 'GET', undefined, token)
  const change = (revision, versions) => ({ user_id: user.id, revision, versions })
  await request(query, 'GET', undefined, token, 403)
  await request(admin, 'PUT', change(0, { sample: '1.0.0' }), token, 403)
  assert.deepEqual((await manifest()).plugins, [])
  const initial = await request(query)
  assert.deepEqual(initial.catalog.sample, ['1.0.0', '2.0.0'])
  assert.equal(initial.revision, 0)
  for (const [revision, version] of ['1.0.0', '2.0.0', '1.0.0'].entries()) {
    await request(admin, 'PUT', change(revision, { sample: version }))
    assert.equal((await request('/users/me', 'GET', undefined, token)).has_managed_plugins, true)
    const { plugins, revision: digest } = await manifest()
    assert.equal(plugins.length, 1)
    assert.equal(plugins[0].version, version)
    assert.deepEqual((await request(current)).plugins, [])
    assert.ok(digest)
    assert.equal((await manifest(digest)).plugins, null)
    if (revision === 2) {
      await request(admin, 'PUT', change(3, {}))
      await request(admin, 'PUT', change(3, { sample: version }), cloud.authToken, 409)
      assert.deepEqual((await manifest(digest)).plugins, [])
    }
  }
}
