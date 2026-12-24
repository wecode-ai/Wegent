// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { execFile } from 'node:child_process'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import JSZip from 'jszip'
import type { WorkbenchState } from '@wegent/collaboration/project-workbench'
import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { REGULAR_USER } from '../../config/test-users'
import { createApiClient } from '../../utils/api-client'
import { waitForIssueDrawerToSettle, webApi } from '../../utils/collaboration-test-support'
import { projectTest } from '../../utils/collaboration-project-fixture'

async function scaffoldApp(testInfo: TestInfo) {
  const name = `web-app-${crypto.randomUUID()}`
  const source = testInfo.outputPath(name)
  const scaffold = resolve(__dirname, '../../../../packages/smart-app-sdk/scaffold.mjs')
  await promisify(execFile)(process.execPath, [scaffold, source], { timeout: 5000 })
  const manifest = JSON.parse(await readFile(resolve(source, 'project-app.json'), 'utf8'))
  const files: Record<string, string> = {}
  for (const filename of await readdir(resolve(source, 'dist'))) {
    files['dist/' + filename] = await readFile(resolve(source, 'dist', filename), 'base64')
  }
  return { name, source, manifest, files }
}

async function projectAction<T>(
  page: Page,
  endpoint: string,
  control: string,
  action: string
): Promise<T> {
  const saved = page.waitForResponse(
    response =>
      new URL(response.url()).pathname === endpoint &&
      response.request().method() === 'POST' &&
      response.request().postDataJSON().action === action,
    { timeout: 8000 }
  )
  await page.getByTestId(control).click({ timeout: 5000 })
  const response = await saved
  expect(response.ok(), 'Project workbench ' + action + ' returned HTTP ' + response.status()).toBe(
    true
  )
  return response.json()
}

async function importWorkbench(page: Page, projectId: string, testInfo: TestInfo) {
  const endpoint = '/api/v1/cloud-projects/' + projectId + '/workbenches'
  const click = (id: string) => page.getByTestId(id).click({ timeout: 5000 })
  await click('workbench-add')
  await click('workbench-add-ai')
  await expect(page.getByTestId('workbench-open-wework')).toHaveAttribute(
    'href',
    'wework://boards/' + projectId
  )
  await expect(page.getByTestId('workbench-download-wework')).toBeVisible()
  await expect(page.getByTestId('workbench-create-prompt')).toHaveCount(0)
  await click('workbench-close')
  await click('workbench-add-import')
  const { name, source } = await scaffoldApp(testInfo)
  await writeFile(
    resolve(source, 'dist/index.html'),
    '<button disabled data-testid="reveal-project">Show project</button><output></output><script type="module" src="./main.js"></script>'
  )
  await writeFile(
    resolve(source, 'dist/main.js'),
    `import { wegent } from './wegent.js'
    const app = await wegent.ready()
    const button = document.querySelector('button')
    button.addEventListener('click', () => {
      document.querySelector('output').textContent = app.context.project.name
    })
    button.disabled = false`
  )
  await page.getByTestId('workbench-create-folder').setInputFiles(source, { timeout: 5000 })
  const input = page.getByTestId('workbench-create-name')
  await expect(input).toHaveValue(name)
  await input.fill('')
  await expect(page.getByTestId('workbench-create-publish')).toBeDisabled()
  await input.fill(name)
  await page.getByTestId('workbench-preview').click({ timeout: 5000 })
  const preview = page.getByTestId('workbench-preview-frame').contentFrame()
  await preview.getByTestId('reveal-project').click({ timeout: 8000 })
  await expect(preview.locator('output')).toHaveText(/\S+/)
  const release = await projectAction<{ id: string; appId: string }>(
    page,
    endpoint,
    'workbench-create-publish',
    'create'
  )
  const project = await webApi<{ name: string }>(page, '/api/v1/cloud-projects/' + projectId)
  const installed = await projectAction<{ id: string }>(page, endpoint, 'workbench-save', 'install')
  const frame = page.getByTestId('project-workbench-frame').contentFrame()
  await frame.getByTestId('reveal-project').click({ timeout: 8000 })
  await expect(frame.locator('output')).toHaveText(project.name)
  const state = await webApi<WorkbenchState>(page, endpoint + '?installedOnly=1')
  expect(state.installations).toMatchObject([
    {
      id: installed.id,
      approved: ['project.context'],
      release: { id: release.id, appId: release.appId, granted: true },
    },
  ])
  await webApi(page, '/api/v1/smart-apps/project-releases', {
    method: 'POST',
    body: { action: 'withdraw', appId: release.appId, releaseId: release.id },
  })
}

