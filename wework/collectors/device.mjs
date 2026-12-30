import { Worker } from 'node:worker_threads'
import { createWorkbenchClient } from '../../packages/collaboration/src/project-workbench/client.ts'
import {
  IntegrationError,
  requireValue,
  recoverable,
  canManageSources,
} from '../../packages/collaboration/src/project-integrations/contract.ts'
import { digest } from '../../packages/collaboration/src/project-integrations/projection.ts'
import {
  address,
  programStore,
} from '../../packages/collaboration/src/project-integrations/transport.ts'
import {
  connectorNames,
  connectorValue,
  readOnlyConnectorTools,
} from '../../packages/collaboration/src/project-integrations/connector.ts'
import { projectOperation } from '../dsh/connection-host/project-bridge.js'

async function execute(program, input, request, signal) {
  signal.throwIfAborted()
  const worker = new Worker(new URL('./collector-isolate.mjs', import.meta.url), {
    workerData: { program, input },
    env: {},
  })
  const listener = new AbortController()
  try {
    return await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
        signal: listener.signal,
      })
      worker.once('error', () => reject(new IntegrationError('program')))
      worker.once('exit', () => reject(new IntegrationError('program')))
      worker.on('message', message => {
        if (message.error) return reject(new IntegrationError(message.error, message.source))
        if (Object.hasOwn(message, 'result')) return resolve(message.result)
        void request(message.method, message.params).then(
          value => {
            if (!signal.aborted) worker.postMessage({ id: message.id, value })
          },
          error => {
            if (signal.aborted || !recoverable(error)) reject(error)
            else worker.postMessage({ id: message.id, error: error.code, source: error.source })
          }
        )
      })
    })
  } finally {
    listener.abort()
    await worker.terminate()
  }
}

function model(id, effect) {
  let parsed
  try {
    parsed = JSON.parse(id)
  } catch {
    throw new IntegrationError('model')
  }
  requireValue(Array.isArray(parsed) && parsed.length === 5, 'model')
  const [type, name, , namespace, owner] = parsed
  requireValue(
    ['public', 'user', 'group'].includes(type) && name && namespace && /^\d+$/.test(owner),
    'model'
  )
  return {
    id,
    label: name,
    generate(instruction, input, signal) {
      return effect(
        'model',
        {
          model: { type, name, namespace, resource_user_id: Number(owner) },
          instruction,
          input: JSON.stringify({ data: input }),
        },
        signal
      )
    },
  }
}

function connectorReader(effect) {
  const runs = new WeakMap()
  return async ({ id, connector: slug, tool }, args, signal) => {
    const readers = runs.get(signal) ?? new Map()
    runs.set(signal, readers)
    if (!readers.has(slug)) {
      readers.set(
        slug,
        effect('connector.tools', { slug }, signal).then(({ revision, tools }) => ({
          revision,
          names: connectorNames(readOnlyConnectorTools(slug, tools)),
        }))
      )
    }
    const { revision, names } = await readers.get(slug)
    const name = names.get(tool)
    requireValue(name, 'permission', id)
    return connectorValue(await effect('connector.call', { slug, revision, name, args }, signal))
  }
}

// This adapter runs in the delivered worker. Only the native host has a Backend session.
export function deviceTarget(context, projectId, modelId) {
  const { root, accountKey, userId, vault, account, locks } = context
  const scope = digest([accountKey, projectId])
  const effect = (method, params, signal) => context.effect({ projectId, method, params }, signal)
  const request = (op, signal, body = {}, binding) =>
    projectOperation(
      root,
      {
        ...body,
        ...(binding ? address(binding) : {}),
        op,
        scope,
        owner: accountKey,
        projectId,
        projectStore: 'backend',
      },
      signal,
      vault
    ).catch(error => {
      signal.throwIfAborted()
      throw new IntegrationError(error.integrationCode ?? 'storage')
    })
  const connector = connectorReader(effect)
  const device = {
    scope,
    account,
    userId,
    execute,
    ...programStore(request),
    models: async () => [model(modelId, effect)],
    workbench: createWorkbenchClient(projectId, (path, options) =>
      effect(
        'workbench',
        { path, body: options?.body ? JSON.parse(options.body) : undefined },
        options?.signal ?? account
      )
    ),
    async read(source, args, signal, binding) {
      try {
        if (source.kind === 'connector') return await connector(source, args, signal)
        requireValue(source.kind === 'http' || source.kind === 'mcp', 'deviceCapability')
        return await request(
          'read',
          signal,
          { source, args, ref: binding?.mcp?.[source.id] },
          binding
        )
      } catch (e) {
        signal.throwIfAborted()
        throw new IntegrationError(e instanceof IntegrationError ? e.code : 'read', source.id)
      }
    },
    async exclusive(id, signal, operation) {
      const key = scope + '.' + id
      signal.throwIfAborted()
      requireValue(!locks.has(key), 'busy')
      locks.add(key)
      try {
        return await operation()
      } finally {
        locks.delete(key)
      }
    },
  }
  const api = {
    projects: {
      async get(id, signal) {
        requireValue(String(id) === projectId, 'permission')
        const result = await effect('project', {}, signal)
        requireValue(
          String(result?.id) === projectId && ['Maintainer', 'Owner'].includes(result.access_role),
          'permission'
        )
        return { ...result, id: projectId, project_store: 'backend' }
      },
    },
    issues: {
      get: (id, signal) => effect('issue.get', { id }, signal),
      create: (_, data, signal) => effect('issue.create', data, signal),
      update: (id, data, signal) => effect('issue.update', { ...data, id }, signal),
    },
  }
  async function project(signal) {
    const value = await api.projects.get(projectId, signal)
    requireValue(canManageSources(value), 'permission')
    return value
  }
  const recovery = {
    device,
    api,
    project: { id: projectId, project_store: 'backend' },
    changed() {},
  }
  async function authorize(signal) {
    return { ...recovery, project: await project(signal) }
  }
  return { device, request, authorize, recovery }
}
