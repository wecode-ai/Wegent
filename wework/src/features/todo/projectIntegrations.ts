import {
  IntegrationError,
  job,
  restorePool,
  address,
  programStore,
  programTransport,
  digest,
  requireValue,
  type Installed,
  type BrowserSource,
  type SourcePage,
  type State,
  type Failure,
  type IntegrationDevice,
  type DeviceTransport,
  type ExecutionDevice,
  type Model,
  type Source,
} from '@wegent/collaboration/project-integrations'
import { createWorkbenchClient } from '@wegent/collaboration/project-workbench'
import { ApiError } from '@/api/http'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import type { CloudConnectionContextValue } from '@/features/cloud-connection/CloudConnectionContext'
import { getKnownLocalExecutorDeviceId } from '@/desktop/localExecutor'
import { requestEmbeddedBrowserOpen } from '@/lib/embedded-browser'
import { navigateTo } from '@/lib/navigation'
import { requestWorkbenchNewChat } from '@/lib/workbenchComposerFocus'
import type { WeworkSharedProjectProps } from './weworkCollaborationTypes'

import { desktopRequest, programIdentity, sourceRequest, type Watch } from './programTransport'

type Context = Pick<WeworkSharedProjectProps, 'services' | 'userId'> & {
  project: Pick<WeworkSharedProjectProps['project'], 'id' | 'project_store'>
  cloud: CloudConnectionContextValue
  account: AbortSignal
}

function openPage(source: BrowserSource, signal: AbortSignal): SourcePage {
  // The handle belongs to this run. It never enters the program or its checkpoint.
  const handle = crypto.randomUUID()
  let started = false
  return {
    async step(step) {
      signal.throwIfAborted()
      const start = started ? undefined : { url: source.url, access: source.access ?? 'page' }
      started = true
      try {
        const response = await sourceRequest(signal, () =>
          invokeDesktopHost<{ value?: unknown; error?: Failure }>(
            'browser.projectPage',
            { handle, start, step },
            signal
          )
        )
        requireValue(!response.error, response.error, source.id)
        return response.value
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof IntegrationError) throw error
        throw new IntegrationError('browser', source.id)
      }
    },
    async close() {
      if (!started) return
      started = false
      // Cancellation of a workbench task must not cancel release of its browser.
      await invokeDesktopHost(
        'browser.projectPage',
        { handle, close: true },
        AbortSignal.timeout(3000)
      )
    },
  }
}

async function readTable<T>(url: string, index: number, headersOnly: boolean, signal: AbortSignal) {
  try {
    return await sourceRequest(signal, () =>
      invokeDesktopHost<T>('browser.readProjectTable', { url, table: index, headersOnly }, signal)
    )
  } catch {
    signal.throwIfAborted()
    throw new IntegrationError('page')
  }
}

async function table(source: Extract<Source, { kind: 'table' }>, signal: AbortSignal) {
  const rows = await readTable<State[]>(source.url, source.table ?? 0, false, signal)
  const columns = source.columns
  if (!columns) return rows
  return rows.map(row =>
    Object.fromEntries(
      columns.map(name => {
        requireValue(Object.hasOwn(row, name), 'read', source.id)
        return [name, row[name]]
      })
    )
  )
}

function connectSources(cloud: CloudConnectionContextValue) {
  type Reader = ReturnType<(typeof import('@/api/cloud/connectorApps'))['projectConnectorReader']>
  const runs = new WeakMap<AbortSignal, Map<string, Reader>>()
  return async (
    source: Extract<Source, { kind: 'connector' }>,
    args: State,
    signal: AbortSignal
  ) => {
    const { apiBaseUrl, user } = cloud
    const accountLifetime = cloud.accountSession?.signal
    const token = cloud.getTokenForAccount
      ? cloud.getTokenForAccount(apiBaseUrl, user?.id)
      : cloud.token
    requireValue(
      apiBaseUrl && token && cloud.isConnected && accountLifetime && !accountLifetime.aborted,
      'auth',
      source.id
    )
    const { projectConnectorReader } = await import('@/api/cloud/connectorApps')
    const sources = runs.get(signal) ?? new Map<string, Reader>()
    runs.set(signal, sources)
    let reader = sources.get(source.connector)
    if (!reader) {
      reader = projectConnectorReader(
        apiBaseUrl,
        token,
        source.connector,
        AbortSignal.any([signal, accountLifetime])
      )
      sources.set(source.connector, reader)
    }
    try {
      return await (
        await reader
      )(source.tool, args)
    } catch (error) {
      signal.throwIfAborted()
      requireValue(!accountLifetime.aborted, 'auth', source.id)
      if (error instanceof ApiError) {
        requireValue(error.status !== 401, 'auth', source.id)
        requireValue(error.status !== 403, 'permission', source.id)
      }
      throw error
    }
  }
}

