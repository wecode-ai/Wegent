// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { execFile, spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  expect,
  test as baseTest,
  type APIRequestContext,
  type Browser,
  type Page,
} from '@playwright/test'
import { buildStorageState, getJwtExpiryMs } from '../../utils/auth-state'
import {
  createIdeCertificate,
  type IdeCertificate,
  ideOrigin,
  ideResolver,
  startIdeProxy,
  webOrigin,
} from '../../utils/ide-proxy'
import {
  artifactApiUrl,
  artifactHeaders,
  startIdeDevice,
  stopOwnedProcess,
  type ArtifactDevice,
} from '../../utils/artifact-device-fixture'

const run = promisify(execFile)

// Headless Shell exited with SIGTRAP during both device and project restores.
// Run the same flow in full Chromium's headless mode.
const test = baseTest.extend<object, { ideTls: IdeCertificate }>({
  ideTls: [async ({}, use) => use(await createIdeCertificate()), { scope: 'worker' }],
})

test.use({
  channel: 'chromium',
  launchOptions: async ({ ideTls }, use) => {
    await use({
      args: [
        ideResolver,
        '--no-proxy-server',
        '--ignore-certificate-errors-spki-list=' + ideTls.pin,
      ],
    })
  },
})

async function codeServerBinary(root: string): Promise<string> {
  if (process.env.E2E_CODE_SERVER_BINARY || !process.env.CI) {
    return process.env.E2E_CODE_SERVER_BINARY || 'code-server'
  }

  // Match the real device image without rebuilding an image for this test.
  const dockerfile = await readFile(
    resolve(__dirname, '../../../../docker/device/Dockerfile'),
    'utf8'
  )
  const version = dockerfile.match(/^ARG CODE_SERVER_VERSION=(\d+\.\d+\.\d+)$/m)?.[1]
  if (!version) throw new Error('Could not read the device image code-server version')

  const archive = join(root, 'code-server.tar.gz')
  await run('curl', [
    '--fail',
    '--silent',
    '--show-error',
    '--location',
    '--retry',
    '2',
    '--max-time',
    '45',
    '--retry-max-time',
    '45',
    '--output',
    archive,
    `https://github.com/coder/code-server/releases/download/v${version}/code-server-${version}-linux-amd64.tar.gz`,
  ])
  await run('tar', ['-xzf', archive, '--strip-components=1', '-C', root])
  await unlink(archive)
  return join(root, 'bin', 'code-server')
}

