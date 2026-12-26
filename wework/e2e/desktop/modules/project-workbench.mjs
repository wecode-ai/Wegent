import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { refundDesk } from '../../../../examples/project-integrations/agent-workflows/refund/service.mjs'
import { fileURLToPath } from 'node:url'
import { ACTIVE_COMPOSER_SELECTOR, ACTIVE_WORKBENCH_SELECTOR, selectE2EModel } from './shared.mjs'
import { build } from '../../../../packages/smart-app-sdk/build.mjs'
import { startBrowserDemo } from '../../../../examples/project-integrations/browser-session.mjs'
import { buildEditor } from '../../../../examples/project-workbench/weibo-hot-editor/build.mjs'
import { signalStore } from '../../../../examples/project-workbench/weibo-hot-editor/lib/weiboEdition.js'
import { teamStore } from '../../../../examples/project-workbench/weibo-hot-editor/lib/weiboTeam.js'
import {
  ensureExperimentalFeaturesDisabled,
  ensureExperimentalFeaturesEnabled,
} from './preferences-automation-flows.mjs'
import { waitForValue } from './wait.mjs'

const source = fileURLToPath(
  new URL('../../../../examples/project-workbench/customer-service/', import.meta.url)
)
const selector = id => `[data-testid="${id}"]`

