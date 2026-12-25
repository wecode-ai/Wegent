import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHostRegistrationPublisher } from './host-registration.js'
import { handleConnectionRpc } from './rpc.js'
import {
  createScopedPackages,
  isTemporaryProvider,
  temporaryProviderPrefix,
} from './scoped-packages.js'
import { installedProviders } from './installed-providers.js'
import { createInstalledPluginActivator } from './activate-installed-plugin.js'
import { createAccountPackages } from './account-packages.js'
import { createConnectionRuntime } from '@wegent/dsh-plugin-runtime/connection-runtime'
import { initializeObservation } from '@wegent/dsh-plugin-runtime/connection-observations'
import {
  cloudObservationClient,
  runCloudObservation,
} from '@wegent/dsh-plugin-runtime/cloud-observations'
import { satisfies } from 'semver'
import { ExecutorRuntimeClient } from '@wegent/dsh-executor-runtime/client'
import { ConnectionError, parseConnections } from '@wegent/dsh-plugin-runtime/connections'
import { ConnectionDependencies } from '@wegent/dsh-plugin-runtime/connection-dependencies'

export const name = 'wework-connection-host'
export const inject = ['webServer', 'profileContext']
export const BASE_PATH = '/wework/connections/v1/rpc'
const HOST_HEARTBEAT_INTERVAL_MS = 5000

