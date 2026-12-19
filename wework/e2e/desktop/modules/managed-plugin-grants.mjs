import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { publish } from '../../../scripts/publish-managed-plugin.mjs'

export async function verifyManagedPluginGrants(cloud, root) {
  const source = join(root, 'source')
  await mkdir(source, { recursive: true })
  const deploy = async version => {
    await writeFile(join(source, 'manifest.json'), JSON.stringify({ id: 'sample', version }))
    await writeFile(join(source, 'host.mjs'), 'export function apply() {}')
    await writeFile(join(source, 'client.mjs'), 'export function apply() {}')
    await publish(source, root)
  }
  await deploy('1.0.0')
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
  const change = (revision, defaults) => ({ user_id: user.id, revision, defaults })
  await request(query, 'GET', undefined, token, 403)
  await request(admin, 'PUT', change(0, { sample: true }), token, 403)
  assert.deepEqual((await manifest()).plugins, [])
  const initial = await request(query)
  assert.equal(initial.catalog.sample, '1.0.0')
  assert.equal(initial.revision, 0)
  await request(admin, 'PUT', change(0, { sample: false }))
  let previous
  for (const version of ['1.0.0', '2.0.0', '1.0.0']) {
    await deploy(version)
    assert.equal((await request('/users/me', 'GET', undefined, token)).has_managed_plugins, true)
    const { plugins, revision } = await manifest(previous)
    assert.equal(plugins.length, 1)
    assert.equal(plugins[0].version, version)
    assert.equal(plugins[0].enabled_by_default, false)
    assert.deepEqual((await request(current)).plugins, [])
    assert.ok(revision)
    assert.equal((await manifest(revision)).plugins, null)
    previous = revision
  }
  await request(admin, 'PUT', change(1, { sample: true }))
  const updated = await manifest(previous)
  assert.equal(updated.plugins[0].enabled_by_default, true)
  await request(admin, 'PUT', change(2, {}))
  await request(admin, 'PUT', change(2, { sample: true }), cloud.authToken, 409)
  assert.deepEqual((await manifest(updated.revision)).plugins, [])
}