test('opens a remote Executor IDE from the device card', async ({
  page,
  request,
  browser,
  ideTls,
}, testInfo) => {
  test.setTimeout(120_000)
  await page.addInitScript(() => localStorage.setItem('user_onboarding_completed', 'true'))
  await page.goto('/devices', { waitUntil: 'domcontentloaded' })
  const token = await page.evaluate(() => localStorage.getItem('auth_token'))
  if (!token) throw new Error('The browser has no authenticated Wegent session')

  const root = await mkdtemp(join(tmpdir(), 'wegent-code-server-e2e-'))
  const binary = await codeServerBinary(root).catch(async error => {
    await rm(root, { recursive: true })
    throw error
  })
  const port = 18080
  const password = crypto.randomUUID()
  const log = createWriteStream(testInfo.outputPath('code-server.log'))
  const server = spawn(
    binary,
    [
      '--bind-addr',
      `127.0.0.1:${port}`,
      '--auth',
      'password',
      '--config',
      join(root, 'config.yaml'),
      '--disable-telemetry',
      '--disable-update-check',
      '--user-data-dir',
      join(root, 'data'),
      '--extensions-dir',
      join(root, 'extensions'),
    ],
    {
      detached: true,
      env: { ...process.env, PASSWORD: password },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  )
  server.stdout.pipe(log, { end: false })
  server.stderr.pipe(log, { end: false })
  const closed = new Promise<void>(resolve => server.once('close', resolve))
  let launchError: Error | undefined
  server.once('error', error => {
    launchError = error
  })
  let device: ArtifactDevice | undefined
  try {
    await expect
      .poll(
        async () => {
          if (launchError) throw launchError
          if (server.exitCode !== null || server.signalCode !== null) {
            throw new Error('code-server exited before becoming ready. See code-server.log.')
          }
          const health = await request
            .get(`http://127.0.0.1:${port}/healthz`, { timeout: 1_000 })
            .catch(() => null)
          return health?.status()
        },
        { timeout: 15_000, message: 'code-server did not become ready' }
      )
      .toBe(200)

    device = await startIdeDevice(request, token, testInfo, {
      port,
      password,
      proxyOrigin: ideOrigin,
      webOrigin,
    })
    await page.goto(`/devices?deviceId=${encodeURIComponent(device.id)}`)
    await page.getByTestId(`device-menu-${device.recordId}`).click()
    const devicePath = `/api/devices/${device.id}/code-server`
    const [launch, ide] = await Promise.all([
      page.waitForResponse(
        r => new URL(r.url()).pathname === devicePath && r.request().method() === 'POST',
        { timeout: 15000 }
      ),
      page.waitForEvent('popup'),
      page.getByTestId(`device-menu-open-ide-${device.id}`).click(),
    ])
    await expect(ide).toHaveURL(url => url.pathname.startsWith('/s/code-'))
    await expect(ide.locator('.monaco-workbench')).toBeVisible({ timeout: 30_000 })
    await ide.close()
    const { url, path } = await launch.json()
    await verifyBookmarks(browser, request, ideTls, device.id, token, new URL(url), path)
  } finally {
    try {
      await device?.close()
    } finally {
      await stopOwnedProcess(server, closed)
      log.end()
      await rm(root, { recursive: true })
    }
  }
})

async function verifyBookmarks(
  browser: Browser,
  request: APIRequestContext,
  tls: IdeCertificate,
  device: string,
  token: string,
  gateway: URL,
  folder: string
) {
  expect(folder).toBeTruthy()
  const headers = artifactHeaders(token)
  const projects = artifactApiUrl + '/api/projects'
  const created = await request.post(projects, {
    headers,
    data: {
      name: 'ide-' + crypto.randomUUID(),
      client_origin: 'wework',
      config: {
        mode: 'workspace',
        execution: { targetType: 'local', deviceId: device },
        workspace: { source: 'local_path', localPath: folder },
      },
    },
  })
  expect(created.ok(), 'Create the project bound to this Executor').toBe(true)
  const { id } = await created.json()
  expect(Number.isSafeInteger(id)).toBe(true)
  try {
    const edge = await startIdeProxy(tls, device, gateway)
    try {
      const context = await browser.newContext({
        storageState: buildStorageState(webOrigin, token, getJwtExpiryMs(token)),
      })
      try {
        const page = await context.newPage()
        const base = `${ideOrigin}/${device}/ide/`
        const bookmark = base + '?' + new URLSearchParams({ folder })
        await restoreBookmark(page, device, folder, 0)
        await restoreBookmark(page, device, folder, id)
        expect(edge.launches).toBe(2)
        await context.clearCookies({ name: 'wegent_ide_0' })
        edge.rejectCookies()
        const diagnostics = observeIdeRecovery(page)
        try {
          // The first commit opens the recovery page. Only the gateway's return navigation
          // after cookie verification can render the retry action.
          await Promise.all([
            page.waitForURL(
              url =>
                url.origin === webOrigin &&
                url.pathname === '/ide/authorize' &&
                url.searchParams.get('device') === device &&
                url.searchParams.get('failed') === '1',
              { waitUntil: 'domcontentloaded', timeout: 10000 }
            ),
            page.goto(bookmark, { waitUntil: 'commit' }),
          ])
          await expect(page.getByTestId('retry-ide-authorization')).toBeVisible({ timeout: 5000 })
          expect(new URL(page.url()).searchParams.get('failed')).toBe('1')
          expect((await context.cookies(base)).some(c => c.name === 'wegent_ide_0')).toBe(false)
          expect(edge.launches, 'Cookie rejection must stop after one recovery attempt').toBe(3)
        } catch (error) {
          await diagnostics(edge.launches)
          throw error
        }
      } finally {
        await context.close()
      }
    } finally {
      edge.close()
    }
  } finally {
    const removed = await request.delete(`${projects}/${id}?client_origin=wework`, { headers })
    expect(removed.ok(), 'Remove the temporary IDE project').toBe(true)
  }
}

async function restoreBookmark(page: Page, device: string, folder: string, project: number) {
  const base = `${ideOrigin}/${device}/ide/`
  const bookmark = base + '?' + new URLSearchParams({ folder })
  const path = project ? base + 'project/' + project + '/' : base
  const endpoint = project
    ? `/api/projects/${project}/code-server`
    : `/api/devices/${device}/code-server`
  const [response] = await Promise.all([
    page.waitForResponse(
      r => new URL(r.url()).pathname === endpoint && r.request().method() === 'POST',
      { timeout: 15000 }
    ),
    page
      .waitForEvent('websocket', {
        predicate: socket => socket.url().startsWith(path.replace('https:', 'wss:')),
        timeout: 25000,
      })
      .then(socket => socket.waitForEvent('framereceived', { timeout: 10000 })),
    page.goto(project ? path : bookmark, { waitUntil: 'commit' }),
  ])
  expect(response.status(), 'Backend must authorize the bookmark').toBe(200)
  if (project) expect(new URL(response.url()).searchParams.get('client_origin')).toBe('wework')
  else expect(response.request().postDataJSON()).toEqual({ path: folder })
  await expect(page, 'Redeem the launch and remove credentials').toHaveURL(
    url =>
      url.origin + url.pathname === path &&
      url.searchParams.get('folder') === folder &&
      !url.searchParams.has('token') &&
      !url.searchParams.has('__wegent_reauth'),
    { timeout: 15000 }
  )
  const cookie = (await page.context().cookies(path)).find(c => c.name === 'wegent_ide_' + project)
  expect(cookie?.path).toBe(new URL(path).pathname)
  expect(cookie?.secure && cookie.httpOnly).toBe(true)
  try {
    await expect(page.locator('.monaco-workbench')).toBeVisible({ timeout: 30000 })
  } catch (error) {
    // The bookmark runs in a separate context from the traced device card.
    // Report only resource types and status codes, never session URLs or headers.
    await reportBookmarkFailure(page, project).catch(() => {
      console.error('[ide-bookmark]', {
        scope: project ? 'project' : 'device',
        pageClosed: page.isClosed(),
        browserConnected: page.context().browser()?.isConnected(),
      })
    })
    throw error
  }
}

async function reportBookmarkFailure(page: Page, project: number) {
  const [requests, errors] = await Promise.all([page.requests(), page.pageErrors()])
  const resources: Record<string, number> = {}
  for (const request of requests) {
    const status = request.failure()
      ? 'failed'
      : (request.existingResponse()?.status() ?? 'pending')
    const key = `${request.resourceType()}:${status}`
    resources[key] = (resources[key] ?? 0) + 1
  }
  console.error('[ide-bookmark]', {
    scope: project ? 'project' : 'device',
    pageErrors: errors.length,
    resources,
  })
}

// This bookmark context is created manually and is absent from the fixture's trace.
// Only record categories and counts. IDE URLs, errors and page text can contain secrets.
function observeIdeRecovery(page: Page) {
  const start = Date.now()
  const events: string[] = []
  const record = (event: string) => {
    if (events.length === 40) events.shift()
    events.push(`${Date.now() - start}ms ${event}`)
  }
  const route = (raw: string) => {
    if (!URL.canParse(raw)) return 'unknown'
    const url = new URL(raw)
    if (url.origin === ideOrigin) return 'ide'
    if (url.origin !== webOrigin) return 'external'
    if (url.pathname !== '/ide/authorize') return 'web'
    return url.searchParams.get('failed') === '1' ? 'authorize-failed' : 'authorize'
  }
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) record('navigate ' + route(frame.url()))
  })
  page.on('domcontentloaded', () => record('dom-ready ' + route(page.url())))
  page.on('pageerror', error => {
    record(error instanceof TypeError ? 'type-error' : 'page-error')
  })
  page.on('requestfailed', request => {
    record('failed ' + request.resourceType() + ' ' + route(request.url()))
  })
  page.on('response', response => {
    const type = response.request().resourceType()
    if (type === 'document' || response.status() >= 400) {
      record([type, route(response.url()), response.status()].join(' '))
    }
  })
  return async (launches: number) => {
    const state = await page
      .evaluate(() => ({
        ready: document.readyState,
        main: Boolean(document.querySelector('main')),
        retry: Boolean(document.querySelector('[data-testid="retry-ide-authorization"]')),
        alert: Boolean(document.querySelector('main [role="alert"]')),
        opening: Boolean(document.querySelector('main [role="status"]')),
      }))
      .catch(() => null)
    console.error(
      '[ide-recovery]',
      JSON.stringify({ launches, route: route(page.url()), state, events })
    )
  }
}