export async function apply(ctx) {
  const configuredOwner = process.env.WEWORK_CONNECTION_OWNER_ID
  const boundOwner = configuredOwner === undefined ? undefined : Number(configuredOwner)
  if (boundOwner !== undefined && (!Number.isSafeInteger(boundOwner) || boundOwner <= 0))
    throw new ConnectionError('observation_owner_required', 'Connection service owner is invalid')
  const client = ExecutorRuntimeClient.fromEnvironment()
  await client.start()
  const token = randomBytes(32).toString('hex')
  const dependencies = new ConnectionDependencies(
    async (_method, { references, localOnly, sources }) => {
      await publishHost()
      return client.request('runtime.connections.dependencies.inventory', {
        references,
        localOnly,
        sources,
      })
    },
    satisfies
  )
  const runtime = createConnectionRuntime({
    dependencies,
    request: (method, params, options) =>
      client.request(method, params, undefined, undefined, options),
    satisfies,
    beforeRequest: () => publishHost(),
  })
  const { registry } = runtime
  const desktopApprovals = () => ctx.get?.('weworkDesktop')?.runtime
  const remoteTemporary = createScopedPackages()
  let desktopTemporary
  let desktopAccountRead
  let stopped = false

  function packagesForDesktop(accountKey) {
    if (stopped) return undefined
    if (desktopTemporary?.accountKey === accountKey) return desktopTemporary?.packages
    const previous = desktopTemporary
    desktopTemporary = accountKey ? { accountKey, packages: createScopedPackages() } : undefined
    void previous?.packages.dispose().catch(() => {
      console.warn('[wework-connections] temporary package disposal failed')
    })
    return desktopTemporary?.packages
  }

  function readDesktopAccount() {
    desktopAccountRead ??= client
      .request('runtime.connections.packages', { accountOnly: true, ownerId: boundOwner })
      .then(({ accountKey }) => ({ accountKey, packages: packagesForDesktop(accountKey) }))
      .finally(() => {
        desktopAccountRead = undefined
      })
    return desktopAccountRead
  }

  const account = createAccountPackages(payload =>
    payload.accountOnly && desktopApprovals()
      ? readDesktopAccount()
      : client.request('runtime.connections.packages', { ...payload, ownerId: boundOwner })
  )
  const refreshAccount = (required = false) =>
    account.refresh().catch(error => {
      console.warn('[wework-connections] account package refresh failed', {
        code: error.code ?? 'connection_package_unavailable',
      })
      if (required)
        throw new ConnectionError(
          'connection_package_unavailable',
          'Current account connection inventory is unavailable'
        )
    })
  const remoteApprovals =
    boundOwner === undefined
      ? undefined
      : {
          temporaryConnectionApproval: (action, scope, sha256) =>
            client.request('runtime.connections.temporary.approved', {
              ownerId: boundOwner,
              action,
              scope,
              sha256,
            }),
        }
  const temporaryApprovals = () => desktopApprovals() ?? remoteApprovals
  const scopeOperations = new Map()

  async function inTemporaryScope(scope, run) {
    const previous = scopeOperations.get(scope)
    const operation = Promise.resolve(previous)
      .catch(() => {})
      .then(run)
    scopeOperations.set(scope, operation)
    try {
      return await operation
    } finally {
      if (scopeOperations.get(scope) === operation) scopeOperations.delete(scope)
    }
  }

  async function startApproved(temporary, scope, approved) {
    const home = approved.home ?? (await mkdtemp(join(tmpdir(), 'wework-temporary-connection-')))
    try {
      return await temporary.start(scope, approved.root, {
        home,
        sha256: approved.sha256,
        cleanup: () => rm(home, { recursive: true, force: true }),
      })
    } catch (error) {
      await rm(home, { recursive: true, force: true })
      throw error
    }
  }

  async function restoreTemporary(
    temporary,
    scope,
    packageScope,
    accountKey,
    approvedDigest,
    providerId
  ) {
    const host = temporaryApprovals()
    if (!temporary || !packageScope || !host?.temporaryConnectionApproval) return
    return inTemporaryScope(packageScope, async () => {
      const digests = approvedDigest
        ? [approvedDigest]
        : await host.temporaryConnectionApproval('list', scope, undefined, accountKey)
      for (const digest of digests) {
        const prefix = temporaryProviderPrefix(packageScope, digest)
        if (providerId && !providerId.startsWith(prefix)) continue
        if (temporary.hasPackage(packageScope, prefix)) continue
        try {
          await startApproved(
            temporary,
            packageScope,
            await host.temporaryConnectionApproval('restore', scope, digest, accountKey)
          )
        } catch (error) {
          if (approvedDigest) throw error
          // One unavailable package must not keep the other receipts from restoring.
        }
      }
    })
  }
  const publishHost = createHostRegistrationPublisher({
    getState: () => ({
      port: ctx.webServer.port,
      revision: registry.revision,
      // A newly negotiated transport must publish its own registration.
      connection: client.description,
    }),
    freshnessMs: HOST_HEARTBEAT_INTERVAL_MS,
    publish: (port, poll, signal) =>
      client.request(
        'runtime.connections.host',
        {
          url: `http://127.0.0.1:${port}${BASE_PATH}`,
          token,
          ...runtime.registration(),
          ...(poll ? { poll: true } : {}),
        },
        undefined,
        undefined,
        { signal }
      ),
  })
  const activateInstalledPlugin = createInstalledPluginActivator({
    ctx,
    profileRoot: ctx.profileContext?.dir,
    registry,
    parseConnections,
    publishHost,
    createError: (code, message) => new ConnectionError(code, message),
  })
  async function collect(providerId, input, signal) {
    if (!registry.entries.has(providerId)) {
      if (!account.has(providerId)) await refreshAccount(true)
      if (account.has(providerId))
        return account.call(providerId, 'collectObservation', input, signal)
    }
    return runtime.collect(providerId, input, signal)
  }
  ctx.effect(() => {
    const unprovide = ctx.reflect.provide(
      'weworkConnections',
      Object.freeze({ register: registry.register.bind(registry) })
    )
    const runtimeRegistration =
      typeof ctx.inject === 'function'
        ? ctx.inject(['weworkPluginRuntime'], innerCtx => {
            innerCtx.weworkPluginRuntime.register(innerCtx, {
              id: name,
              methods: {
                activateInstalledPlugin: input => activateInstalledPlugin(input?.packageName),
              },
            })
          })
        : null
    const projects = ctx.inject?.(['weworkRequestSecurity', 'weworkDesktop'], inner =>
      inner.effect(
        () =>
          inner.webServer.register({
            kind: 'exact',
            path: '/wework/connections/v1/project',
            handler: inner.weworkRequestSecurity.wrap(
              async (req, res) => {
                const { serveProject } = await import('./project-bridge.js')
                const storage = inner.get?.('weworkSecureStorage')?.scope('project-mcp')
                return serveProject(
                  req,
                  res,
                  inner.profileContext.dir,
                  storage,
                  inner.weworkDesktop.browser.projectPost
                )
              },
              { rpc: true }
            ),
          }),
        'wework-connection-host: project programs'
      )
    )
    const unregister = ctx.webServer.register({
      kind: 'exact',
      path: BASE_PATH,
      handler: (req, res) =>
        handleConnectionRpc(req, res, token, async (body, signal, rpcMeta) => {
          const { scope, providerId } = body
          const catalogSource = body.method === 'catalog' ? body.input?.catalogSource : undefined
          const scopedTemporary =
            typeof scope === 'string' &&
            ((body.method === 'catalog' && (!catalogSource || catalogSource === 'temporary')) ||
              body.method === 'stageTemporary' ||
              isTemporaryProvider(providerId))
          let accountKey
          let packageScope = scope
          let temporary = remoteTemporary
          if (scopedTemporary && desktopApprovals()) {
            packageScope = undefined
            temporary = undefined
            try {
              const account = await readDesktopAccount()
              accountKey = account.accountKey
              temporary = account.packages
              if (temporary) packageScope = `${accountKey}:${scope}`
            } catch (error) {
              if (body.method !== 'catalog') throw error
            }
          }
          if (body.method === 'validateManifest') {
            const definition = parseConnections(body.input)
            if (!definition)
              throw new ConnectionError(
                'invalid_connection',
                'Missing wework.connections declaration'
              )
            return {
              providerIds: definition.providers.map(p => `${definition.packageName}/${p.id}`),
            }
          }
          if (body.method === 'stageTemporary') {
            const host = desktopApprovals()
            if (
              !host ||
              !accountKey ||
              !temporary ||
              typeof scope !== 'string' ||
              !/^(task|assistant):/.test(scope)
            )
              throw new ConnectionError(
                'connection_unavailable',
                'Native connection confirmation is unavailable'
              )
            return inTemporaryScope(packageScope, async () => {
              signal?.throwIfAborted()
              const approved = await host.approveTemporaryConnection(
                body.input.source,
                scope,
                accountKey
              )
              try {
                signal?.throwIfAborted()
                const prefix = temporaryProviderPrefix(packageScope, approved.sha256)
                if (temporary.hasPackage(packageScope, prefix)) {
                  const providerIds = (await temporary.catalog(packageScope))
                    .filter(provider => provider.id.startsWith(prefix))
                    .map(provider => provider.id)
                  if (providerIds.length) {
                    await rm(approved.home, { recursive: true, force: true })
                    return { providerIds }
                  }
                }
                const receiver = await startApproved(temporary, packageScope, approved)
                if (signal?.aborted) {
                  await receiver.stop()
                  signal.throwIfAborted()
                }
                return { providerIds: receiver.providers }
              } catch (error) {
                try {
                  if (approved.newReceipt && error.code !== 'connection_already_active')
                    await host.temporaryConnectionApproval(
                      'revoke',
                      scope,
                      approved.sha256,
                      accountKey
                    )
                } finally {
                  await rm(approved.home, { recursive: true, force: true })
                }
                throw error
              }
            })
          }
          if (body.method === 'activateApprovedTemporary' && remoteApprovals) {
            const { scope, input } = body
            await restoreTemporary(remoteTemporary, scope, scope, undefined, input.sha256)
            const prefix = temporaryProviderPrefix(scope, input.sha256)
            const providers = (await remoteTemporary.catalog(scope))
              .filter(provider => provider.id.startsWith(prefix))
              .map(provider => provider.id)
            if (!providers.length)
              throw new ConnectionError(
                'connection_unavailable',
                'Approved connector could not be started'
              )
            return { status: 'approved', providerIds: providers }
          }
          if (body.method === 'catalog') {
            const options = body.input ?? {}
            const { providerId } = options
            if (catalogSource === 'device') {
              await publishHost(false, signal)
              const active = await registry.catalog(options)
              return {
                items: await installedProviders(
                  ctx.profileContext.dir,
                  active,
                  parseConnections,
                  providerId
                ),
              }
            }
            if (catalogSource === 'account') {
              if (!providerId || !account.has(providerId)) await refreshAccount(true)
              return { items: await account.catalog(options, signal) }
            }
            if (catalogSource === 'temporary') {
              if (!scopeOperations.has(packageScope)) {
                await restoreTemporary(
                  temporary,
                  scope,
                  packageScope,
                  accountKey,
                  undefined,
                  providerId
                )
              }
              return { items: (await temporary?.catalog(packageScope, options, signal)) ?? [] }
            }
            await publishHost(false, signal)
            const activeItems = await registry.catalog(options)
            if (providerId && activeItems.length) return { items: activeItems }
            const includesTemporary = !providerId || isTemporaryProvider(providerId)
            if (includesTemporary && !scopeOperations.has(packageScope)) {
              await restoreTemporary(
                temporary,
                scope,
                packageScope,
                accountKey,
                undefined,
                providerId
              ).catch(() => {
                console.warn('[wework-connections] temporary approval inventory unavailable')
              })
            }
            let accountItems = []
            if (!providerId) {
              void refreshAccount()
              accountItems = await account.catalog(options, signal).catch(() => [])
            } else if (!includesTemporary) {
              if (!account.has(providerId)) await refreshAccount()
              accountItems = await account.catalog(options, signal)
            }
            const active = [
              ...activeItems,
              ...accountItems.filter(
                item => (!providerId || item.id === providerId) && !registry.entries.has(item.id)
              ),
            ]
            const temporaryItems = includesTemporary
              ? await temporary?.catalog(packageScope, options, signal)
              : []
            return {
              items: [
                ...(await installedProviders(
                  ctx.profileContext.dir,
                  active,
                  parseConnections,
                  providerId
                )),
                ...(temporaryItems ?? []).filter(item => !providerId || item.id === providerId),
              ],
            }
          }
          if (body.method === 'stopTemporary' && isTemporaryProvider(body.providerId)) {
            if (!temporary || !packageScope)
              throw new ConnectionError('connection_unavailable', 'Connection scope is unavailable')
            const host = temporaryApprovals()
            return inTemporaryScope(packageScope, async () => {
              signal?.throwIfAborted()
              if (typeof scope === 'string' && host?.temporaryConnectionApproval) {
                const digests = await host.temporaryConnectionApproval(
                  'list',
                  scope,
                  undefined,
                  accountKey
                )
                const digest = digests.find(key =>
                  providerId.startsWith(temporaryProviderPrefix(packageScope, key))
                )
                signal?.throwIfAborted()
                if (digest)
                  await host.temporaryConnectionApproval('revoke', scope, digest, accountKey)
              }
              await temporary.stop(packageScope, providerId)
              return { stopped: true }
            })
          }
          if (isTemporaryProvider(body.providerId)) {
            if (!temporary || !packageScope)
              throw new ConnectionError('connection_unavailable', 'Connection scope is unavailable')
            if (!temporary.has(packageScope, providerId))
              await restoreTemporary(
                temporary,
                scope,
                packageScope,
                accountKey,
                undefined,
                providerId
              )
            return temporary.call(packageScope, providerId, body.method, body.input, signal)
          }
          if (
            body.providerId &&
            body.method !== 'collectObservation' &&
            !registry.entries.has(body.providerId)
          ) {
            if (!account.has(body.providerId)) await refreshAccount(true)
            if (account.has(body.providerId))
              return account.call(body.providerId, body.method, body.input, signal)
          }
          if (['planDependencyInstallation', 'dependencyPlan'].includes(body.method)) {
            await publishHost()
            const entry = registry.entries.get(body.providerId)
            if (!entry)
              throw new ConnectionError('connection_unavailable', 'Connection is not active')
            return body.method === 'dependencyPlan'
              ? dependencies.plan(entry.definition, undefined, entry)
              : dependencies.installationPlan(
                  entry.definition,
                  body.input.aliases,
                  body.input.catalog,
                  entry
                )
          }
          if (
            (body.method === 'validate' || body.method === 'initializeObservation') &&
            registry.entries.get(body.providerId)?.provider.uses.length
          ) {
            // Validation can read the local inventory before the first provider heartbeat.
            await publishHost(false, signal)
          }
          if (body.method === 'initializeObservation')
            return initializeObservation(registry, body.providerId, body.input, { signal })
          if (body.method === 'collectCloudObservation') {
            if (
              !Number.isSafeInteger(body.input?.expectedOwnerId) ||
              body.input.expectedOwnerId <= 0
            )
              throw new ConnectionError(
                'observation_owner_required',
                'Observation account is required'
              )
            if (boundOwner !== undefined && body.input.expectedOwnerId !== boundOwner)
              throw new ConnectionError(
                'observation_owner_changed',
                'Connection service belongs to another account'
              )
            return runCloudObservation(
              cloudObservationClient(body.input.backendUrl, body.input.collectorToken),
              collect,
              { expectedOwnerId: body.input.expectedOwnerId }
            )
          }
          if (body.method === 'manageEmailAccounts') {
            if (body.providerId !== '@wegent/dsh-connection-runtime/email')
              throw new ConnectionError(
                'invalid_connection',
                'Email account management is unsupported'
              )
            if (
              boundOwner !== undefined &&
              (!Number.isSafeInteger(body.input?.expectedOwnerId) ||
                body.input.expectedOwnerId !== boundOwner)
            )
              throw new ConnectionError(
                'observation_owner_changed',
                'Connection service belongs to another account'
              )
            const entry = registry.entries.get(body.providerId)
            if (typeof entry?.implementation?.manageAccounts !== 'function')
              throw new ConnectionError('connection_unavailable', 'Connection is not active')
            const callerTimeoutMs =
              typeof body.timeoutMs === 'number' &&
              Number.isFinite(body.timeoutMs) &&
              body.timeoutMs > 0
                ? body.timeoutMs
                : 60_000
            const safetyMarginMs = Math.min(2_000, Math.floor(callerTimeoutMs / 4))
            const deadlineAt = Math.min(
              rpcMeta?.deadlineAt ?? Infinity,
              performance.now() + Math.max(1, callerTimeoutMs - safetyMarginMs)
            )
            return entry.implementation.manageAccounts(body.input ?? {}, signal, { deadlineAt })
          }
          if (body.method === 'collectObservation')
            return collect(body.providerId, body.input ?? {}, signal)
          if (body.method === 'collect')
            throw new ConnectionError('invalid_method', 'Use the shared observation collector')
          return registry.call(body.providerId, body.method, body.input ?? {}, { signal })
        }),
    })
    const hostProvider = 'executor-host'
    runtime.events.registerProvider(hostProvider, {
      plan: entries => [{ key: 'heartbeat', query: null, entries }],
      poll(_, signal) {
        void refreshAccount()
        return publishHost(true, signal)
      },
      select: () => undefined,
    })
    runtime.events.subscribe(hostProvider, null, {
      intervalMs: HOST_HEARTBEAT_INTERVAL_MS,
      onResult: () => {},
      onError(error) {
        console.error('[wework-connections] host registration failed', {
          code: error.code ?? 'host_unavailable',
        })
      },
    })
    return () => {
      packagesForDesktop(undefined)
      stopped = true
      void Promise.resolve(runtimeRegistration?.dispose?.()).catch(() => {})
      runtime.dispose()
      unregister()
      void projects?.dispose?.()
      void remoteTemporary.dispose()
      account.dispose().catch(() => {
        console.warn('[wework-connections] account package disposal failed')
      })
      unprovide()
      void client.stop()
    }
  }, 'wework connections: runtime')
}
