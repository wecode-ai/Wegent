import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from './executor-rpc.mjs'
import {
  accountPlugin,
  materializedPlugin,
  openPlugin,
  testId,
  until,
} from './plugin-regression-fixture.mjs'
import {
  deletePersonalPluginListing,
  uploadPersonalVersionFixture,
} from './plugin-personal-uninstall-flow.mjs'
import { createZipFixture } from './zip-fixtures.mjs'
import { connectCloudRuntimeRpc } from './dws-account-auth.mjs'

const name = 'desktop-e2e-account-connection'
const providerId = `${name}/release`
const example = new URL(
  '../../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/connection-provider/assets/npm-release/',
  import.meta.url
)

async function publish(request, cloud, directory, version) {
  const archive = join(directory, `${version}.zip`)
  const manifest = JSON.parse(await readFile(new URL('package.json', example), 'utf8'))
  await createZipFixture(archive, {
    'package.json': JSON.stringify({ ...manifest, name, version }),
    'index.js': await readFile(new URL('index.js', example), 'utf8'),
    'cordis.patch.yml': (await readFile(new URL('cordis.patch.yml', example), 'utf8')).replaceAll(
      manifest.name,
      name
    ),
  })
  const bytes = await readFile(archive)
  const initialized = await uploadPersonalVersionFixture({
    request,
    backendUrl: cloud.backendUrl,
    packageBytes: bytes,
    version,
    pluginSlug: name,
    targets: [],
  })
  const completed = await request(
    `/plugins/submissions/${initialized.submissionId}/complete`,
    'POST'
  )
  assert.equal(completed.submission.status, 'approved')
  return {
    pluginId: initialized.pluginId,
    releaseId: initialized.releaseId,
    version,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

export async function verifyAccountConnectionRelease(
  control,
  cloud,
  request,
  directory,
  timeoutMs
) {
  await mkdir(directory, { recursive: true })
  const first = await publish(request, cloud, directory, '1.0.0')
  const api = (path, method, body) =>
    fetch(`${cloud.backendUrl}/api/plugins${path}`, {
      method,
      headers: { Authorization: `Bearer ${cloud.authToken}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  const catalog = () => requestExecutor(control, 'runtime.connections.catalog', {}, timeoutMs)
  const installedRemote = id => materializedPlugin(cloud.remoteExecutorEnv.WEGENT_EXECUTOR_HOME, id)
  let cloudRuntime
  try {
    const path = `/marketplace/${first.pluginId}/install?release_id=${first.releaseId}`
    assert.equal((await api(path, 'POST')).status, 409)
    await openPlugin(control, { ...first, slug: name })
    await control.command('clickWhenEnabled', testId('plugins-refresh-button'), { timeoutMs })
    const install = testId(`plugin-marketplace-install-${first.pluginId}`)
    await control.command('clickWhenEnabled', install, { timeoutMs })
    const dialog = testId('install-plugin-dialog')
    const readDialog = () => control.command('getText', dialog, { timeoutMs })
    await until(
      readDialog,
      text => text.includes(first.sha256) && text.includes(first.version),
      'Install confirmation did not show the exact connection release',
      timeoutMs
    )
    await control.command('click', testId('install-plugin-dialog-cancel'))
    assert.equal(await accountPlugin(cloud, name), undefined)
    await control.command('clickWhenEnabled', install, { timeoutMs })
    await control.command('clickWhenEnabled', testId('install-plugin-dialog-confirm'), {
      timeoutMs,
    })
    const installed = await until(
      () => accountPlugin(cloud, name),
      Boolean,
      'Confirmed release did not enter the account inventory',
      timeoutMs
    )
    const id = installed.metadata.labels.id
    await until(
      catalog,
      page =>
        page.items.some(item => item.id === providerId && item.availability.status === 'ready'),
      'Desktop did not activate the approved DSH provider',
      timeoutMs
    )
    await until(
      () => installedRemote(id),
      entry => entry?.version === first.version && entry.checksum === `sha256:${first.sha256}`,
      'Cloud device did not verify the confirmed DSH release',
      timeoutMs
    )
    cloudRuntime = await connectCloudRuntimeRpc(cloud, timeoutMs)
    await until(
      () => cloudRuntime.call('runtime.connections.catalog', {}),
      page =>
        page.items.some(item => item.id === providerId && item.availability.status === 'ready'),
      'Cloud device did not activate the approved DSH provider',
      timeoutMs
    )

    const next = await publish(request, cloud, directory, '2.0.0')
    for (const confirmedRelease of [undefined, { version: next.version, sha256: first.sha256 }]) {
      assert.equal(
        (await api(`/installed/${id}`, 'PUT', { releaseId: next.releaseId, confirmedRelease }))
          .status,
        409
      )
    }
    assert.equal((await accountPlugin(cloud, name)).spec.version, first.version)
    assert.equal((await installedRemote(id)).version, first.version)
    assert.equal(
      (
        await api(`/installed/${id}`, 'PUT', {
          releaseId: next.releaseId,
          confirmedRelease: { version: next.version, sha256: next.sha256 },
        })
      ).ok,
      true
    )
    await until(
      () => installedRemote(id),
      entry => entry?.version === next.version && entry.checksum === `sha256:${next.sha256}`,
      'Cloud device did not switch to the newly confirmed DSH release',
      timeoutMs
    )
  } finally {
    cloudRuntime?.close()
    const installed = await accountPlugin(cloud, name)
    if (installed) {
      assert.equal((await api(`/installed/${installed.metadata.labels.id}`, 'DELETE')).status, 204)
    }
    await deletePersonalPluginListing(request, first.pluginId)
  }
}