projectTest(
  'isolates an unavailable app link and preserves native project and Issue navigation',
  async ({ page, scheduledProject: { path, issueId } }, testInfo) => {
    await page.goto(`${path}?workbench=missing&loc=customer-1`)
    const host = page.getByTestId('project-workbench-host')
    await expect(host.getByTestId('workbench-return-native')).toBeVisible({ timeout: 8000 })
    await expect(host.getByTestId('collaboration-board')).toHaveCount(0)
    await host.getByTestId('workbench-return-native').click()
    await expect(page).toHaveURL(`${path}?view=board`)
    await expect(host.getByTestId('collaboration-board')).toBeVisible({ timeout: 8000 })
    const originalViewport = page.viewportSize()!
    await page.setViewportSize({ width: 1195, height: 841 })
    const views = host.getByTestId('project-shell-view-navigation')
    await expect(views.getByRole('tab', { selected: true })).toBeVisible({ timeout: 3000 })
    const header = host.getByTestId('cloud-project-header')
    await expect(header.getByTestId('project-workbench-switcher')).toBeVisible()
    await expect
      .poll(
        async () => {
          const [top, navigation] = await Promise.all([header.boundingBox(), views.boundingBox()])
          return !!top && !!navigation && navigation.y >= top.y + top.height - 1
        },
        { timeout: 3000, message: 'Project views occupy a row below the header' }
      )
      .toBe(true)
    await page.setViewportSize({ width: 960, height: 760 })
    const sidebar = page.getByTestId('collaboration-context-sidebar')
    await expect(sidebar).toBeVisible({ timeout: 3000 })
    await expect(views).toBeVisible()
    await page.setViewportSize({ width: 767, height: 760 })
    await expect(sidebar).toBeHidden({ timeout: 3000 })
    await page.setViewportSize(originalViewport)
    await page.goBack()
    await expect(host.getByTestId('workbench-return-native')).toBeVisible({ timeout: 5000 })
    await page.goto(`${path}?view=manage&section=workbenches`)
    await expect(page.getByTestId('project-workbench-settings')).toBeVisible({ timeout: 8000 })
    await test.step('Continue in Wework, then import, preview, publish and open a custom workbench', () =>
      importWorkbench(page, path.split('/').at(-1)!, testInfo))
    await page.goto(`${path}/issues/${issueId}?workbench=missing`)
    await waitForIssueDrawerToSettle(page)
    await expect(host).toHaveCount(0)
  }
)

