import { join } from 'node:path'
import { createEmailAccounts } from './email-accounts.js'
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
    if (action === 'list') return { items: await accounts.list(signal) }
    if (action === 'save') return accounts.save(input?.account ?? {}, signal)
    if (action === 'remove') {
      await accounts.remove({ id: input?.id }, signal)
      return { removed: true }
    }
    throw mailError('email_invalid_configuration')
  }
}

async function registerEmailRuntime(ctx, secureStorage, pluginRuntime) {
  const accounts = createEmailAccounts(secureStorage.scope('email-accounts'))
  const sendEmail = createEmailSender(accounts, secureStorage.scope('email-outbox'))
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
    await registerEmailRuntime(ctx, createFileSecureStorage(join(home, 'email-storage')), null)
    return
  }
  ctx.inject(['weworkSecureStorage', 'weworkPluginRuntime'], async desktopCtx => {
    await registerEmailRuntime(
      desktopCtx,
      desktopCtx.weworkSecureStorage,
      desktopCtx.weworkPluginRuntime
    )
  })
}
