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
const PACKAGE_POLL_INTERVAL_MS = 30_000
const UNSET = Symbol('unset')
const EMAIL_PACKAGE = '@wegent/dsh-connection-runtime'
const EMAIL_PROVIDER = '@wegent/dsh-connection-runtime/email'
const GIT_PACKAGE = '@wegent/dsh-connection-git'
const BASE_BRIDGE_METHODS = new Set([
  'runtime.connections.cli',
  'runtime.connections.mcp',
  'runtime.connections.cliAction',
])
const GIT_BRIDGE_METHODS = new Set([
  'runtime.connections.git.read',
  'runtime.connections.git.authTarget',
  'runtime.connections.git.webhooks',
])
const EMAIL_SECURE_STORAGE_SCOPES = new Set(['email-accounts', 'email-outbox'])
const SECURE_STORAGE_METHODS = new Set(['get', 'set', 'delete'])

function extractHeartbeatRevisions(result) {
  if (!result || typeof result !== 'object') return null
  const accountKey = typeof result.accountKey === 'string' ? result.accountKey : undefined
  const hasManagedRevision =
    'managedRevision' in result ||
    'managedFingerprint' in result ||
    'managedPackagesRevision' in result
  const hasAccountRevision =
    'accountRevision' in result ||
    'accountFingerprint' in result ||
    'accountPackagesRevision' in result
  if (!hasManagedRevision && !hasAccountRevision && accountKey === undefined) return null
  const managedValue =
    result.managedRevision ?? result.managedFingerprint ?? result.managedPackagesRevision ?? null
  const accountValue =
    result.accountRevision ?? result.accountFingerprint ?? result.accountPackagesRevision ?? null
  return {
    accountKey,
    hasManagedRevision,
    hasAccountRevision,
    managedValue,
    accountValue,
    managedToken: hasManagedRevision
      ? JSON.stringify([accountKey ?? null, managedValue])
      : undefined,
    accountToken: hasAccountRevision
      ? JSON.stringify([accountKey ?? null, accountValue])
      : undefined,
  }
}