projectTest(
  'publishes a project app, grants access and loads its default in an isolated SDK session',
  async ({ page, scheduledProject: { path } }, testInfo) => {
    const projectId = path.split('/').at(-1)!
    const endpoint = `/api/v1/cloud-projects/${projectId}/workbenches`
    const { name, manifest, files } = await scaffoldApp(testInfo)
    await page.goto(`${path}?view=board`)
    const project = await webApi<{ name: string }>(page, `/api/v1/cloud-projects/${projectId}`)
    const click = (id: string) => page.getByTestId(id).click({ timeout: 5000 })
    const author = '/api/v1/smart-apps/project-releases'
    const { id } = await webApi<{ id: string }>(page, author, {
      method: 'POST',
      body: { action: 'publish', name, manifest, files },
    })
    await click('project-workbench-switcher')
    await click('project-workbench-manage')
    await expect(page.getByTestId('project-workbench-settings')).toBeVisible()
    await expect(page.getByTestId('workbench-upload')).toHaveCount(0)
    const catalog = async (trigger: string): Promise<WorkbenchState> => {
      const read = page.waitForResponse(
        response => {
          const url = new URL(response.url())
          return (
            response.request().method() === 'GET' &&
            url.pathname === endpoint &&
            url.searchParams.get('catalogOnly') === '1'
          )
        },
        { timeout: 8000 }
      )
      await click(trigger)
      const response = await read
      expect(response.ok(), 'Read add-workbench catalog').toBe(true)
      return response.json()
    }
    let projectApps = await catalog('workbench-add')
    while (!projectApps.catalog.some(item => item.id === id)) {
      expect(projectApps.nextCatalogCursor, 'Find the release in the project catalog').toBeTruthy()
      projectApps = await catalog('workbench-catalog-next')
    }
    const release = projectApps.catalog.find(item => item.id === id)!
    expect(release).toMatchObject({ name, owned: true, granted: false })
    const targetProjectId = projectApps.invitationRef
    expect(targetProjectId).toBeTruthy()
    const installId = 'workbench-install-' + id
    await expect(page.getByTestId(installId)).toBeDisabled()
    await expect(page.getByTestId('workbench-withdraw-' + id)).toHaveCount(0)
    await expect(page.getByTestId('workbench-invitation')).toBeVisible()
    await webApi(page, author, {
      method: 'POST',
      body: { action: 'grant', appId: release.appId, targetProjectId },
    })
    await click('workbench-refresh')
    await click(installId)
    const saved = await projectAction<{ ok: boolean; id: string }>(
      page,
      endpoint,
      'workbench-save',
      'install'
    )
    expect(saved.ok).toBe(true)
    const installed = await webApi<WorkbenchState>(page, endpoint + '?installedOnly=1')
    const instance = installed.installations.find(item => item.release.id === release.id)!
    expect(instance).toMatchObject({ id: saved.id, enabled: true, approved: ['project.context'] })
    await click('workbench-more-' + instance.id)
    const defaults = await projectAction<WorkbenchState>(
      page,
      endpoint,
      `workbench-default-${instance.id}`,
      'default'
    )
    expect(defaults.defaultInstallationId).toBe(instance.id)

    await page.goto(path)
    const frame = page.getByTestId('project-workbench-frame')
    await expect(frame).toHaveAttribute('data-status', 'active', { timeout: 8000 })
    await expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
    await expect(frame).toHaveAttribute('src', /^data:text\/html[;,]/)
    expect(new URL((await frame.getAttribute('src'))!).origin).toBe('null')
    const heading = frame.contentFrame().getByTestId('project-name')
    await expect(heading).toHaveText(project.name, { timeout: 5000 })
    expect(
      await heading.evaluate(() => {
        try {
          void window.localStorage
          return false
        } catch (error) {
          return (
            window.origin === 'null' &&
            error instanceof DOMException &&
            error.name === 'SecurityError'
          )
        }
      })
    ).toBe(true)
    await expect(page.getByTestId('collaboration-board')).toHaveCount(0)
    await click('project-workbench-switcher')
    await click('project-workbench-switcher-option-native')
    await expect(page).toHaveURL(`${path}?view=board`)
    await expect(page.getByTestId('collaboration-board')).toBeVisible({ timeout: 8000 })
    await expect(frame).toHaveCount(0)
    await page.goBack()
    await expect(heading).toHaveText(project.name, { timeout: 8000 })

    // Only revoke and withdraw the release created for this disposable project.
    await webApi(page, author, {
      method: 'POST',
      body: { action: 'revoke', appId: release.appId, targetProjectId },
    })
    const revoked = await webApi<WorkbenchState>(page, endpoint)
    expect(revoked.defaultInstallationId).toBeNull()
    await page.reload()
    await expect(page.getByTestId('collaboration-board')).toBeVisible({ timeout: 8000 })
    await expect(frame).toHaveCount(0)
    await webApi(page, author, {
      method: 'POST',
      body: { action: 'withdraw', appId: release.appId, releaseId: release.id },
    })
  }
)

