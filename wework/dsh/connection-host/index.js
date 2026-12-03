import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleConnectionRpc } from './rpc.js'
import {
  createScopedPackages,
  isTemporaryProvider,
  temporaryProviderPrefix,
} from './scoped-packages.js'
import { installedProviders } from './installed-providers.js'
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

export async function apply(ctx) {
  const configuredOwner = process.env.WEWORK_CONNECTION_OWNER_ID
  const boundOwner = configuredOwner === undefined ? undefined : Number(configuredOwner)
  if (boundOwner !== undefined && (!Number.isSafeInteger(boundOwner) || boundOwner <= 0))
    throw new ConnectionError('observation_owner_required', 'Connection service owner is invalid')
  const client = ExecutorRuntimeClient.fromEnvironment()
  await client.start()
  const token = randomBytes(32).toString('hex')
  const dependencies = new ConnectionDependencies(
    (method, params) =>
      method === 'plugin/installed'
        ? client.request('runtime.connections.dependencies.inventory', {})
        : client.request('runtime.codex.app_server.request', { method, params }),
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
  const account = createAccountPackages(payload =>
    client.request('runtime.connections.packages', { ...payload, ownerId: boundOwner })
  )
  const temporary = createScopedPackages()
  const desktopApprovals = () => ctx.get?.('weworkDesktop')?.runtime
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
  const restoring = new Map()

  async function startApproved(scope, approved) {
    const home = approved.home ?? (await mkdtemp(join(tmpdir(), 'wework-temporary-connection-')))
    try {
      return await temporary.start(scope, approved.root, {
        home,
        sha256: approved.sha256,
        request: async () => {
          throw new ConnectionError(
            'connection_dependency_denied',
            'This package has no bound dependency'
          )
        },
        cleanup: () => rm(home, { recursive: true, force: true }),
      })
    } catch (error) {
      await rm(home, { recursive: true, force: true })
      throw error
    }
  }

  async function restoreTemporary(scope, approvedDigest) {
    const host = temporaryApprovals()
    if (typeof scope !== 'string' || !host?.temporaryConnectionApproval) return
    // An explicit activation can arrive while a catalog is reading the previous receipt set.
    while (restoring.has(scope)) {
      const pending = restoring.get(scope)
      if (!approvedDigest) return pending
      await pending.catch(() => {})
    }
    const restore = (async () => {
      const digests = approvedDigest
        ? [approvedDigest]
        : await host.temporaryConnectionApproval('list', scope)
      for (const digest of digests) {
        const prefix = temporaryProviderPrefix(scope, digest)
        if (temporary.hasPackage(scope, prefix)) continue
        try {
          await startApproved(
            scope,
            await host.temporaryConnectionApproval('restore', scope, digest)
          )
        } catch (error) {
          if (approvedDigest) throw error
          // One unavailable package must not keep the other receipts from restoring.
        }
      }
    })()
    restoring.set(scope, restore)
    try {
      await restore
    } finally {
      restoring.delete(scope)
    }
  }
  const publishHost = async (poll = false, signal) => {
    const port = ctx.webServer.port
    if (port)
      await client.request(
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
      )
  }
  async function collect(providerId, input, signal) {
    if (!registry.entries.has(providerId)) {
      await account.refresh()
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
    const unregister = ctx.webServer.register({
      kind: 'exact',
      path: BASE_PATH,
      handler: (req, res) =>
        handleConnectionRpc(req, res, token, async (body, signal) => {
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
            if (!host || typeof body.scope !== 'string' || !/^(task|assistant):/.test(body.scope))
              throw new ConnectionError(
                'connection_unavailable',
                'Native connection confirmation is unavailable'
              )
            const { scope } = body
            const approved = await host.approveTemporaryConnection(body.input.source, scope)
            try {
              signal?.throwIfAborted()
              const receiver = await startApproved(scope, approved)
              if (signal?.aborted) {
                await receiver.stop()
                signal.throwIfAborted()
              }
              return { providerIds: receiver.providers }
            } catch (error) {
              await rm(approved.home, { recursive: true, force: true })
              if (error.code !== 'connection_already_active')
                await host.temporaryConnectionApproval?.('revoke', scope, approved.sha256)
              throw error
            }
          }
          if (body.method === 'activateApprovedTemporary' && remoteApprovals) {
            const { scope, input } = body
            await restoreTemporary(scope, input.sha256)
            const prefix = temporaryProviderPrefix(scope, input.sha256)
            const providers = (await temporary.catalog(scope))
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
            await publishHost()
            await account.refresh()
            try {
              await restoreTemporary(body.scope)
            } catch {
              // Access to installed providers is independent of the temporary approval store.
              console.warn('[wework-connections] temporary approval inventory unavailable')
            }
            const active = [
              ...(await registry.catalog()),
              ...(await account.catalog()).filter(item => !registry.entries.has(item.id)),
            ]
            return {
              items: [
                ...(await installedProviders(ctx.profileContext.dir, active, parseConnections)),
                ...(await temporary.catalog(body.scope)),
              ],
            }
          }
          if (body.method === 'stopTemporary' && isTemporaryProvider(body.providerId)) {
            const { scope, providerId } = body
            const host = temporaryApprovals()
            if (typeof scope === 'string' && host?.temporaryConnectionApproval) {
              await restoring.get(scope)
              const digests = await host.temporaryConnectionApproval('list', scope)
              const digest = digests.find(key =>
                providerId.startsWith(temporaryProviderPrefix(scope, key))
              )
              if (digest) await host.temporaryConnectionApproval('revoke', scope, digest)
            }
            await temporary.stop(scope, providerId)
            return { stopped: true }
          }
          if (isTemporaryProvider(body.providerId)) {
            if (!temporary.has(body.scope, body.providerId)) await restoreTemporary(body.scope)
            return temporary.call(body.scope, body.providerId, body.method, body.input, signal)
          }
          if (
            body.providerId &&
            body.method !== 'collectObservation' &&
            !registry.entries.has(body.providerId)
          ) {
            await account.refresh()
            if (account.has(body.providerId))
              return account.call(body.providerId, body.method, body.input, signal)
          }
          if (['planDependencyInstallation', 'dependencyPlan'].includes(body.method)) {
            await publishHost()
            const entry = registry.entries.get(body.providerId)
            if (!entry)
              throw new ConnectionError('connection_unavailable', 'Connection is not active')
            return body.method === 'dependencyPlan'
              ? dependencies.plan(entry.definition)
              : dependencies.installationPlan(
                  entry.definition,
                  body.input.aliases,
                  body.input.catalog
                )
          }
          if (body.method === 'initializeObservation')
            return initializeObservation(registry, body.providerId, body.input)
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
          if (body.method === 'collect')
            throw new ConnectionError('invalid_method', 'Use the shared observation collector')
          return registry.call(body.providerId, body.method, body.input ?? {}, { signal })
        }),
    })
    const hostProvider = 'executor-host'
    runtime.events.registerProvider(hostProvider, {
      plan: entries => [{ key: 'heartbeat', query: null, entries }],
      poll(_, signal) {
        void account.refresh().catch(error => {
          console.warn('[wework-connections] account package refresh failed', {
            code: error.code ?? 'connection_package_unavailable',
          })
        })
        return publishHost(true, signal)
      },
      select: () => undefined,
    })
    runtime.events.subscribe(hostProvider, null, {
      intervalMs: 5000,
      onResult: () => {},
      onError(error) {
        console.error('[wework-connections] host registration failed', {
          code: error.code ?? 'host_unavailable',
        })
      },
    })
    return () => {
      runtime.dispose()
      unregister()
      void temporary.dispose()
      account.dispose().catch(() => {
        console.warn('[wework-connections] account package disposal failed')
      })
      unprovide()
      void client.stop()
    }
  }, 'wework connections: runtime')
}