/** Package the actual examples in-process with the production SDK. */
async function projectBundle(resultDir, compile) {
  const stage = await mkdtemp(join(resultDir, 'project-app-'))
  try {
    const root = await compile(join(stage, 'release'))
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
  const { manifest, files } = await projectBundle(resultDir, destination =>
    build(source, destination)
  )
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
  await wait(frame + '[data-status="active"][src^="data:text/html"]')
  assert.equal(await control.command('getAttribute', frame, { value: 'sandbox' }), 'allow-scripts')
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

// Exercise the actual project package and opt-in host controls without an external tenant.
export async function verifyDeviceFeedWorkbench(control, { scoped, request, project, resultDir }) {
  const { manifest, files } = await projectBundle(resultDir, buildEditor)
  const endpoint = `/api/v1/cloud-projects/${project.id}/workbenches`
  const post = body =>
    request(endpoint, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
  const release = await post({ action: 'create', name: manifest.name, manifest, files })
  const installation = await post({
    action: 'install',
    minimal: true,
    releaseId: release.id,
    name: manifest.name,
    approved: [...manifest.required, 'data.write', 'members.read', 'agents.invoke'],
  })
  const click = id => control.command('clickWhenEnabled', selector(id), { timeoutMs: 5000 })
  const wait = (target, visible = true) =>
    control.command('waitFor', target, { visible, timeoutMs: 8000 })
  // Editors can open an installed desk and write a story without opting into collection.
  await ensureExperimentalFeaturesDisabled(control)
  await click('collaboration-tab-manage')
  await wait(scoped(selector('collaboration-project-settings-workbenches')))
  await wait(scoped(selector('collaboration-project-settings-integrations')), false)
  await click('collaboration-project-settings-workbenches')
  await wait(scoped(selector('workbench-launch-' + installation.id)))
  await withWorkbenchMember(request, async ({ send, token, member }) => {
    const roster = `/api/v1/cloud-projects/${project.id}/members`
    await send(roster, { user_id: member.id, role: 'Developer' })
    try {
      await verifyEditorialDesk(control, {
        click,
        wait,
        scoped,
        endpoint,
        installation,
        request,
        colleague: { send, token, member },
      })
    } finally {
      await send(roster + '/' + member.id, null, null, 'DELETE')
    }
  })
  await wait(scoped(selector('workbench-feed-settings')), false)

  // Only opted-in operators see the local feed and project program controls.
  await ensureExperimentalFeaturesEnabled(control)
  await click('workbench-feed-settings')
  await wait(selector('workbench-feed-import'))
  await wait(selector('workbench-feed-watch'), false)
  await control.command('press', selector('workbench-feed-import'), { key: 'Escape' })
  await wait(selector('workbench-feed-import'), false)
  await click('project-workbench-switcher')
  await click('project-workbench-switcher-option-native')
  await wait(scoped(selector('collaboration-empty-project')))
  await verifyProjectProgram(control, { scoped, project, endpoint, installation, request })
}

// Seed a complete board in the isolated CI project. All editor interactions,
// permissions, session payloads and revisions cross the real desktop and backend.
async function verifyEditorialDesk(
  control,
  { click, wait, scoped, endpoint, installation, request, colleague }
) {
  const post = (path, body) =>
    request(path, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
  const { sessionId, context } = await post(endpoint + '/' + installation.id + '/sessions', {
    dataOnly: true,
  })
  const call = async (method, params = {}) =>
    (await post('/api/v1/workbench-sessions/' + sessionId + '/operations', { method, params }))
      .result
  const field = async (id, target = 'inspect', value) =>
    JSON.parse(
      await control.command('projectWorkbenchControl', 'editor-' + id, {
        target,
        value,
        timeoutMs: 4000,
      })
    )
  const observe = (id, predicate, message) =>
    waitForValue(() => field(id), predicate, message, 5000)
  const key = { ...signalStore, key: 'board' }
  const rows = Array.from({ length: 50 }, (_, i) => ({
    topic: 'Editorial fixture ' + (i + 1),
    trail: Array.from({ length: 10 }, (_, minute) => [i + 1, 5000 - i + minute]),
  }))
  const board = {
    version: 1,
    start: '2026-01-10 12:00:00',
    end: '2026-01-10 12:09:00',
    topics: rows,
  }
  try {
    const first = await call('data.put', { ...key, value: board, revision: 0 })
    await click('workbench-launch-' + installation.id)
    await wait(scoped(selector('project-workbench-frame')) + '[data-status="active"]')
    await observe(
      'topic',
      row => row.text === rows[0].topic,
      'The live board did not load the first ranked topic'
    )
    await observe(
      'copy',
      row => row.enabled,
      'A writer cannot start a manuscript directly from a ranked topic'
    )
    const copy = 'An editor-authored test manuscript'
    await field('copy', 'fill', copy)
    await field('claim', 'click')
    await observe('status', row => row.text === '撰稿中', 'First save did not claim the manuscript')
    const ticket = (await call('data.list', teamStore)).items[0]
    assert.equal(ticket.revision, 1)
    assert.equal(ticket.value.copy, copy)
    assert.equal(ticket.value.owner, String(context.user.id))
    await field('submit', 'click')
    await observe('status', row => row.text === '待复审', 'The manuscript did not reach review')
    assert.equal(
      (await field('approve')).visible,
      false,
      'A writer can approve their own submission'
    )
    const submission = await call('data.get', { ...teamStore, key: ticket.key })
    assert.equal(submission.revision, 2)
    assert.equal(submission.value.history.at(-1).copy, copy)
    await field('story-1', 'click')
    await observe(
      'topic',
      row => row.text === rows[1].topic,
      'The second ranked topic did not open'
    )
    await observe('handover', row => row.enabled, 'The handoff action did not load for two writers')
    await field('handover', 'click')
    await observe(
      'author',
      row => row.enabled && row.text.includes(colleague.member.user_name),
      'The other project writer did not appear in the assignment menu'
    )
    await field('author', 'fill', String(colleague.member.id))
    await field('assign', 'click')
    await observe('status', row => row.text === '撰稿中', 'The handoff did not enter writing')
    const assigned = await verifyWriterInbox(
      colleague,
      endpoint + '/' + installation.id + '/sessions',
      ticket.key,
      copy,
      rows[1].topic
    )
    await call('data.delete', { ...teamStore, key: assigned.key, revision: assigned.revision })
    assert.equal(
      (await call('data.get', key)).revision,
      first.revision,
      'Manual edits changed the collector output'
    )
    await call('data.delete', { ...teamStore, key: ticket.key, revision: submission.revision })
    await call('data.delete', { ...key, revision: first.revision })
  } finally {
    await call('session.close')
  }
}

// A second project member opens their own session, without reusing the manager's session.
async function verifyWriterInbox({ send, token, member }, path, submittedKey, copy, topic) {
  const { sessionId, context } = await send(path, { dataOnly: true }, token)
  const call = async (method, params = {}) =>
    (
      await send(
        '/api/v1/workbench-sessions/' + sessionId + '/operations',
        { method, params },
        token
      )
    ).result
  try {
    assert.equal(context.user.id, String(member.id))
    const { items } = await call('data.list', teamStore)
    const submitted = items.find(item => item.key === submittedKey)
    assert.equal(submitted.value.phase, 'review')
    assert.equal(submitted.value.copy, copy)
    const assigned = items.find(item => item.value.owner === context.user.id)
    assert.equal(assigned.value.edition.stories[0].topic, topic)
    assert.equal(assigned.value.phase, 'writing')
    assert.equal(assigned.value.history.at(-1).action, 'assign')
    return assigned
  } finally {
    await call('session.close')
  }
}

// No SDK, network fixture, or model is needed. The guest works with the installed
// workbench's real project collection. A preview cannot advance the revision.
async function verifyProjectProgram(control, { scoped, project, endpoint, installation, request }) {
  const click = id => control.command('clickWhenEnabled', selector(id), { timeoutMs: 5000 })
  const post = (path, body) =>
    request(path, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
  const key = { scope: 'project', collection: 'integration_test', key: 'counter' }
  const definition = {
    version: 1,
    id: 'counter',
    name: 'Project counter',
    collections: [key.collection],
    program: `async ({call,project}) => {
      const point={collection:'integration_test',key:'counter'}
      const old=await call('data.get',point)
      const revision=old?.revision??0
      return {data:[{...point, revision,value:{project:project.id,pass:'pass-'+(revision+1)}}]}
    }`,
  }
  await click('collaboration-tab-manage')
  await click('collaboration-project-settings-integrations')
  await control.command('waitFor', scoped(selector('integration-import')), {
    visible: true,
    timeoutMs: 5000,
  })
  await control.command('selectFile', scoped(selector('integration-file')), {
    filename: 'counter.json',
    mimeType: 'application/json',
    value: Buffer.from(JSON.stringify(definition)).toString('base64'),
  })
  await click('integration-workbench')
  await click('integration-workbench-option-' + installation.id)
  await click('integration-preview')
  const result = (parent, pass) =>
    control.command('waitFor', scoped(selector(parent)) + ' ' + selector('integration-results'), {
      visible: true,
      text: 'pass-' + pass,
      timeoutMs: 8000,
    })
  const { sessionId } = await post(endpoint + '/' + installation.id + '/sessions', {
    dataOnly: true,
  })
  const call = async (method, params = {}) =>
    (await post('/api/v1/workbench-sessions/' + sessionId + '/operations', { method, params }))
      .result
  try {
    await result('integration-install', 1)
    const records = scoped(selector('integration-install')) + ' ' + selector('integration-results')
    const preview = visible =>
      control.command('waitFor', records + ' pre', { visible, text: 'pass-1', timeoutMs: 3000 })
    await preview(false)
    await click('integration-record-preview')
    await preview(true)
    await click('integration-record-preview')
    await preview(false)
    assert.equal(await call('data.get', key), null, 'Previewing records changed project data')
    await click('integration-save')
    await result('integration-program-counter', 1)
    await click('integration-sync-counter')
    await result('integration-program-counter', 2)
    const saved = await call('data.get', key)
    assert.equal(saved.revision, 2)
    assert.deepEqual(saved.value, { project: String(project.id), pass: 'pass-2' })
    await call('data.delete', { ...key, revision: saved.revision })
  } finally {
    await call('session.close')
  }
  await click('integration-access-counter')
  await click('integration-remove-counter')
  await click('integration-remove-confirm-counter')
  await control.command('waitFor', scoped(selector('integration-program-counter')), {
    visible: false,
    timeoutMs: 5000,
  })
  await verifyCollectorStudio(control, scoped, click)
  await verifyBrowserCrawler(control, scoped, click)
  await verifyProjectAction(control, scoped, click)
  await click('collaboration-tab-board')
  await control.command('waitFor', scoped(selector('collaboration-empty-project')), {
    visible: true,
    timeoutMs: 5000,
  })
}

// Exercise the actual studio, sandbox and device store without depending on
// model output for a deterministic syntax and checkpoint contract.
async function verifyCollectorStudio(control, scoped, click) {
  const id = 'studioProgress'
  const field = name => scoped(selector('integration-' + name))
  const wait = (name, text, visible = true) =>
    control.command('waitFor', field(name), { visible, text, timeoutMs: 6000 })
  const fill = (name, value) => control.command('fill', field(name), { value })
  await click('integration-author')
  await wait('source-manifest')
  await fill(
    'source-manifest',
    JSON.stringify({ version: 1, id, name: 'Studio progress', sdk: true })
  )
  await fill('source-program', 'async ({state}) => { state.set("runs", missingValue) }')
  await click('integration-review-code')
  await click('integration-preview')
  await wait('install', 'ReferenceError')
  await click('integration-debug-code')
  await wait('debug', 'ReferenceError')
  await fill(
    'source-program',
    `async ({state,debug}) => {
    await debug("previewOnly", {step:"before"})
    state.set("runs",(state.get("runs") ?? 0) + 1)
  }`
  )
  await click('integration-review-code')
  await click('integration-preview')
  await wait('debug-samples', 'previewOnly')
  await click('integration-save')
  await wait('inspect-' + id)
  await click('integration-inspect-' + id)
  await wait('checkpoint-' + id, '"runs": 1')
  await wait('debug-samples', undefined, false)
  await click('integration-watch-' + id)
  await wait('checkpoint-' + id, '"runs": 2')

  // A device operator can pause collection globally and recover a saved watch exactly once.
  const integrations = 'collaboration-project-settings-integrations'
  const openDeviceSettings = async enabled => {
    await click('collaboration-tab-board')
    await control.command('waitFor', scoped(selector('collaboration-empty-project')), {
      visible: true,
      timeoutMs: 5000,
    })
    if (enabled) await ensureExperimentalFeaturesEnabled(control)
    else await ensureExperimentalFeaturesDisabled(control)
    await click('collaboration-tab-manage')
  }
  await openDeviceSettings(false)
  await control.command('waitFor', scoped(selector('collaboration-project-settings-workbenches')), {
    visible: true,
    timeoutMs: 5000,
  })
  await control.command('waitFor', scoped(selector(integrations)), {
    visible: false,
    timeoutMs: 3000,
  })
  await wait('program-' + id, undefined, false)
  await openDeviceSettings(true)
  await click(integrations)
  await wait('stop-' + id)
  await click('integration-inspect-' + id)
  await wait('checkpoint-' + id, '"runs": 3')
  await click('integration-stop-' + id)
  await wait('watch-' + id)
  await click('integration-access-' + id)
  await click('integration-remove-' + id)
  await click('integration-remove-confirm-' + id)
  await wait('program-' + id, undefined, false)
}

// Use the shared cloud fixture and published Web release. The second project
// keeps permission changes and related-only Issues off the UI test's board.
async function withWorkbenchMember(request, run) {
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
    await run({ send, token, member })
  } finally {
    await send('/api/admin/users/' + member.id, { is_active: false }, null, 'PUT')
  }
}

export async function verifyWorkbenchPermissions({ request, project, release }) {
  await withWorkbenchMember(request, async ({ send, token, member }) => {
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
  })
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

// Exercise review and recovery with an actual ledger. No payment account or model is involved.
async function verifyProjectAction(control, scoped, click) {
  const directory = await mkdtemp(join(tmpdir(), 'wework-project-action-'))
  const desk = refundDesk(directory)
  const service = await desk.serve()
  const wait = (id, text, visible = true) =>
    control.command('waitFor', scoped(selector(id)), { visible, text, timeoutMs: 6000 })
  const definition = {
    version: 1,
    id: 'refundDesk',
    name: 'Refund review',
    sources: [
      { id: 'ticket', kind: 'http', url: service.url + '/ticket' },
      ...['approval', 'ledger'].map(id => ({
        id,
        kind: 'http',
        url: service.url + '/' + id,
        query: ['request'],
      })),
    ],
    actions: [{ id: 'refund', url: service.url + '/refund', review: 'required' }],
    program: `async ({call,run}) => {
      const ticket = await call('sources.read',{id:'ticket'})
      const key = ticket.request.id
      const args = {request:key}
      const status = await call('actions.status',{id:'refund',key})
      const {receipt} = await call('sources.read',{id:'ledger',args})
      const review = await call('sources.read',{id:'approval',args})
      const approved = review.decision === 'approved' && review.subject.request === key
      const actions = status === 'none' && approved && !receipt
        ? [{id:'refund',key,body:review.subject}] : []
      return {actions,state:{mode:run.mode,status,receipt:receipt?.id}}
    }`,
  }
  try {
    desk.command('apply')
    const first = desk.command('approve')
    await control.command('selectFile', scoped(selector('integration-file')), {
      filename: 'refund.json',
      mimeType: 'application/json',
      value: Buffer.from(JSON.stringify(definition)).toString('base64'),
    })
    await wait('integration-install')
    await wait('integration-auto-refund', undefined, false)
    await click('integration-preview')
    await wait('integration-action-0', first.ticket.request.id)
    await click('integration-save')
    await wait('integration-decline-0')
    assert.equal(desk.command('inspect').attempts, 0)
    await click('integration-decline-0')
    await wait('integration-decline-confirm-0')
    desk.command('correct')
    const revised = desk.command('approve')
    assert.equal(revised.ticket.request.id, first.ticket.request.id)
    await click('integration-sync-refundDesk')
    await wait('integration-action-0', '"cents": ' + revised.ticket.request.cents)
    await wait('integration-decline-confirm-0', undefined, false)
    await click('integration-decline-0')
    await click('integration-decline-confirm-0')
    await click('integration-sync-refundDesk')
    // Keep details open across subsequent runs. A new result must replace the old checkpoint.
    await click('integration-inspect-refundDesk')
    await wait('integration-run-refundDesk', 'actions.status.refund (declined)')
    assert.equal(desk.command('inspect').attempts, 0)
    desk.command('apply')
    const second = desk.command('approve')
    await click('integration-sync-refundDesk')
    await wait('integration-action-0', second.ticket.request.id)
    await control.command('scrollIntoView', scoped(selector('integration-confirm-0')), {
      visible: true,
      timeoutMs: 3000,
    })
    desk.command('drop')
    await click('integration-confirm-0')
    await control.command(
      'waitFor',
      scoped(selector('integration-program-refundDesk')) + ' [role="alert"]',
      {
        visible: true,
        timeoutMs: 6000,
      }
    )
    const { receipt, attempts } = desk.command('inspect')
    assert.equal(attempts, 1)
    await control.command('scrollIntoView', scoped(selector('integration-inspect-refundDesk')), {
      visible: true,
      timeoutMs: 3000,
    })
    await wait('integration-checkpoint-refundDesk', receipt.event)
    await click('integration-sync-refundDesk')
    await wait('integration-run-refundDesk', 'actions.status.refund (pending)')
    await wait('integration-checkpoint-refundDesk', receipt.id)
    assert.match(
      await control.command('getText', scoped(selector('integration-inspect-refundDesk')), {
        visible: true,
      }),
      /待核对回执|Check receipt/
    )
    assert.equal(
      await control.command('getAttribute', scoped(selector('integration-inspect-refundDesk')), {
        value: 'aria-expanded',
      }),
      'true'
    )
    await wait('integration-confirm-0', undefined, false)
    assert.equal(desk.command('inspect').attempts, 1)
    await click('integration-inspect-refundDesk')
    await click('integration-access-refundDesk')
    await click('integration-remove-refundDesk')
    await click('integration-remove-confirm-refundDesk')
    await wait('integration-program-refundDesk', undefined, false)
  } finally {
    await service.close()
    await rm(directory, { recursive: true, force: true })
  }
}

// Reuse the demo's HttpOnly login from the crawler and the same CI checkpoint.
async function verifyBrowserPost(control, scoped, click, demo) {
  const definition = {
    version: 1,
    id: 'deviceLabel',
    name: 'Device label',
    sdk: true,
    sources: [{ kind: 'browser', id: 'desk', access: 'site', url: demo.url + '/sample/desk' }],
    actions: [
      {
        id: 'label',
        kind: 'browserPost',
        sourceId: 'desk',
        path: '/sample/labels',
        encoding: 'form',
        review: 'required',
        account: { selector: '#operator', fromBinding: 'operator' },
        fields: { tags: { type: 'string', array: 'brackets', required: true } },
        resultFields: ['receipt', 'tags.length'],
      },
    ],
    program: `async ({actions,state}) => {
      const result = await actions.result('label','EQ-14')
      if (result.status === 'sent') state.set('receipt', result.fields)
      else actions.propose('label','EQ-14',{tags:['A&B','C +']})
    }`,
  }
  const wait = (id, text, visible = true) =>
    control.command('waitFor', scoped(selector(id)), { visible, text, timeoutMs: 8000 })
  await control.command('selectFile', scoped(selector('integration-file')), {
    filename: 'label.json',
    mimeType: 'application/json',
    value: Buffer.from(JSON.stringify(definition)).toString('base64'),
  })
  await wait('integration-post-setting-operator')
  await control.command('fill', scoped(selector('integration-post-setting-operator')), {
    value: 'demo',
  })
  await click('integration-preview')
  await wait('integration-action-0', 'EQ-14')
  assert.equal(demo.labels.length, 0)
  await click('integration-save')
  await wait('integration-confirm-0')
  assert.equal(demo.labels.length, 0)
  await click('integration-confirm-0')
  await wait('integration-confirm-0', undefined, false)
  assert.deepEqual(demo.labels, ['tags%5B%5D=A%26B&tags%5B%5D=C+%2B'])
  await click('integration-sync-deviceLabel')
  await wait('integration-action-0', undefined, false)
  const inspect = 'integration-inspect-deviceLabel'
  if (
    (await control.command('getAttribute', scoped(selector(inspect)), {
      value: 'aria-expanded',
    })) !== 'true'
  )
    await click(inspect)
  await wait('integration-checkpoint-deviceLabel', 'label-1')
  const checkpoint = await control.command(
    'getText',
    scoped(selector('integration-checkpoint-deviceLabel')),
    { visible: true }
  )
  assert.doesNotMatch(checkpoint, /not requested/)
  assert.match(checkpoint, /"tags\.length":\s*2\b/)
  assert.doesNotMatch(checkpoint, /A&B|C \+/)
  assert.equal(demo.labels.length, 1)
  await click('integration-access-deviceLabel')
  await click('integration-remove-deviceLabel')
  await click('integration-remove-confirm-deviceLabel')
  await wait('integration-program-deviceLabel', undefined, false)
}

async function verifyBrowserSignInEntry(control, scoped, click, demo) {
  const definition = {
    version: 1,
    id: 'signIn',
    name: 'Sign-in required',
    sources: [{ id: 'desk', kind: 'browser', url: demo.url + '/sample/desk', access: 'site' }],
    issues: true,
    program: "async ({browser}) => { await browser('desk').text('body'); return {issues:[]} }",
  }
  await control.command('selectFile', scoped(selector('integration-file')), {
    filename: 'sign-in.json',
    mimeType: 'application/json',
    value: Buffer.from(JSON.stringify(definition)).toString('base64'),
  })
  const steps = scoped(selector('integration-browser-steps'))
  const panel = selector('collaboration-embedded-browser-panel')
  await click('integration-preview')
  await control.command('waitFor', steps, {
    text: 'browserBlocked',
    visible: true,
    timeoutMs: 8000,
  })
  await control.command('waitFor', panel, { visible: false, timeoutMs: 3000 })
  await click('integration-open-source-desk')
  const address = panel + ' ' + selector('workspace-browser-url-input')
  await control.command('waitFor', address, { visible: true, timeoutMs: 5000 })
  await waitForValue(
    () => control.command('getValue', address),
    url => url === demo.url + '/sign-in',
    'The declared source should reach the sign-in page in the collaboration browser',
    5000
  )
  await click('collaboration-embedded-browser-close')
  await control.command('waitFor', panel, { visible: false, timeoutMs: 3000 })
  await control.command('waitFor', steps, {
    text: 'browserBlocked',
    visible: true,
    timeoutMs: 3000,
  })
  await click('integration-cancel')
}

// Exercise a real login cookie, live JSON requests and dynamic non-table content.
// Preview must leave the project empty for the existing board assertion.
async function verifyBrowserCrawler(control, scoped, click) {
  const demo = await startBrowserDemo(0)
  try {
    await verifyBrowserSignInEntry(control, scoped, click, demo)
    const program = {
      version: 1,
      id: 'catalog',
      name: 'Catalog',
      sources: [{ id: 'site', kind: 'browser', url: demo.url + '/visit', access: 'interact' }],
      issues: true,
      program: `async ({browser,project}) => {
        const page = browser('site')
        await page.watch('/sample/list')
        await page.goto('/sample/cards')
        const first = JSON.parse((await page.response()).body)
        await page.waitFor({ text: first.items[0].id })
        await page.watch('/sample/list')
        const { controls } = await page.inspect()
        await page.click(controls.find(item => item.name === '下一页'))
        const next = JSON.parse((await page.response()).body)
        await page.waitFor({ text: next.items[0].id })
        const cards = await page.queryAll('article', ['h2'])
        return { issues: cards.map(card => ({
          key: card.attributes['data-id'], title: card.children.h2[0].text,
          description: '', status: project.statuses[0]
        })) }
      }`,
    }
    await control.command('selectFile', scoped(selector('integration-file')), {
      filename: 'crawler.json',
      mimeType: 'application/json',
      value: Buffer.from(JSON.stringify(program)).toString('base64'),
    })
    await click('integration-preview')
    await control.command('waitFor', scoped(selector('integration-item-0')), {
      visible: true,
      text: '户外补光灯',
      timeoutMs: 8000,
    })
    await click('integration-cancel')
    await verifyBrowserPost(control, scoped, click, demo)
  } finally {
    await demo.close()
  }
}