test('an author can publish and withdraw a Web release without a project', async ({
  page,
}, testInfo) => {
  const { source, manifest, files, name } = await scaffoldApp(testInfo)
  const endpoint = '/api/v1/smart-apps/project-releases'
  const waitForMutation = (action: string) =>
    page.waitForResponse(
      response =>
        new URL(response.url()).pathname === endpoint &&
        response.request().method() === 'POST' &&
        response.request().postDataJSON().action === action,
      { timeout: 8000 }
    )
  const waitForPage = () =>
    page.waitForResponse(
      response =>
        new URL(response.url()).pathname === endpoint && response.request().method() === 'GET',
      { timeout: 8000 }
    )
  await page.goto('/resource-library?type=workbench')
  const publisher = page.getByTestId('workbench-publisher')
  await expect(publisher.getByTestId('publisher-app')).toBeVisible({ timeout: 8000 })
  await expect(publisher.getByTestId('workbench-upload')).toBeEnabled()
  await publisher.getByTestId('workbench-upload').setInputFiles(source, { timeout: 5000 })
  await expect(publisher.getByTestId('workbench-name')).toHaveValue(name)
  const archive = new JSZip()
  const zipName = name + '-zip'
  archive.file('project-app.json', JSON.stringify({ ...manifest, name: zipName }))
  for (const [path, data] of Object.entries(files)) archive.file(path, data, { base64: true })
  await publisher.getByTestId('workbench-upload-zip').setInputFiles(
    {
      name: zipName + '.zip',
      mimeType: 'application/zip',
      buffer: await archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
    },
    { timeout: 5000 }
  )
  await expect(publisher.getByTestId('workbench-name')).toHaveValue(zipName)
  const published = waitForMutation('publish')
  const refreshed = waitForPage()
  await publisher.getByTestId('workbench-publish').click({ timeout: 5000 })
  const response = await published
  expect(response.ok(), 'Publishing without project membership').toBe(true)
  const { id } = (await response.json()) as { id: string }
  let listing = await refreshed
  while (true) {
    expect(listing.ok(), 'Read owned Smart Apps').toBe(true)
    const result = (await listing.json()) as {
      items: { release?: { id: string } | null }[]
      nextCursor?: string
    }
    if (result.items.some(item => item.release?.id === id)) break
    expect(result.nextCursor, 'Find the new release in the publisher catalog').toBeTruthy()
    const next = waitForPage()
    await publisher.getByTestId('publisher-next').click({ timeout: 5000 })
    listing = await next
  }
  await publisher.getByTestId(`workbench-distribute-${id}`).click({ timeout: 5000 })
  await expect(publisher.getByTestId('workbench-grant-target')).toBeVisible()
  await publisher.getByTestId(`workbench-withdraw-${id}`).click({ timeout: 5000 })
  const withdrawn = waitForMutation('withdraw')
  await page.getByTestId('confirmation-request-confirm').click({ timeout: 5000 })
  expect((await withdrawn).ok(), 'Withdraw the temporary release').toBe(true)
  await expect(publisher.getByTestId(`workbench-withdraw-${id}`)).toHaveCount(0)
})

projectTest(
  'uses backend sources without a device and blocks private network previews',
  async ({ page, scheduledProject: { path } }) => {
    const endpoint = `/api/v1/cloud-projects/${path.split('/').at(-1)}/data-sources`
    const action = (name: string) =>
      page.waitForResponse(
        response =>
          new URL(response.url()).pathname === endpoint &&
          response.request().method() === 'POST' &&
          response.request().postDataJSON().action === name,
        { timeout: 8000 }
      )
    const listed = action('list')
    await page.goto(`${path}?view=manage&section=data-sources`)
    expect((await listed).ok()).toBe(true)
    await page.getByTestId('sources-add').click()
    await expect(page.getByTestId('source-import')).not.toBeChecked()
    await page.getByTestId('source-import').click()
    await expect(page.getByTestId('source-import')).toBeChecked()
    await page.getByTestId('source-name').fill('Review')
    await page.getByTestId('source-url').fill('https://127.0.0.1/blocked')
    const preview = action('preview')
    await page.getByTestId('source-preview').click()
    expect((await preview).status()).toBe(422)
    await expect(page.getByTestId('project-data-sources').getByRole('alert')).toBeVisible()
    await expect(page.getByTestId('source-save')).toHaveCount(0)
    await page.getByTestId('collaboration-project-settings-connections').click({ timeout: 5000 })
    await expect(page.getByTestId('project-connections-empty')).toBeVisible({ timeout: 5000 })
    await page.getByTestId('project-connection-add').click({ timeout: 5000 })
    await expect(page.getByTestId('connection-device')).toBeVisible({ timeout: 5000 })
    await expect(page.getByTestId('connection-grant')).toBeDisabled()
    await page.getByTestId('connection-cancel').click({ timeout: 5000 })
    await expect(page.getByTestId('project-connection-editor')).toHaveCount(0)
  }
)