function matchesCurrentPackageState(packages, accountKey, revision) {
  const current = packages.state()
  if (accountKey !== undefined && current.owner !== accountKey) return false
  return current.revision === revision
}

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
  function createPackageBridge({ allowGitBridge = false, allowSecureStorage = false } = {}) {
    const secureStorage = allowSecureStorage ? ctx.get?.('weworkSecureStorage') : undefined
    return {
      inventory: params =>
        dependencies.inventory({
          references: params?.references,
          localOnly: params?.localOnly,
          sources: params?.sources,
        }),
      request: async (method, params, options) => {
        if (
          !BASE_BRIDGE_METHODS.has(method) &&
          !(allowGitBridge && GIT_BRIDGE_METHODS.has(method))
        ) {
          throw new ConnectionError('connection_tool_denied', 'Connection bridge method is denied')
        }
        await publishHost(false, options?.signal)
        options?.signal?.throwIfAborted()
        return client.request(
          method,
          params,
          undefined,
          typeof options?.requestId === 'string' ? options.requestId : undefined,
          { signal: options?.signal }
        )
      },
      ...(secureStorage
        ? {
            secureStorage: (method, scopeName, key, value) => {
              if (
                !SECURE_STORAGE_METHODS.has(method) ||
                !EMAIL_SECURE_STORAGE_SCOPES.has(scopeName) ||
                typeof key !== 'string' ||
                !key.length ||
                key.length > 256
              ) {
                throw new ConnectionError(
                  'connection_tool_denied',
                  'Secure storage access is denied'
                )
              }
              const scoped = secureStorage.scope(scopeName)
              if (method === 'set') return scoped.set(key, value)
              if (method === 'delete') return scoped.delete(key)
              return scoped.get(key)
            },
          }
        : {}),
    }
  }
  const createScopedTemporary = () =>
    createScopedPackages(undefined, { allowActions: true, bridge: createPackageBridge() })
  const remoteTemporary = createScopedTemporary()
  let desktopTemporary
  let desktopAccountRead
  let stopped = false

  function packagesForDesktop(accountKey) {
    if (stopped) return undefined
    if (desktopTemporary?.accountKey === accountKey) return desktopTemporary?.packages
    const previous = desktopTemporary
    desktopTemporary = accountKey ? { accountKey, packages: createScopedTemporary() } : undefined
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

  const managed = createAccountPackages(
    payload =>
      client.request('runtime.connections.managedPackages', { ...payload, ownerId: boundOwner }),
    {
      scope: 'managed',
      tempPrefix: 'wework-managed-connection-',
      label: 'managed',
      allowActions: true,
      allowEmptyOwner: true,
      workerOptions: ({ key }) => {
        if (key === EMAIL_PACKAGE) {
          if (boundOwner !== undefined) {
            const persistentHome = process.env.HOME || process.env.USERPROFILE
            return {
              ...(persistentHome ? { home: persistentHome, cleanup: () => {} } : {}),
              ownerId: boundOwner,
              bridge: createPackageBridge(),
            }
          }
          const allowSecureStorage = Boolean(ctx.get?.('weworkSecureStorage'))
          return {
            allowSecureStorage,
            bridge: createPackageBridge({ allowSecureStorage }),
          }
        }
        if (key === GIT_PACKAGE) {
          return {
            allowGitBridge: true,
            bridge: createPackageBridge({ allowGitBridge: true }),
          }
        }
        return { bridge: createPackageBridge() }
      },
    }
  )
  let managedLoaded = false
  let lastManagedRefreshAt = 0
  const refreshManaged = () =>
    managed
      .refresh()
      .then(result => {
        managedLoaded = true
        lastManagedRefreshAt = Date.now()
        return result
      })
      .catch(error => {
        console.warn('[wework-connections] managed package refresh failed', {
          code: error.code ?? 'connection_package_unavailable',
        })
      })
  const ensureManagedLoaded = async () => {
    if (managedLoaded) return false
    await refreshManaged()
    return managedLoaded
  }

  const account = createAccountPackages(
    async payload => {
      if (payload.accountOnly && desktopApprovals()) return readDesktopAccount()
      const result = await client.request('runtime.connections.packages', {
        ...payload,
        ownerId: boundOwner,
      })
      if (desktopApprovals() && result?.accountKey !== undefined) {
        packagesForDesktop(result.accountKey)
      }
      return result
    },
    {
      allowActions: true,
      workerOptions: () => ({ bridge: createPackageBridge() }),
    }
  )
  let accountLoaded = false
  let lastAccountRefreshAt = 0
  const refreshAccount = (required = false) =>
    account
      .refresh()
      .then(result => {
        accountLoaded = true
        lastAccountRefreshAt = Date.now()
        return result
      })
      .catch(error => {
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
    const justLoadedManaged = await ensureManagedLoaded()
    if (!justLoadedManaged && !managed.has(providerId) && !registry.entries.has(providerId))
      await refreshManaged()
    if (managed.has(providerId))
      return managed.call(providerId, 'collectObservation', input, signal)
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
                return serveProject(req, res, inner.profileContext.dir, storage)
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
              await refreshManaged()
              const managedItems = await managed.catalog(options, signal).catch(() => [])
              const managedIds = new Set(managedItems.map(item => item.id))
              const staticItems = (await registry.catalog(options)).filter(
                item => !managedIds.has(item.id) && !managed.has(item.id)
              )
              const active = [...managedItems, ...staticItems]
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
            const justLoadedManaged = await ensureManagedLoaded()
            if (providerId) {
              if (!justLoadedManaged && !managed.has(providerId)) await refreshManaged()
            } else if (
              !justLoadedManaged &&
              Date.now() - lastManagedRefreshAt >= HOST_HEARTBEAT_INTERVAL_MS
            ) {
              void refreshManaged()
            }
            const managedItems = await managed.catalog(options, signal).catch(() => [])
            const managedIds = new Set(managedItems.map(item => item.id))
            if (providerId && managedItems.length) return { items: managedItems }
            const registryItems = (await registry.catalog(options)).filter(
              item => !managedIds.has(item.id) && !managed.has(item.id)
            )
            if (providerId && registryItems.length) return { items: registryItems }
            const activeItems = [...managedItems, ...registryItems]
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
                item =>
                  (!providerId || item.id === providerId) &&
                  !managedIds.has(item.id) &&
                  !managed.has(item.id) &&
                  !registry.entries.has(item.id)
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
          if (body.method === 'collect')
            throw new ConnectionError('invalid_method', 'Use the shared observation collector')
          if (body.method === 'manageEmailAccounts') {
            if (body.providerId !== EMAIL_PROVIDER)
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
            const justLoadedManaged = await ensureManagedLoaded()
            if (
              !justLoadedManaged &&
              !managed.has(body.providerId) &&
              !registry.entries.has(body.providerId)
            )
              await refreshManaged()
            const callerTimeoutMs =
              typeof body.timeoutMs === 'number' &&
              Number.isFinite(body.timeoutMs) &&
              body.timeoutMs > 0
                ? body.timeoutMs
                : 60_000
            const safetyMarginMs = Math.min(2_000, Math.floor(callerTimeoutMs / 4))
            const remainingMs = Math.max(1, callerTimeoutMs - safetyMarginMs)
            const deadlineAt = Math.min(
              rpcMeta?.deadlineAt ?? Infinity,
              performance.now() + remainingMs
            )
            if (managed.has(body.providerId)) {
              const workerBudgetMs = Math.max(
                1,
                Math.floor(Math.min(remainingMs, deadlineAt - performance.now()))
              )
              return managed.call(
                body.providerId,
                'manageEmailAccounts',
                { ...(body.input ?? {}), __deadlineMs: workerBudgetMs },
                signal
              )
            }
            const entry = registry.entries.get(body.providerId)
            if (typeof entry?.implementation?.manageAccounts !== 'function')
              throw new ConnectionError('connection_unavailable', 'Connection is not active')
            return entry.implementation.manageAccounts(body.input ?? {}, signal, { deadlineAt })
          }
          if (body.providerId && body.method !== 'collectObservation') {
            const justLoadedManaged = await ensureManagedLoaded()
            if (
              !justLoadedManaged &&
              !managed.has(body.providerId) &&
              !registry.entries.has(body.providerId)
            )
              await refreshManaged()
            if (managed.has(body.providerId)) {
              if (
                [
                  'planDependencyInstallation',
                  'dependencyPlan',
                  'validate',
                  'initializeObservation',
                ].includes(body.method)
              )
                await publishHost(false, signal)
              return managed.call(body.providerId, body.method, body.input ?? {}, signal)
            }
            if (!registry.entries.has(body.providerId)) {
              if (!account.has(body.providerId)) await refreshAccount(true)
              if (account.has(body.providerId)) {
                if (
                  [
                    'planDependencyInstallation',
                    'dependencyPlan',
                    'validate',
                    'initializeObservation',
                  ].includes(body.method)
                )
                  await publishHost(false, signal)
                return account.call(body.providerId, body.method, body.input ?? {}, signal)
              }
            }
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
          if (body.method === 'collectObservation')
            return collect(body.providerId, body.input ?? {}, signal)
          return registry.call(body.providerId, body.method, body.input ?? {}, { signal })
        }),
    })
    const hostProvider = 'executor-host'
    let lastPolledConnection = UNSET
    let lastPolledAccountKey = UNSET
    let lastPolledManagedToken = UNSET
    let lastPolledAccountToken = UNSET
    runtime.events.registerProvider(hostProvider, {
      plan: entries => [{ key: 'heartbeat', query: null, entries }],
      async poll(_, signal) {
        const result = await publishHost(true, signal)
        const connection = client.description
        const reconnected = lastPolledConnection !== UNSET && connection !== lastPolledConnection
        if (connection !== lastPolledConnection) {
          lastPolledConnection = connection
          lastPolledAccountKey = UNSET
          lastPolledManagedToken = UNSET
          lastPolledAccountToken = UNSET
          if (reconnected) {
            lastManagedRefreshAt = 0
            lastAccountRefreshAt = 0
          }
        }
        const revisions = extractHeartbeatRevisions(result)
        const now = Date.now()
        const accountChanged =
          revisions?.accountKey !== undefined &&
          lastPolledAccountKey !== UNSET &&
          revisions.accountKey !== lastPolledAccountKey
        if (revisions?.accountKey !== undefined) lastPolledAccountKey = revisions.accountKey

        const needManaged = revisions?.hasManagedRevision
          ? !managedLoaded ||
            managed.hasDeadWorker() ||
            (revisions.managedToken !== lastPolledManagedToken &&
              !(
                lastPolledManagedToken === UNSET &&
                matchesCurrentPackageState(managed, revisions.accountKey, revisions.managedValue)
              ))
          : !managedLoaded ||
            managed.hasDeadWorker() ||
            accountChanged ||
            now - lastManagedRefreshAt >= PACKAGE_POLL_INTERVAL_MS

        if (needManaged) {
          const token = revisions?.managedToken
          void refreshManaged().then(refreshed => {
            if (
              refreshed !== undefined &&
              token !== undefined &&
              client.description === connection
            ) {
              lastPolledManagedToken = token
            }
          })
        } else if (revisions?.hasManagedRevision && lastPolledManagedToken === UNSET) {
          lastPolledManagedToken = revisions.managedToken
        }

        const needAccount = revisions?.hasAccountRevision
          ? !accountLoaded ||
            account.hasDeadWorker() ||
            (revisions.accountToken !== lastPolledAccountToken &&
              !(
                lastPolledAccountToken === UNSET &&
                matchesCurrentPackageState(account, revisions.accountKey, revisions.accountValue)
              ))
          : !accountLoaded ||
            account.hasDeadWorker() ||
            accountChanged ||
            now - lastAccountRefreshAt >= PACKAGE_POLL_INTERVAL_MS

        if (needAccount) {
          const token = revisions?.accountToken
          void refreshAccount().then(refreshed => {
            if (
              refreshed !== undefined &&
              token !== undefined &&
              client.description === connection
            ) {
              lastPolledAccountToken = token
            }
          })
        } else if (revisions?.hasAccountRevision && lastPolledAccountToken === UNSET) {
          lastPolledAccountToken = revisions.accountToken
        }

        return result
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
      managed.dispose().catch(() => {
        console.warn('[wework-connections] managed package disposal failed')
      })
      account.dispose().catch(() => {
        console.warn('[wework-connections] account package disposal failed')
      })
      unprovide()
      void client.stop()
    }
  }, 'wework connections: runtime')
}
