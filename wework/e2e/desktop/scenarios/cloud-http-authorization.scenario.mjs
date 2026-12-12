import assert from 'node:assert/strict'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { authorizeDesktopCloud, signInDesktopCloud } from '../modules/desktop-cloud-login.mjs'
import { prepareExternalBrowserFixture } from '../modules/external-browser-fixture.mjs'
import { testId, until } from '../modules/plugin-regression-fixture.mjs'
import { waitForLogPattern } from '../modules/shared.mjs'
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
      const authorizationRequests = new Map()
      frontendProxy.rule = (entry, request) => {
        if (entry.path === '/auth/wework/authorize') {
          const url = new URL(request.url, frontendProxy.url)
          authorizationUrl = url.href
          authorizationRequests.set(url.searchParams.get('session_id'), { url: url.href, entry })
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
      const user = await signInDesktopCloud(control, cloud, {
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
      // Both durable writes must fail before the UI offers a disconnect retry.
      // Obstruct only the real atomic-write paths inside this scenario's profile.
      assert.equal(electronUserDataDirectory, join(resultDir, 'electron-user-data'))
      const storagePath = join(electronUserDataDirectory, 'renderer-local-storage.json')
      const preferencesPath = join(electronUserDataDirectory, 'app-preferences.json')
      assert.ok(appPid > 0)
      const blockedStorage = `${storagePath}.${appPid}.tmp`
      const blockedPreferences = `${preferencesPath}.${appPid}.tmp`
      const blockedPaths = new Set()
      const unblock = async path => {
        await rm(path, { recursive: true, force: true })
        blockedPaths.delete(path)
      }
      const disconnectButton = testId('settings-cloud-disconnect-button')
      const connectButton = testId('settings-cloud-connect-button')
      const statusCard = testId('cloud-connection-status-card')
      const disconnectAlert = `${statusCard} [role="alert"]`
      await control.command('navigate', 'body', { value: '/settings/connections' })
      await control.command('waitFor', statusCard, {
        text: user.user_name,
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', disconnectButton, {
        visible: true,
        enabled: true,
        stableMs: 250,
      })
      await control.command('flushRendererStorage', 'body')
      try {
        for (const path of [blockedStorage, blockedPreferences]) {
          await until(
            async () => {
              try {
                await mkdir(path)
                blockedPaths.add(path)
                return true
              } catch (error) {
                if (error.code === 'EEXIST') return false
                throw error
              }
            },
            Boolean,
            `Could not obstruct the persistence write: ${path}`,
            uiTimeoutMs
          )
        }
        const signedIn = JSON.parse(await readFile(storagePath, 'utf8')).entries
        assert.equal(JSON.parse(signedIn['wework.cloudConnection']).user.id, user.id)
        const signedInProfile = JSON.parse(await readFile(preferencesPath, 'utf8')).cloudConnection
        assert.equal(signedInProfile?.user?.id, user.id)
        const assertOldAccountRemainsOnDisk = async () => {
          assert.equal(
            await control.command('getLocalStorageItem', 'body', {
              value: 'wework.cloudConnection',
            }),
            '',
            'The failed durable logout must still clear the active renderer connection'
          )
          const failedStorage = JSON.parse(await readFile(storagePath, 'utf8')).entries
          assert.equal(JSON.parse(failedStorage['wework.cloudConnection']).user.id, user.id)
          assert.equal(
            failedStorage['wework.cloudConnection.invalidatedAt'],
            signedIn['wework.cloudConnection.invalidatedAt'],
            'The failed invalidation must leave the durable marker unchanged'
          )
          const failedProfile = JSON.parse(await readFile(preferencesPath, 'utf8')).cloudConnection
          assert.equal(failedProfile?.user?.id, user.id)
          assert.equal(failedProfile?.connectedAt, signedInProfile.connectedAt)
        }

        const assertSettingsRetryOffered = async () => {
          await control.command('waitFor', disconnectAlert, {
            visible: true,
            timeoutMs: uiTimeoutMs,
          })
          assert.match(
            await control.command('getText', statusCard, { visible: true }),
            /Disconnect failed|断开连接失败/
          )
          assert.match(
            await control.command('getText', disconnectAlert, { visible: true }),
            /Please retry before restarting the app|请在重启应用前重试/
          )
          await control.command('waitFor', disconnectButton, {
            visible: true,
            enabled: true,
            timeoutMs: uiTimeoutMs,
          })
          assert.match(
            await control.command('getText', disconnectButton, { visible: true }),
            /Retry disconnect|重试断开连接/
          )
        }

        await control.command('clickWhenEnabled', disconnectButton)
        await assertSettingsRetryOffered()
        await assertOldAccountRemainsOnDisk()
        console.log('[desktop-e2e] Both durable disconnect writes failed; retry offered')

        // A new native authorization can succeed while storing its profile and
        // rolling it back both fail. The original retry must remain available.
        await control.command('waitFor', connectButton, {
          visible: true,
          enabled: true,
          timeoutMs: uiTimeoutMs,
        })
        const appLogPath = join(resultDir, 'app.log')
        const loginLogOffset = (await readFile(appLogPath, 'utf8')).length
        const backendRequestOffset = backendProxy.requests.length
        const sessionId = await authorizeDesktopCloud(control, cloud, {
          backendUrl: backendProxy.url,
          timeoutMs: uiTimeoutMs,
        })
        const authorization = await until(
          () => authorizationRequests.get(sessionId),
          request => request?.entry.responseCompleted,
          'The system browser did not load the new authorization session',
          uiTimeoutMs
        )
        await externalBrowser.waitForPage(authorization.url, '')
        const dialogClose = testId('cloud-connection-close-button')
        const dialogError = testId('cloud-connection-error')
        const dialogRetry = testId('cloud-disconnect-button')
        // The close button is disabled until submission finishes. An earlier
        // disconnect warning alone could otherwise satisfy the retry assertion.
        await control.command('waitFor', dialogClose, {
          visible: true,
          enabled: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', dialogError, { visible: true, timeoutMs: uiTimeoutMs })
        const errorText = await control.command('getText', dialogError, { visible: true })
        assert.match(errorText, /Disconnect failed|断开连接失败/)
        assert.match(errorText, /Please retry before restarting the app|请在重启应用前重试/)
        await control.command('waitFor', dialogRetry, {
          visible: true,
          enabled: true,
          timeoutMs: uiTimeoutMs,
        })
        assert.match(
          await control.command('getText', dialogRetry, { visible: true }),
          /Retry disconnect|重试断开连接/
        )
        // Require the new login to reach preferences persistence and both real
        // rollback writes, rather than failing before credential verification.
        assert.ok(
          backendProxy.requests
            .slice(backendRequestOffset)
            .some(entry => entry.path === '/api/users/me' && entry.responseCompleted),
          'The new cloud authorization did not verify the authenticated user'
        )
        const persistFailure = '[CloudConnection] Failed to persist desktop cloud connection'
        const loginLog = await waitForLogPattern(
          appLogPath,
          /\[CloudConnection\] Failed to persist desktop cloud connection/,
          { fromOffset: loginLogOffset, timeoutMs: uiTimeoutMs }
        )
        const rollbackLogOffset = loginLog.indexOf(persistFailure, loginLogOffset)
        assert.ok(rollbackLogOffset >= loginLogOffset)
        await Promise.all([
          waitForLogPattern(
            appLogPath,
            /\[CloudConnection\] Failed to persist cloud preference invalidation marker/,
            { fromOffset: rollbackLogOffset, timeoutMs: uiTimeoutMs }
          ),
          waitForLogPattern(
            appLogPath,
            /\[CloudConnection\] Failed to clear desktop cloud connection/,
            { fromOffset: rollbackLogOffset, timeoutMs: uiTimeoutMs }
          ),
        ])
        await control.command('clickWhenEnabled', dialogClose)
        await control.command('waitFor', testId('cloud-connection-dialog'), { visible: false })
        await assertSettingsRetryOffered()
        await assertOldAccountRemainsOnDisk()
        console.log(
          '[desktop-e2e] Authorized login rollback writes failed; disconnect retry retained'
        )

        // Repair preferences and retry through the same visible button. Keep the
        // renderer write blocked to prove that one durable logout is sufficient.
        await unblock(blockedPreferences)
        await control.command('clickWhenEnabled', disconnectButton)
        await control.command('waitFor', disconnectButton, {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', connectButton, {
          visible: true,
          enabled: true,
          stableMs: 250,
        })
        assert.equal(Number(await control.command('getElementCount', disconnectButton)), 0)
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
          afterStop: () => unblock(blockedStorage),
        })
        await control.command('navigate', 'body', { value: '/settings/connections' })
        await control.command('waitFor', connectButton, {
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
        console.log(
          '[desktop-e2e] Disconnect retry persisted; account remains cleared after restart'
        )
      } finally {
        await Promise.all([...blockedPaths].map(unblock))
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