projectTest(
  'routes imported issues through an existing project rule and replays only the repaired record',
  async ({ page, request, scheduledProject: { path } }) => {
    const project = '/api/v1/cloud-projects/' + path.split('/').at(-1)
    const endpoint = project + '/data-sources'
    const post = <T>(body: unknown) => webApi<T>(page, endpoint, { method: 'POST', body })
    await page.goto(path + '?view=manage')
    await page.getByTestId('collaboration-project-settings-automatic-processing').click()
    await page.getByTestId('automatic-processing-create').click()
    await expect(page.getByTestId('automatic-processing-trigger-created')).toBeChecked()
    const saved = page.waitForResponse(
      r =>
        r.request().method() === 'POST' && new URL(r.url()).pathname === project + '/automations',
      { timeout: 8000 }
    )
    await page.getByTestId('automatic-processing-save').click()
    const response = await saved
    expect(response.ok(), 'Create the project rule').toBe(true)
    const rule = (await response.json()) as { id: string }
    await expect(page.getByTestId('automatic-processing-rule-' + rule.id)).toBeVisible()
    await page.getByTestId('collaboration-project-settings-data-sources').click()
    await page.getByTestId('sources-add').click()
    await page.getByTestId('source-name').fill('Incoming tickets')
    await page.getByTestId('source-method').click()
    await page.getByTestId('source-method-option-PUSH').click()
    await page.getByTestId('source-rule-choose').click()
    await page.getByTestId('source-rule').click()
    await page.getByTestId('source-rule-option-' + rule.id).click()
    const payload = [{ id: 'one', title: 'Ready' }, { id: 'two' }]
    await page.getByTestId('source-body').fill(JSON.stringify(payload))
    const preview = await projectAction<{ count: number; rejected: number }>(
      page,
      endpoint,
      'source-preview',
      'preview'
    )
    expect(preview).toMatchObject({ count: 1, rejected: 1 })
    const { id } = await projectAction<{ id: string }>(page, endpoint, 'source-save', 'save')
    const source = await post<{ config: { automationRuleId: string } }>({ action: 'get', id })
    expect(source.config.automationRuleId).toBe(rule.id)
    const member = createApiClient(request)
    expect((await member.login(REGULAR_USER.username, REGULAR_USER.password, 1)).status).toBe(200)
    expect((await member.post(endpoint, { action: 'deliver', id, payload })).status).toBe(403)
    type RecordLink = { issueId: string; version: number }
    const lookup = async (key: string) =>
      (await post<{ record: RecordLink | null }>({ action: 'lookup', id, key })).record
    const linked = async (key: string) => {
      await expect
        .poll(async () => (await lookup(key))?.issueId, {
          message: 'Automatic issue creation for ' + key,
          timeout: 10000,
        })
        .toBeTruthy()
      return (await lookup(key))!
    }
    expect(await lookup('one')).toBeNull()
    await post({ action: 'deliver', id, payload })
    const first = await linked('one')
    await expect
      .poll(
        async () => {
          const rules = await webApi<Array<{ id: string; lastRunStatus: string | null }>>(
            page,
            project + '/automations'
          )
          return rules.find(candidate => candidate.id === rule.id)?.lastRunStatus
        },
        {
          message:
            'The existing project rule should complete its assignment for the imported issue',
          timeout: 10000,
        }
      )
      .toBe('succeeded')
    const { items: failed } = await post<{ items: { id: string }[] }>({ action: 'failures', id })
    expect(failed).toHaveLength(1)
    const failure = failed[0].id
    const detail = await post<{ row: { key: string }; revision: number }>({
      action: 'failure',
      id,
      failure,
    })
    await post({
      action: 'retry',
      id,
      failure,
      revision: detail.revision,
      row: { ...detail.row, title: 'Fixed' },
    })
    const second = await linked('two')
    expect(second.issueId).not.toBe(first.issueId)
    await post({ action: 'deliver', id, payload })
    expect((await lookup('one'))?.issueId).toBe(first.issueId)
    expect((await lookup('two'))?.issueId).toBe(second.issueId)
    expect((await post<{ items: unknown[] }>({ action: 'failures', id })).items).toEqual([])
    await page.goto(path + '/issues/' + second.issueId)
    await waitForIssueDrawerToSettle(page)
  }
)
