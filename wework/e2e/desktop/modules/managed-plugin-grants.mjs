import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { publish } from '../../../scripts/publish-managed-plugin.mjs'
import { disconnectDesktopCloud, signInDesktopCloud } from './desktop-cloud-login.mjs'
import { testId, until } from './plugin-regression-fixture.mjs'
import { verifyBotImpersonation } from './security-credential-flows.mjs'

export async function verifyManagedPluginGrants(cloud, root, control, proxy) {
  const source = join(root, 'source')
  await mkdir(source, { recursive: true })
  const deploy = async (version, id = 'sample') => {
    await writeFile(join(source, 'manifest.json'), JSON.stringify({ id, version }))
    await writeFile(join(source, 'host.mjs'), 'export function apply() {}')
    await writeFile(
      join(source, 'client.mjs'),
      `export function apply(ctx) {
      ctx.effect(() => {
        document.body.setAttribute('data-active-${id}', 'true')
        return () => document.body.removeAttribute('data-active-${id}')
      }, 'Track ${id} activation')
    }`
    )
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
  const revoked = await request(admin, 'PUT', change(2, {}))
  await request(admin, 'PUT', change(2, { sample: true }), cloud.authToken, 409)
  assert.deepEqual((await manifest(updated.revision)).plugins, [])

  await deploy('1.0.0', 'companion')
  const grant = (revision, defaults) => request(admin, 'PUT', change(revision, defaults))
  const { revision } = await grant(revoked.revision, { sample: false, companion: true })
  await signInDesktopCloud(control, cloud, { token, user, backendUrl: proxy.url })
  try {
    await verifyManagedPluginControls(control, proxy, grant, revision)
    await verifyBotImpersonation(control, { backendUrl: cloud.backendUrl, authToken: token }, user)
  } finally {
    await disconnectDesktopCloud(control)
  }
}

async function verifyManagedPluginControls(control, proxy, grant, revision) {
  const click = selector => control.command('clickWhenEnabled', selector, { visible: true })
  const wait = selector => control.command('waitFor', selector, { visible: true })
  const absent = async selector =>
    assert.equal(Number(await control.command('getElementCount', selector)), 0, selector)
  const tab = testId('plugin-management-surface-managed')
  const codex = testId('plugin-management-surface-wework') + '[aria-selected="true"]'
  const sample = testId('managed-plugin-toggle-sample')
  const companion = testId('managed-plugin-toggle-companion')
  const active =
    'body[data-active-sample][data-active-companion] ' + sample + '[aria-checked="true"]:enabled'
  await click(testId('plugins-button'))
  await click(testId('plugins-manage-button'))
  await wait(tab)
  await wait(codex)
  await click(tab)
  await wait(
    'body[data-active-companion]:not([data-active-sample]) ' +
      sample +
      '[aria-checked="false"]:enabled'
  )
  await click(sample)
  await wait(active)

  // A failed disable must release both clients without overwriting the saved opt-in.
  await interruptToggle(control, proxy, sample, companion)
  const retry = testId('managed-plugins-retry')
  await wait('body:not([data-active-sample]):not([data-active-companion]) ' + retry)
  await click(retry)
  await wait(active)
  await absent(retry)

  const remaining = await grant(revision, { companion: true })
  await click(sample)
  await wait(
    'body[data-active-companion]:not([data-active-sample]) ' +
      companion +
      '[aria-checked="true"]:enabled'
  )
  await absent(sample)
  await grant(remaining.revision, {})
  await click(companion)
  await wait(codex)
  await wait('body:not([data-active-companion]) ' + testId('plugin-management-codex-panel'))
  await absent(tab + ', ' + testId('plugin-management-managed-panel'))
}

async function interruptToggle(control, proxy, sample, companion) {
  const previous = proxy.rule
  let held
  proxy.rule = (entry, request) => {
    if (entry.path !== '/api/users/me/managed-plugins') return previous(entry, request)
    if (held) return 'disconnect'
    held = entry
    return 'pause-request'
  }
  try {
    await control.command('clickWhenEnabled', sample)
    await until(
      () => held,
      entry => !!entry?.cancel,
      'Plugin toggle did not request the current grants'
    )
    await control.command('waitFor', companion + ':disabled', { visible: true })
    assert.ok(held.cancel(), 'Plugin request ended before the controlled interruption')
    await control.command('waitFor', testId('managed-plugins-retry'), { visible: true })
  } finally {
    proxy.rule = previous
    held?.cancel()
  }
}