export function projectIntegrationDevice({
  cloud,
  account,
  project,
  userId,
  services,
}: Context): IntegrationDevice {
  const connector = connectSources(cloud)
  const backend = project.project_store === 'backend'
  requireValue(
    !backend || (cloud.accountSession && cloud.user?.id != null && cloud.isConnected),
    'auth'
  )
  const { actor, apiBaseUrl, owner } = programIdentity(cloud, userId)
  const scope = digest([project.project_store, apiBaseUrl, actor, String(project.id)])
  const request = services.projectWorkbenchRequest
  const workbench =
    backend && request ? createWorkbenchClient(String(project.id), request) : undefined
  async function rpc<T>(
    op: string,
    signal: AbortSignal,
    body: State = {},
    binding?: Installed
  ): Promise<T> {
    const lifetime = AbortSignal.any([account, signal])
    return desktopRequest<T>(
      {
        op,
        scope,
        owner,
        projectId: String(project.id),
        projectStore: project.project_store,
        ...address(binding),
        ...body,
      },
      lifetime
    )
  }
  async function models(cloudOnly = false): Promise<Model[]> {
    const { workbenchFeedModels } = await import('./workbenchFeedModels')
    return (await workbenchFeedModels(services, cloudOnly)).map(({ id, label, generate }) => ({
      id,
      label,
      async generate(instruction, input, signal) {
        requireValue(generate, 'model')
        return generate({ instruction, input: { data: input } }, signal)
      },
    }))
  }
  // Authoring uses this app's catalog, independent of the selected execution device.
  const developmentModels = () => models()
  const send = services.projectProgramRequest
  const subscribe = services.subscribeProgramChanges
  const choices = new Map<string, ExecutionDevice>()
  const local: IntegrationDevice = {
    ...programStore(rpc),
    deviceId: 'here',
    destinations:
      backend && send && subscribe
        ? async signal => {
            const items = await services.deviceApi.listDevices({
              signal: AbortSignal.any([account, signal]),
            })
            choices.clear()
            for (const item of items) {
              if (item.device_type !== 'cloud' && item.device_type !== 'remote') continue
              const id = item.device_id
              choices.set(id, { id, label: item.name || id, offline: item.status === 'offline' })
            }
            return Array.from(choices.values())
          }
        : undefined,
    async connect(id, signal) {
      signal.throwIfAborted()
      const target = choices.get(id)
      requireValue(target && !target.offline && send && subscribe && backend, 'deviceUnavailable')
      const remote: DeviceTransport = programTransport({
        subscribe: (subscription, wake) => subscribe(id, subscription, wake),
        async request<T>(op: string, body: State, cancel: AbortSignal): Promise<T> {
          const lifetime = AbortSignal.any([account, cancel])
          lifetime.throwIfAborted()
          try {
            const result = await send!<{ result: T; error?: Failure }>(id, {
              userId: Number(actor),
              projectId: String(project.id),
              op,
              body,
            })
            lifetime.throwIfAborted()
            requireValue(result && !result.error, result?.error ?? 'deviceUnavailable')
            return result.result
          } catch (e) {
            lifetime.throwIfAborted()
            if (e instanceof IntegrationError) throw e
            throw new IntegrationError('deviceUnavailable')
          }
        },
      })
      return {
        ...local,
        ...programStore((op, current, body, binding) =>
          remote.request(op, { ...address(binding), ...body }, current)
        ),
        remote,
        deviceId: id,
        label: target.label,
        scope: digest([scope, id]),
        models: () => models(true),
        openBrowserSource: undefined,
        openPage: undefined,
        watching: undefined,
        watch: undefined,
        async headers() {
          throw new IntegrationError('deviceCapability')
        },
        async read() {
          throw new IntegrationError('deviceCapability')
        },
        async exclusive<T>(_key: string, cancel: AbortSignal, operation: () => Promise<T>) {
          cancel.throwIfAborted()
          return operation()
        },
      }
    },
    scope,
    account,
    userId: actor,
    workbench,
    author(prompt) {
      navigateTo('/')
      requestWorkbenchNewChat({
        standalone: true,
        initialInput: prompt,
        localDeviceId: getKnownLocalExecutorDeviceId() ?? undefined,
      })
    },
    models: developmentModels,
    developmentModels,
    openBrowserSource: url => !account.aborted && requestEmbeddedBrowserOpen(url),
    openPage,
    headers: (url, index, signal) => readTable<string[]>(url, index, true, signal),
    async read(source, args, signal, binding) {
      try {
        if (source.kind === 'table') return await table(source, signal)
        if (source.kind === 'connector') return await connector(source, args, signal)
        return await rpc('read', signal, { source, args, ref: binding?.mcp?.[source.id] }, binding)
      } catch (error) {
        signal.throwIfAborted()
        throw new IntegrationError(
          error instanceof IntegrationError ? error.code : 'read',
          source.id
        )
      }
    },
    async exclusive<T>(id: string, signal: AbortSignal, run: () => Promise<T>) {
      signal.throwIfAborted()
      return navigator.locks.request(
        'wework.program.' + scope + '.' + id,
        { ifAvailable: true },
        async lock => {
          requireValue(lock, 'busy')
          signal.throwIfAborted()
          return run()
        }
      )
    },
  }
  return local
}

/** Recover only explicitly enabled programs for this signed-in account. */
export async function restorePrograms({
  cloud,
  services,
  user,
  enabled,
  account,
}: {
  cloud: CloudConnectionContextValue
  services: Context['services']
  user: import('@/types/api').User
  enabled: Watch[]
  account: AbortSignal
}) {
  const local = enabled.some(watch => watch.projectStore === 'local')
    ? (await import('./localWorkspaceApi')).createLocalWorkspaceApi(
        services.projectSpaceApis?.local,
        Number(user.id),
        user.user_name,
        user.email ?? null,
        services.projectSpaceDetailServices?.local
      )
    : undefined
  await restorePool(
    enabled,
    account,
    async watch => {
      const api = watch.projectStore === 'local' ? local : services.sharedWorkspaceApi
      requireValue(api, 'permission')
      const address = { id: watch.projectId, project_store: watch.projectStore }
      const device = projectIntegrationDevice({
        cloud,
        account,
        project: address,
        userId: user.id,
        services,
      })
      requireValue(device.scope === watch.scope, 'permission')
      const installed = { revision: watch.revision, definition: { id: watch.id, name: watch.id } }
      const controller = job(device, installed)
      if (controller.snapshot().interval || controller.snapshot().phase) return
      await controller.start({ device, project: address, api, changed() {} }, installed, {
        interval: watch.interval,
        restored: true,
      })
    },
    () => console.warn('[Wework] Unable to restore a project collector')
  )
}
