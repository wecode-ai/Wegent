import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_STEP_TIMEOUT_MS, fetchJson, resultDir } from './shared.mjs'
import {
  deletePersonalPluginListing,
  uploadPersonalVersionFixture,
} from './plugin-personal-uninstall-flow.mjs'
import { createZipFixture } from './zip-fixtures.mjs'
import { accountPlugin, openPlugin, pluginApi, testId } from './plugin-regression-fixture.mjs'
import { refreshPluginInventory } from './plugin-inventory-state.mjs'

export async function personalPluginRequest(cloud, path, method = 'GET', body) {
  try {
    return await fetchJson(`${cloud.backendUrl}/api${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cloud.authToken}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(DEFAULT_STEP_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(`Personal plugin fixture ${method} ${path} failed`, { cause: error })
  }
}

export function personalManifest(manifestName, version, displayName) {
  return JSON.stringify({
    name: manifestName,
    version,
    description: 'Verifies explicit personal plugin version submission',
    author: { name: 'Wework Desktop E2E' },
    skills: './skills/',
    interface: {
      displayName,
      shortDescription: 'Submit an updated personal plugin release',
      longDescription: 'Verifies explicit version submission and preserves the shared audience.',
      developerName: 'Wework Desktop E2E',
      category: 'Developer Tools',
      capabilities: ['Skills'],
      defaultPrompt: 'Check the personal plugin release.',
    },
  })
}

async function singleSkillArchive(slug, version) {
  const root = join(resultDir, slug)
  const archivePath = join(root, `${slug}-${version}.zip`)
  await mkdir(root, { recursive: true })
  await createZipFixture(archivePath, {
    '.codex-plugin/plugin.json': personalManifest(slug, version, slug),
    [`skills/${slug}/SKILL.md`]: `---\nname: ${slug}\ndescription: Verify personal plugin installation.\n---\n`,
  })
  return archivePath
}

export async function preparePersonalDraft(cloud, slug, targets = [], version = '1.0.0') {
  const archivePath = await singleSkillArchive(slug, version)
  const request = (...args) => personalPluginRequest(cloud, ...args)
  const initialized = await uploadPersonalVersionFixture({
    request,
    backendUrl: cloud.backendUrl,
    packageBytes: await readFile(archivePath),
    version,
    pluginSlug: slug,
    targets,
  })
  return { request, initialized }
}

export async function importPersonalArchive(
  control,
  root,
  archivePath,
  version,
  displayName,
  overwrite = false
) {
  const preview = JSON.parse(
    await control.command('previewPluginImport', 'body', {
      value: JSON.stringify({
        archivePath,
        marketplacePath: join(root, 'wework-personal'),
      }),
    })
  )
  await writeFile(
    join(root, overwrite ? `import-preview-${version}.json` : 'import-preview.json'),
    `${JSON.stringify(preview, null, 2)}\n`
  )
  assert.equal(
    preview.valid,
    true,
    `Personal source import failed validation: ${JSON.stringify(preview.issues)}`
  )
  const imported = JSON.parse(
    await control.command('importPluginPackage', 'body', {
      value: JSON.stringify({ preview, overwrite }),
    })
  )
  assert.equal(imported.version, version)
  assert.equal(imported.displayName, displayName)
  return archivePath
}

async function selectShareTarget(control, name, type, id) {
  await control.command('waitFor', testId('plugin-share-search'))
  await control.command('fill', testId('plugin-share-search'), { value: name })
  await control.command('clickWhenEnabled', testId(`plugin-share-${type}-${id}`))
  await control.command('waitFor', testId(`plugin-share-target-remove-${type}-${id}`))
}

async function openLocalSource(control, slug, version, overwrite = false) {
  const archive = await singleSkillArchive(slug, version)
  await importPersonalArchive(control, join(resultDir, slug), archive, version, slug, overwrite)
  await openPlugin(control, { slug })
  await refreshPluginInventory(control)
  await control.command(
    'clickWhenEnabled',
    `[data-testid^="plugin-marketplace-row-"] > button[aria-label*="${slug}"]`
  )
}

export async function verifySingleSkillSharing({
  cloud,
  control,
  apiProxy,
  recipient,
  recipientCloud,
}) {
  const slug = 'one-skill-sharing-e2e'
  // Leave the previous plugin submission unfinished. The new local package infers "skill".
  const { request, initialized } = await preparePersonalDraft(cloud, slug, [], '0.9.0')
  const path = `/plugins/marketplace/${initialized.pluginId}`
  const group = await request('/groups', 'POST', { name: 'plugin-readers-e2e' })
  await request(`/groups/${group.name}/members`, 'POST', {
    user_id: recipient.id,
    role: 'Maintainer',
  })
  const submissions = []
  apiProxy.jsonRule = {
    matches: entry => entry.method === 'POST' && entry.path === '/api/plugins/submissions/init',
    select({ slug: name, version, listingType, reuseExistingListingType }) {
      if (name === slug && version === '1.0.0')
        submissions.push({ listingType, reuseExistingListingType })
      return null
    },
  }
  await openLocalSource(control, slug, '1.0.0')
  const share = async () => {
    await control.command('clickWhenEnabled', 'button[data-testid^="plugin-detail-share-"]')
    await control.command('clickWhenEnabled', testId('plugin-share-intent-continue'))
    await control.command('waitFor', testId('plugin-share-dialog'))
  }
  const member = `user-${recipient.id}`
  const department = `namespace-${group.id}`
  const save = async expected => {
    await control.command('clickWhenEnabled', testId('plugin-share-save-scope'))
    await control.command('waitFor', testId('plugin-share-dialog'), { visible: false })
    const access = await request(`${path}/access`)
    assert.deepEqual(access.targets.map(t => `${t.entityType}-${t.entityId}`).sort(), expected)
  }
  await share()
  await selectShareTarget(control, recipient.user_name, 'user', recipient.id)
  await save([member])
  apiProxy.jsonRule = null
  assert.deepEqual(submissions, [{ listingType: 'skill', reuseExistingListingType: true }])
  const published = await pluginApi(recipientCloud, path)
  assert.equal(published.listingType, 'plugin')
  assert.equal(published.version, '1.0.0')
  await pluginApi(recipientCloud, `${path}/install`, 'POST')
  const installed = await accountPlugin(recipientCloud, slug)
  assert.equal(installed.spec.pluginId, initialized.pluginId)

  await share()
  await selectShareTarget(control, group.name, 'namespace', group.id)
  await save([department, member])
  await share()
  await control.command('clickWhenEnabled', testId(`plugin-share-target-remove-${member}`))
  await save([department])
  assert.equal((await pluginApi(recipientCloud, path)).latestReleaseId, published.latestReleaseId)
  assert.equal(
    (await accountPlugin(recipientCloud, slug)).metadata.labels.id,
    installed.metadata.labels.id
  )
  await share()
  await control.command('clickWhenEnabled', testId(`plugin-share-target-remove-${department}`))
  await save([])
  assert.equal(await accountPlugin(recipientCloud, slug), undefined)

  await control.command('clickWhenEnabled', 'button[data-testid^="plugin-detail-actions-"]')
  await control.command('clickWhenEnabled', '[role="menuitem"][data-testid^="plugin-detail-edit-"]')
  await control.command('waitFor', testId('plugin-create-prompt-input'))
  const location = new URL(JSON.parse(await control.command('snapshot', 'body')).location)
  assert.ok(location.pathname.endsWith('/plugins/create'), location.pathname)
  assert.equal(location.searchParams.get('edit'), slug)
  await control.command('navigate', 'body', { value: '/' })

  // Another device deletes the listing while this local source still links to it.
  await deletePersonalPluginListing(request, initialized.pluginId)
  await openLocalSource(control, slug, '1.1.0', true)
  const start = apiProxy.requests.length
  await share()
  assert.ok(
    apiProxy.requests
      .slice(start)
      .some(
        entry =>
          entry.method === 'GET' && entry.path === `/api${path}/access` && entry.status === 409
      ),
    'Expected the stale cloud link to reach the access prefetch'
  )
  await selectShareTarget(control, recipient.user_name, 'user', recipient.id)
  await save([member])
  assert.equal((await pluginApi(recipientCloud, path)).version, '1.1.0')
  await control.command('navigate', 'body', { value: '/' })

  // Another device completes a private release after the local-only dialog opens.
  const lateSlug = 'late-personal-share-e2e'
  const { initialized: draft } = await preparePersonalDraft(cloud, lateSlug)
  await openLocalSource(control, lateSlug, '1.1.0')
  await control.command('clickWhenEnabled', 'button[data-testid^="plugin-detail-share-"]')
  await control.command('waitFor', testId('plugin-share-intent-continue'))
  await request(`/plugins/submissions/${draft.submissionId}/complete`, 'POST')
  await control.command('clickWhenEnabled', testId('plugin-share-intent-continue'))
  await control.command('waitFor', testId('plugin-share-dialog'))
  const header = await control.command('getText', `${testId('plugin-share-dialog')} header p`)
  assert.equal(header.trim().split(' · ').at(-1), 'v1.0.0')
  await selectShareTarget(control, recipient.user_name, 'user', recipient.id)
  await control.command('clickWhenEnabled', testId('plugin-share-save-scope'))
  await control.command('waitFor', testId('plugin-share-dialog'), { visible: false })
  const received = await pluginApi(recipientCloud, `/plugins/marketplace/${draft.pluginId}`)
  assert.equal(received.version, '1.0.0')
  await control.command('navigate', 'body', { value: '/' })
}
