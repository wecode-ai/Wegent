import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACTIVE_COMPOSER_SELECTOR, ACTIVE_WORKBENCH_SELECTOR, selectE2EModel } from './shared.mjs'
import { build } from '../../../../packages/smart-app-sdk/build.mjs'

const source = fileURLToPath(
  new URL('../../../../examples/project-workbench/customer-service/', import.meta.url)
)
const selector = id => `[data-testid="${id}"]`

/** Package the actual customer-service example in-process with the production SDK. */
async function customerServiceBundle(resultDir) {
  const stage = await mkdtemp(join(resultDir, 'project-app-'))
  try {
    const root = await build(source, join(stage, 'release'))
    const files = {}
    const manifest = await readFile(join(root, 'project-app.json'))
    for (const path of await readdir(join(root, 'dist'), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!path.isFile()) continue
      const file = join(path.parentPath, path.name)
      files[file.slice(root.length + 1).replaceAll('\\', '/')] = await readFile(file, 'base64')
    }
    return {
      manifest: JSON.parse(manifest.toString('utf8')),
      files,
    }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export async function verifyProjectWorkbench(
  control,
  { scoped, request, project, resultDir, capture }
) {
  const { manifest, files } = await customerServiceBundle(resultDir)
  const endpoint = `/api/v1/cloud-projects/${project.id}/workbenches`
  const click = target => control.command('clickWhenEnabled', target, { timeoutMs: 5000 })
  const wait = (target, visible = true) =>
    control.command('waitFor', target, { visible, timeoutMs: 8000 })
  const post = (path, body) =>
    request(path, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
  const publisher = '/api/v1/smart-apps/project-releases'
  const published = await post(publisher, {
    action: 'publish',
    name: manifest.name,
    manifest,
    files,
  })
  const { catalog, invitationRef } = await request(endpoint)
  const release = catalog.find(entry => entry.id === published.id)
  assert.ok(release?.owned, 'The project publisher did not receive its Web release')
  assert.equal(release.version, manifest.version)
  assert.equal(release.granted, false, 'Publishing alone must not authorize project distribution')
  await assert.rejects(
    post(endpoint, {
      action: 'install',
      releaseId: release.id,
      name: release.name,
      approved: manifest.required,
    }),
    /HTTP 403\b/
  )
  assert.ok(invitationRef)
  await post(publisher, { action: 'grant', appId: release.appId, targetProjectId: invitationRef })
  await click(scoped(selector('project-workbench-switcher')))
  await click(selector('project-workbench-manage'))
  await wait(selector('project-workbench-settings'))
  await click(selector('workbench-add'))
  await click(selector('workbench-add-ai'))
  const builder =
    ACTIVE_COMPOSER_SELECTOR + ' ' + selector('composer-plugin-chip-smart-app-builder')
  await wait(builder)
  assert.equal(
    await control.command('getAttribute', builder, { value: 'data-composer-plugin-marketplace' }),
    'wework-personal'
  )
  await selectE2EModel(control, undefined, undefined, ACTIVE_WORKBENCH_SELECTOR)
  await click(ACTIVE_WORKBENCH_SELECTOR + ' ' + selector('composer-plugin-picker-button'))
  await wait(selector('composer-plugin-picker'))
  await control.command('press', selector('composer-plugin-picker-search'), { key: 'Escape' })
  await wait(selector('composer-plugin-picker'), false)
  await wait(builder)
  const draft = await control.command('getText', ACTIVE_COMPOSER_SELECTOR, { visible: true })
  assert.ok(
    draft.includes(project.name) && draft.includes('ZIP'),
    'The unsent builder draft should identify the project and deliverable'
  )
  await click(selector('workspace-tab-select-fixed-board'))
  await click(selector('workbench-install-' + release.id))
  await click(selector('workbench-save'))
  await wait(selector('workbench-save'), false)
  const { installations } = await request(endpoint)
  const installation = installations.find(entry => entry.release.id === release.id)
  assert.ok(
    installation?.enabled && installation.release.granted,
    'Expected an enabled project installation'
  )
  assert.deepEqual([...installation.approved].sort(), [...manifest.required].sort())
  await click(selector('workbench-more-' + installation.id))
  await click(selector('workbench-open-' + installation.id))
  const frame = scoped(selector('project-workbench-frame'))
  await wait(frame + '[data-status="active"][src^="http://wb-"][src*=".localhost:"]')
  assert.equal(
    await control.command('getAttribute', frame, { value: 'sandbox' }),
    'allow-scripts allow-same-origin'
  )
  assert.equal(await control.command('getAttribute', frame, { value: 'title' }), installation.name)
  await wait(scoped(selector('collaboration-root')), false)
  // Handshake readiness alone does not exercise session or binary-collated key decoding.
  const { sessionId } = await post(endpoint + '/' + installation.id + '/sessions', {})
  const call = async (method, params = {}) =>
    (await post('/api/v1/workbench-sessions/' + sessionId + '/operations', { method, params }))
      .result
  const collection = { scope: 'user', collection: 'verification' }
  try {
    const item = { ...collection, key: 'Case-A' }
    const saved = await call('data.put', { ...item, value: { status: '待审核' } })
    assert.equal(await call('data.get', { ...item, key: 'case-a' }), null)
    assert.deepEqual((await call('data.list', collection)).items, [saved])
    await call('data.delete', { ...item, revision: saved.revision })
  } finally {
    await call('session.close')
  }
  await capture(control, 'collaboration-project-workbench-active.png')
  await click(scoped(selector('project-workbench-switcher')))
  await click(selector('project-workbench-switcher-option-native'))
  await wait(frame, false)
  await wait(scoped(selector('collaboration-empty-project')))
  await verifyWorkbenchPermissions({ request, project, release })
}

// Use the shared cloud fixture and published Web release. The second project
// keeps permission changes and related-only Issues off the UI test's board.
export async function verifyWorkbenchPermissions({ request, project, release }) {
  const send = (path, body, token, method = 'POST') =>
    request(path, {
      method,
      signal: AbortSignal.timeout(5000),
      ...(token && { headers: { Authorization: 'Bearer ' + token } }),
      ...(body && { body: JSON.stringify(body) }),
    })
  const credentials = {
    user_name: 'wb-member-' + randomUUID().slice(0, 12),
    password: randomUUID(),
  }
  const member = await send('/api/admin/users', {
    ...credentials,
    role: 'user',
    auth_source: 'password',
  })
  try {
    const { access_token: token } = await send('/api/auth/login', credentials)
    assert.ok(token, 'A distinct member session is required')
    const fixture = await send('/api/v1/cloud-projects', {
      name: 'Workbench permission checks ' + process.pid,
      visibility: 'public',
      task_provider: 'local',
      default_issue_security: 'related',
    })
    const root = '/api/v1/cloud-projects/' + fixture.id
    try {
      await verifyGrantBoundary({ send, root, project, release, token, member })
    } finally {
      const latest = await send(root, null, null, 'GET')
      await send(root + '?version=' + latest.version, null, null, 'DELETE')
    }
  } finally {
    await send('/api/admin/users/' + member.id, { is_active: false }, null, 'PUT')
  }
}

async function verifyGrantBoundary({ send, root, project, release, token, member }) {
  const path = root + '/workbenches'
  const mutate = (action, params = {}) => send(path, { action, ...params })
  const grant = () => mutate('grant', { appId: release.appId })
  const install = name =>
    mutate('install', { releaseId: release.id, approved: release.manifest.required, name })
  const launch = async (id, actor, endpoint = path) => {
    const { sessionId, context } = await send(endpoint + '/' + id + '/sessions', {}, actor)
    if (actor) assert.equal(context.user.id, String(member.id))
    return async (method, params = {}) =>
      (
        await send(
          '/api/v1/workbench-sessions/' + sessionId + '/operations',
          { method, params },
          actor
        )
      ).result
  }
  await grant()
  const {
    installations: [first],
  } = await install('First')
  // Verify that a public viewer actually has project access before testing the narrower grant.
  const publicProject = await send(root, null, token, 'GET')
  assert.equal(publicProject.access_role, 'Viewer')
  await assert.rejects(launch(first.id, token), /HTTP 404\b/)
  await send(root + '/members', { user_id: member.id, role: 'Developer' })
  const call = await launch(first.id, token)
  await assert.rejects(
    send('/api/smart-apps/marketplace/' + release.appId + '/download', {}, token),
    /HTTP 404\b/
  )
  await assert.rejects(
    send(path, { action: 'default', installationId: first.id }, token),
    /HTTP 403\b/
  )
  await assert.rejects(
    launch(first.id, null, '/api/v1/cloud-projects/' + project.id + '/workbenches'),
    /HTTP 404\b/
  )
  await assert.rejects(call('issues.list'), /HTTP 403\b/)
  const { installations } = await install('Second')
  const second = installations.find(entry => entry.id !== first.id)
  assert.ok(second?.enabled)
  const key = { scope: 'project', collection: 'boundary', key: 'item' }
  const value = { visible: 'same installation' }
  await call('data.put', { ...key, value })
  const other = await launch(second.id, token)
  assert.equal(await other('data.get', key), null)
  await verifyInstanceRestore({ second, other, launch, token, mutate, key, path, send })
  const owner = await launch(first.id)
  assert.deepEqual((await owner('data.get', key)).value, value)
  const issue = await send(root + '/loop-items', {
    title: 'Private workbench item',
    security_level: 'related',
  })
  assert.equal(issue.security_level, 'related')
  const privateKey = { ...key, scope: 'issue', issueId: issue.id }
  await owner('data.put', { ...privateKey, value })
  await assert.rejects(call('data.get', privateKey), /HTTP 404\b/)
  await owner('session.close')
  await mutate('default', { installationId: first.id })
  const revoked = await mutate('revoke', { appId: release.appId })
  assert.equal(revoked.defaultInstallationId, null)
  await assert.rejects(call('data.get', key), /HTTP 404\b/)
  await assert.rejects(launch(first.id, token), /HTTP 404\b/)
  await grant()
  await assert.rejects(call('session.renew'), /HTTP 404\b/)
  const restored = await launch(first.id, token)
  assert.deepEqual((await restored('data.get', key)).value, value)
  await restored('session.close')
}

async function verifyInstanceRestore({ second, other, launch, token, mutate, key, path, send }) {
  const installationId = second.id
  const value = { visible: 'retained across archive' }
  await other('data.put', { ...key, value })
  const archived = await mutate('archive', { installationId, revision: second.revision })
  assert.ok(!archived.installations.some(entry => entry.id === installationId))
  await assert.rejects(other('data.get', key), /HTTP 404\b/)
  const records = await send(path + '?archived=1', null, null, 'GET')
  const saved = records.installations.find(entry => entry.id === installationId)
  assert.ok(saved?.archived)
  const restored = await mutate('restore', { installationId, revision: saved.revision })
  const disabled = restored.installations.find(entry => entry.id === installationId)
  assert.equal(disabled.enabled, false)
  await assert.rejects(launch(installationId, token), /HTTP 404\b/)
  await assert.rejects(mutate('enable', { installationId, revision: saved.revision }), /HTTP 409\b/)
  await mutate('enable', { installationId, revision: disabled.revision })
  await assert.rejects(other('session.renew'), /HTTP 404\b/)
  const reopened = await launch(installationId, token)
  assert.deepEqual((await reopened('data.get', key)).value, value)
  await reopened('session.close')
}
