import { join } from 'node:path'
import { createEmailAccounts } from './email-accounts.js'
import { createCloudEmailAccounts } from './email-cloud-accounts.js'
import { mailError } from './email-client.js'
import { createEmailProvider } from './email-provider.js'
import { createEmailSender } from './email-send.js'
import { createFileSecureStorage } from './email-storage.js'

export const name = 'wework-connection-runtime'
export const inject = ['weworkConnections']

function createAccountManager(accounts) {
  return async (input, signal) => {
    signal?.throwIfAborted()
    const action = input?.action
    if (action === 'list') {
      return accounts.listPage({ cursor: input?.cursor, limit: input?.limit }, signal)
    }
    if (action === 'save') return accounts.save(input?.account ?? {}, signal)
    if (action === 'remove') {
      await accounts.remove({ id: input?.id }, signal)
      return { removed: true }
    }
    throw mailError('email_invalid_configuration')
  }
}

async function registerEmailRuntime(ctx, accounts, outboxStorage, pluginRuntime) {
  const sendEmail = createEmailSender(accounts, outboxStorage)
  const provider = createEmailProvider(accounts)
  await ctx.weworkConnections.register(ctx, new URL('./package.json', import.meta.url), {
    email: {
      ...provider,
      executeAction: (_context, input) => sendEmail(input),
      manageAccounts: createAccountManager(accounts),
    },
  })
  if (pluginRuntime) {
    pluginRuntime.register(ctx, {
      id: name,
      methods: {
        emailAccounts: () => accounts.list(),
        saveEmailAccount: input => accounts.save(input),
        removeEmailAccount: input => accounts.remove(input),
      },
    })
  }
}

export async function apply(ctx) {
  if (process.env.WEWORK_CONNECTION_OWNER_ID) {
    const home = process.env.HOME || process.env.USERPROFILE
    if (!home) throw mailError('email_storage_unavailable')
    const storageDir = join(home, 'email-storage')
    const accounts = createCloudEmailAccounts(storageDir)
    const outbox = createFileSecureStorage(storageDir).scope('email-outbox')
    ctx.effect(() => () => accounts.close(), 'wework-connection-runtime: close cloud email store')
    await registerEmailRuntime(ctx, accounts, outbox, null)
    return
  }
  ctx.inject(['weworkSecureStorage', 'weworkPluginRuntime'], async desktopCtx => {
    const accounts = createEmailAccounts(desktopCtx.weworkSecureStorage.scope('email-accounts'))
    const outbox = desktopCtx.weworkSecureStorage.scope('email-outbox')
    await registerEmailRuntime(desktopCtx, accounts, outbox, desktopCtx.weworkPluginRuntime)
  })
}
