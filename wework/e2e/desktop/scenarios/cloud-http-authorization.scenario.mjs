import assert from 'node:assert/strict'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { disconnectDesktopCloud, signInDesktopCloud } from '../modules/desktop-cloud-login.mjs'
import { prepareExternalBrowserFixture } from '../modules/external-browser-fixture.mjs'
import { testId, until } from '../modules/plugin-regression-fixture.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'

async function startLoopbackProxy(target, hostname) {
  const proxy = new TransportFaultProxy(target)
  await new Promise((resolve, reject) => {
    proxy.server.once('error', reject)
    proxy.server.listen(0, hostname, resolve)
  })
  proxy.url = 'http://' + hostname + ':' + proxy.server.address().port
  return proxy
}

export function createDesktopScenario({ resultDir, uiTimeoutMs, electronUserDataDirectory }) {
  let cloud
  let externalBrowser
  let backendProxy
  let frontendProxy
  let originalFrontendUrl
  let appPid
  let restartDesktopApp

  return {
    requiresCloudEnvironment: true,
    requiresRemoteExecutor: false,
    // Exercise native login and logout without reseeding a cloud identity on restart.
    appEnvironment: {
      WEWORK_E2E_CLOUD_BACKEND_URL: '',
      VITE_WEWORK_E2E_CLOUD_BACKEND_URL: '',
      WEWORK_E2E_CLOUD_TOKEN: '',
      VITE_WEWORK_E2E_CLOUD_TOKEN: '',
    },
    setCloudEnvironment(environment) {
      cloud = environment
    },
    setRestartDesktopApp(restart) {
      restartDesktopApp = restart
    },
    appProcessStarted(child) {
      appPid = child.pid
    },
    async prepareApp({ appEnvironment }) {
      externalBrowser = await prepareExternalBrowserFixture(resultDir, uiTimeoutMs)
      Object.assign(appEnvironment, externalBrowser.appEnvironment)
    },

    async verify(control) {
      await externalBrowser.start()
      // Extra loopback addresses exercise HTTP hosts outside the Connector
      // allowlist while keeping both real service proxies local to the runner.
      const origin = await control.command('getLocationOrigin', 'body')
      backendProxy = await startLoopbackProxy(cloud.backendUrl, '127.0.0.2')
      frontendProxy = await startLoopbackProxy(origin, '127.0.0.3')
      let authorizationUrl
      frontendProxy.rule = (entry, request) => {
        if (entry.path === '/auth/wework/authorize') {
          authorizationUrl = new URL(request.url, frontendProxy.url).href
        }
        return null
      }
      originalFrontendUrl = cloud.backendEnv.FRONTEND_URL
      await cloud.restartBackendWithFrontendUrl(frontendProxy.url)

      const response = await fetch(backendProxy.url + '/api/auth/wework/config')
      assert.equal(response.ok, true)
      assert.equal((await response.json()).web_url, frontendProxy.url)

      // Drive the original production sign-in and one-time credential claim.
      // No Backend response, native browser launch, or credential flow is mocked.
      await signInDesktopCloud(control, cloud, {
        backendUrl: backendProxy.url,
        timeoutMs: uiTimeoutMs,
      })
      await until(
        () => frontendProxy.requests,
        requests =>
          requests.some(
            entry => entry.path === '/auth/wework/authorize' && entry.responseCompleted
          ),
        'The system browser did not load the HTTP cloud authorization URL',
        uiTimeoutMs
      )
      assert.ok(authorizationUrl, 'The cloud authorization URL was not requested')
      await externalBrowser.waitForPage(authorizationUrl, '')
      assert.ok(
        backendProxy.requests.some(entry => entry.path === '/api/users/me'),
        'The HTTP cloud connection did not verify its authenticated user'
      )
      // Preserve the real signed-in renderer snapshot by obstructing its
      // atomic write. The independently persisted logout must still win on
      // the next process start.
      const storagePath = join(electronUserDataDirectory, 'renderer-local-storage.json')
      const preferencesPath = join(electronUserDataDirectory, 'app-preferences.json')
      assert.ok(appPid > 0)
      const blocked = `${storagePath}.${appPid}.tmp`
      await control.command('flushRendererStorage', 'body')
      await until(
        async () => {
          try {
            await mkdir(blocked)
            return true
          } catch (error) {
            if (error.code === 'EEXIST') return false
            throw error
          }
        },
        Boolean,
        'Could not obstruct the renderer persistence write',
        uiTimeoutMs
      )
      try {
        await disconnectDesktopCloud(control)
        await until(
          async () => JSON.parse(await readFile(preferencesPath, 'utf8')).cloudConnection,
          profile => profile === null,
          'Cloud disconnect did not commit the authoritative preferences',
          uiTimeoutMs
        )
        await assert.rejects(control.command('flushRendererStorage', 'body'))
        const stale = JSON.parse(await readFile(storagePath, 'utf8')).entries
        assert.ok(
          stale['wework.cloudConnection'],
          'The renderer snapshot must retain the old account'
        )
        assert.equal(typeof restartDesktopApp, 'function')
        await restartDesktopApp({
          forceStop: true,
          afterStop: () => rm(blocked, { recursive: true, force: true }),
        })
        await control.command('navigate', 'body', { value: '/settings/connections' })
        await control.command('waitFor', testId('settings-cloud-connect-button'), {
          visible: true,
          enabled: true,
          timeoutMs: uiTimeoutMs,
        })
        await until(
          () => control.command('getLocalStorageItem', 'body', { value: 'wework.cloudConnection' }),
          value => value === '',
          'Restart restored the cached account after authoritative logout',
          uiTimeoutMs
        )
        await control.command('flushRendererStorage', 'body')
        const restored = JSON.parse(await readFile(storagePath, 'utf8')).entries
        assert.equal(restored['wework.cloudConnection'], undefined)
      } finally {
        await rm(blocked, { recursive: true, force: true })
      }
    },

    diagnostics() {
      return {
        backendRequests: backendProxy?.requests ?? [],
        frontendRequests: frontendProxy?.requests ?? [],
      }
    },

    async cleanup() {
      try {
        if (originalFrontendUrl) await cloud.restartBackendWithFrontendUrl(originalFrontendUrl)
      } finally {
        await Promise.all([externalBrowser?.dispose(), backendProxy?.stop(), frontendProxy?.stop()])
      }
    },
  }
}
