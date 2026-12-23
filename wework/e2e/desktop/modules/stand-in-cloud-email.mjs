import assert from 'node:assert/strict'
import { join } from 'node:path'
import { startRealMailServer } from './real-mail-server.mjs'
import { openStandInSettings } from './stand-in-profile-navigation.mjs'
import { openConnectionTypePicker } from './stand-in-flows.mjs'
import { until } from './plugin-regression-fixture.mjs'

const PROVIDER = '@wegent/dsh-connection-runtime/email'
const testId = id => `[data-testid=${JSON.stringify(id)}]`

/**
 * Verifies generic IMAP/SMTP mailbox management on a real packaged cloud Executor:
 * save via desktop hybrid UI -> real GreenMail TLS verification -> cross-device isolation
 * & foreign-owner authorization denial -> cloud Executor restart recovery -> delete via UI.
 */
export function createCloudEmailLifecycle({
  resultDir,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
  modelResponseTimeoutMs,
  userId,
}) {
  let mail

  async function openCloudMailboxSettings(control) {
    await control.command('clickWhenEnabled', testId('stand-in-primary-open'), {
      timeoutMs: uiTimeoutMs,
    })
    await openStandInSettings(control)
    await control.command('clickWhenEnabled', testId('stand-in-primary-connections-open'), {
      timeoutMs: uiTimeoutMs,
    })
    await openConnectionTypePicker(control)
    await control.command('clickWhenEnabled', testId(`stand-in-add-${PROVIDER}-connection`), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', testId('stand-in-email-connections'), {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
  }

  async function closePrimaryProfile(control) {
    await control.command('clickWhenEnabled', testId('stand-in-primary-profile-close'), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', testId('stand-in-profile-panel'), {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
  }

  return {
    async prepareEnvironment({ appEnvironment }) {
      const runtimeRoot = join(resultDir, 'cloud-device-bin', 'connection-runtime', 'runtime')
      mail = await startRealMailServer(join(resultDir, 'cloud-mail-server'), runtimeRoot)
      appEnvironment.NODE_EXTRA_CA_CERTS = mail.certificate
    },
    async verify(control, { cloud, remoteClient, localRpc, device, connections }) {
      const startedAt = Date.now()
      assert.ok(mail, 'Cloud mail server must be prepared before verification')

      await openCloudMailboxSettings(control)
      await control.command('waitFor', testId('stand-in-email-add'), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', testId('stand-in-email-add'), {
        timeoutMs: uiTimeoutMs,
      })
      for (const [field, value] of Object.entries({
        email: mail.config.email,
        username: mail.config.username,
        password: mail.config.password,
        'imap-host': mail.config.imap.host,
        'imap-port': String(mail.config.imap.port),
        'smtp-host': mail.config.smtp.host,
        'smtp-port': String(mail.config.smtp.port),
      })) {
        await control.command('fill', testId(`stand-in-email-${field}`), { value })
      }
      await control.command('clickWhenEnabled', testId('stand-in-email-save'), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', testId('stand-in-email-verified'), {
        timeoutMs: modelResponseTimeoutMs,
      })

      const savedPage = await remoteClient.call('runtime.connections.email.accounts', {
        action: 'list',
      })
      assert.equal(savedPage.items.length, 1)
      assert.equal(savedPage.hasMore, false)
      assert.equal(savedPage.items[0].email, mail.config.email)
      assert.equal(savedPage.items[0].password, undefined)
      const accountId = savedPage.items[0].id
      const discovered = await remoteClient.call('runtime.connections.resources', {
        providerId: PROVIDER,
        kind: 'inbox',
        query: mail.config.email,
      })
      const source = discovered.items.find(item => item.profile === accountId)
      assert.ok(source, 'The verified inbox must be discoverable as a project connection')
      const grant = await connections({ action: 'add', device, source })
      const list = async () => (await connections({ action: 'list' })).items
      const entry = (await list()).find(row => row.id === grant.id)
      assert.equal(entry.name, mail.config.email)
      assert.equal(entry.allowSend, 0)
      assert.equal(entry.resource, undefined)
      await connections({ action: 'remove', id: grant.id })
      assert.ok(!(await list()).some(row => row.id === grant.id))
      assert.equal(
        (await remoteClient.call('runtime.connections.email.accounts', { action: 'list' })).items[0]
          .id,
        accountId,
        'Revocation must preserve the personal account'
      )

      // Cross-device isolation: saving on the cloud device must not leak to the local desktop.
      const localAccounts = await localRpc('runtime.connections.email.accounts', { action: 'list' })
      assert.deepEqual(
        localAccounts.items,
        [],
        'Cloud mailbox credentials must not appear on the local desktop device'
      )

      // Authorization denial: another userId must be rejected on both read and write RPCs.
      const foreignList = await remoteClient.request('runtime.connections.email.accounts', {
        action: 'list',
        userId: userId + 1,
      })
      assert.equal(foreignList.ok, false)
      assert.equal(foreignList.error?.code, 'permission_denied')
      const foreignSave = await remoteClient.request('runtime.connections.email.accounts', {
        action: 'save',
        userId: userId + 1,
        account: mail.config,
      })
      assert.equal(foreignSave.ok, false)
      assert.equal(foreignSave.error?.code, 'permission_denied')

      await closePrimaryProfile(control)

      // Restart the cloud Executor cleanly and verify durable SQLite + WebCrypto recovery
      // without reloading the Electron window (exercising cached-offline device refresh too).
      await cloud.restartCloudExecutor({ shutdown: 'graceful' })
      const restoredPage = await until(
        async () => {
          const ack = await remoteClient.request('runtime.connections.email.accounts', {
            action: 'list',
          })
          return ack.ok ? ack.result : null
        },
        page => Array.isArray(page?.items) && page.items.some(item => item.id === accountId),
        'Restarted cloud Executor must restore the saved mailbox account',
        workbenchReadyTimeoutMs
      )
      assert.equal(restoredPage.items.length, 1)
      assert.equal(restoredPage.items[0].password, undefined)

      await openCloudMailboxSettings(control)
      const manageAccounts = testId('stand-in-email-manage')
      await control.command('waitFor', manageAccounts, {
        visible: true,
        timeoutMs: workbenchReadyTimeoutMs,
      })

      // Exercise the restored credentials end-to-end by binding INBOX and saving settings,
      // which decrypts the persisted password on the restarted cloud Executor and logs into
      // GreenMail over TLS IMAP to acquire the real UIDVALIDITY/UIDNEXT boundary.
      const savedScope = testId(`stand-in-email-open-scope-${accountId}`)
      await control.command('clickWhenEnabled', testId('stand-in-email-add-scope'), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', testId(`stand-in-email-connect-${accountId}`), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', testId('stand-in-primary-save'), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', savedScope, {
        visible: true,
        timeoutMs: modelResponseTimeoutMs,
      })
      const settingsAfterImapLogin = await remoteClient.call('runtime.stand_in.personal.get', {
        userId,
      })
      const boundConnection = settingsAfterImapLogin.primary?.connections?.find(
        row => row.providerId === PROVIDER && row.profile === accountId
      )
      assert.ok(
        boundConnection?.boundary?.partition &&
          Number.isSafeInteger(boundConnection.boundary.sequence),
        `Post-restart IMAP login must acquire a real mailbox boundary: ${JSON.stringify(boundConnection)}`
      )
      assert.equal(
        JSON.stringify(settingsAfterImapLogin).includes(mail.config.password),
        false,
        'Saved stand-in settings must never contain mailbox passwords'
      )

      // Disconnect the temporary scope before deleting the cloud mailbox account.
      await control.command(
        'clickWhenEnabled',
        testId(`stand-in-email-open-scope-${accountId}-remove`),
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('waitFor', savedScope, {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', testId('stand-in-primary-save'), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', testId('stand-in-primary-save'), {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      if (Number(await control.command('getElementCount', manageAccounts)) === 0) {
        await openCloudMailboxSettings(control)
      }
      await control.command('waitFor', manageAccounts, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', manageAccounts, { timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', testId(`stand-in-email-delete-${accountId}`), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', testId('stand-in-email-delete-confirm'), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', manageAccounts, {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })

      const afterDelete = await remoteClient.call('runtime.connections.email.accounts', {
        action: 'list',
      })
      assert.deepEqual(afterDelete, { items: [], hasMore: false })

      await closePrimaryProfile(control)

      return {
        accountId,
        saved: true,
        restoredAfterRestart: true,
        postRestartImapLoginVerified: true,
        boundaryPartition: boundConnection.boundary.partition,
        deleted: true,
        crossDeviceIsolated: true,
        foreignOwnerDenied: true,
        elapsedMs: Date.now() - startedAt,
      }
    },
    async cleanup() {
      await mail?.stop()
    },
  }
}
