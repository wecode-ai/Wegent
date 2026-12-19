import { job } from '../../packages/collaboration/src/project-integrations/controller.ts'
import { restorePool } from '../../packages/collaboration/src/project-integrations/recovery.ts'
import { synchronize } from '../../packages/collaboration/src/project-integrations/runtime.ts'
import {
  definition,
  requireCloudSources,
} from '../../packages/collaboration/src/project-integrations/definition.ts'
import { permissions } from '../../packages/collaboration/src/project-integrations/projection.ts'
import { requireValue } from '../../packages/collaboration/src/project-integrations/contract.ts'
import { enabledPrograms, hasOpenProgramPages } from '../dsh/connection-host/project-storage.js'
import { Channel, subscriptions, intents } from './channels.mjs'
import { deviceTarget } from './device.mjs'

const ticketKey = (scope, body) => JSON.stringify([scope, body.id, body.revision, body.preview])
const registered = (device, program) =>
  ticketKey(device.scope, { id: program.definition.id, revision: program.revision })

function supported(binding) {
  const def = definition(binding.definition)
  requireCloudSources(def)
  permissions(binding)
}

export function createCollectorService(context) {
  const starts = intents()
  const events = subscriptions(context.notify)
  const channels = new Map()
  const inactive = new Set()
  let indexing = false
  const checks = new Map()
  // Coalesce concurrent reads only. No authorization is cached after the request.
  async function checkRead(projectId, authorize, signal) {
    let pending = checks.get(projectId)
    if (!pending) {
      pending = authorize(AbortSignal.any([context.account, AbortSignal.timeout(15_000)])).finally(
        () => checks.delete(projectId)
      )
      checks.set(projectId, pending)
    }
    await pending
    signal.throwIfAborted()
  }
  function remove(key) {
    channels.get(key)?.dispose()
    channels.delete(key)
    inactive.delete(key)
  }
  function update(key, channel, result) {
    if (channels.get(key) !== channel) return
    clearTimeout(channel.expiry)
    inactive.delete(key)
    channel.update(result)
    if (result.phase || result.interval) return
    if (inactive.size >= 16) remove(inactive.values().next().value)
    inactive.add(key)
    channel.expiry = setTimeout(() => remove(key), channel.controller ? 120_000 : 60_000)
    channel.expiry.unref()
  }
  function preview(target, body, key) {
    const binding = body.binding
    requireValue(
      binding?.definition?.id === body.id && binding.revision === body.revision,
      'definition'
    )
    supported(binding)
    requireValue(
      typeof body.preview === 'string' && /^[a-f0-9-]{36}$/.test(body.preview),
      'definition'
    )
    requireValue(!channels.has(key), 'busy')
    const channel = new Channel()
    channels.set(key, channel)
    let report
    channel.modelCache = new Map()
    channel.update({ phase: 'checking' })
    void synchronize(target, binding, channel.cancel.signal, {
      preview: true,
      modelCache: channel.modelCache,
      progress: phase => channel.update({ phase }),
      record: value => {
        report = value
      },
    }).then(
      result => update(key, channel, { result }),
      error => update(key, channel, { report, error })
    )
    return channel
  }
  function run(target, binding, body, restored = false) {
    supported(binding)
    const interval = body.interval
    if (interval != null)
      requireValue(Number.isSafeInteger(interval) && interval >= 1000 && interval <= 2147483647)
    const key = registered(target.device, binding)
    const controller = job(target.device, binding)
    requireValue(!controller.snapshot().phase, 'busy')
    let channel = channels.get(key)
    if (!channel?.controller) {
      channel ??= new Channel()
      channels.set(key, channel)
      channel.controller = controller
      channel.release = controller.subscribe({
        changed() {},
        notify: () => update(key, channel, controller.snapshot()),
      })
    }
    let modelCache
    const previous = body.previousPreview
    if (previous?.preview && previous.id === body.id) {
      const draft = ticketKey(target.device.scope, previous)
      const preview = channels.get(draft)
      if (preview?.state.result && !preview.controller) {
        modelCache = preview.modelCache
        remove(draft)
      }
    }
    const decision = body.decision
    let confirm
    if (decision) {
      const event = channel.state.result?.outgoing.find(
        item => item.event.eventId === decision.eventId
      )
      requireValue(
        event &&
          event.digest === decision.digest &&
          event.status === decision.status &&
          (event.status === 'ready' || event.status === 'pending'),
        'changed'
      )
      confirm = { event: event.event, status: event.status, decline: decision.decline === true }
    }
    channel.first = controller.start(target, binding, {
      confirm,
      review: body.review,
      interval,
      restored,
      modelCache,
    })
    return channel
  }

  function start(projectId, body, signal, restored = false) {
    const { device } = deviceTarget(context, projectId)
    const key = ticketKey(device.scope, body)
    requireValue(body.preview == null && !body.confirm, 'definition')
    return starts.start(key, body.ticket, restored, signal, async current => {
      const binding = await device.get(
        { definition: { id: body.id }, revision: body.revision },
        current
      )
      const { authorize, recovery } = deviceTarget(context, projectId, binding.model)
      const target = restored ? recovery : await authorize(current)
      current.throwIfAborted()
      return run(target, binding, body, restored)
    })
  }
  async function restoreItem(body) {
    const { device } = deviceTarget(context, body.projectId)
    requireValue(body.scope === device.scope && body.projectStore === 'backend', 'permission')
    const key = ticketKey(device.scope, body)
    try {
      const channel = await start(body.projectId, body, context.account, true)
      await channel?.first
    } catch (error) {
      const channel = channels.get(key)
      if (context.account.aborted || error?.name === 'AbortError' || !channel || channel.controller)
        return
      update(key, channel, { error })
    }
  }
  // A queued watch is visible and stoppable before its first worker slot is available.
  function queueWatches(items) {
    for (const item of items) {
      const key = ticketKey(item.scope, item)
      if (starts.suppressed(key) || channels.has(key)) continue
      const channel = new Channel()
      channel.update({ phase: 'checking', interval: item.interval })
      channels.set(key, channel)
    }
  }
  async function loadVisibleWatches(scope, entries, signal) {
    requireValue(Array.isArray(entries) && entries.length <= 128, 'limit')
    const missing = entries.filter(item => !item.preview && !channels.has(ticketKey(scope, item)))
    if (!missing.length) return
    // Look up these exact watch files without waiting for the account-wide startup scan.
    const active = await enabledPrograms(context.root, context.accountKey, signal, {
      scope,
      entries: missing,
    })
    signal.throwIfAborted()
    if (indexing) queueWatches(active)
  }
  async function restore() {
    try {
      indexing = true
      const items = await enabledPrograms(context.root, context.accountKey, context.account)
      context.account.throwIfAborted()
      queueWatches(items)
      indexing = false
      await restorePool(items, context.account, restoreItem, () =>
        process.stderr.write('Collector startup unavailable\n')
      )
    } finally {
      indexing = false
      starts.recovered()
    }
  }
  async function dispatch(projectId, op, body, signal) {
    requireValue(typeof projectId === 'string' && /^[1-9]\d{0,19}$/.test(projectId), 'permission')
    const { device, request, authorize } = deviceTarget(context, projectId, body.binding?.model)
    const key = ticketKey(device.scope, body)
    const channel = channels.get(key)
    if (op === 'changes') {
      await checkRead(projectId, authorize, signal)
      if (indexing) await loadVisibleWatches(device.scope, body.entries, signal)
      return events.changes(body, entry => channels.get(ticketKey(device.scope, entry)))
    }
    if (op === 'observe') {
      requireValue(channel, 'changed')
      await checkRead(projectId, authorize, signal)
      return channel.read(true)
    }
    if (op === 'discard') {
      requireValue(body.preview && !channel?.controller, 'permission')
      starts.cancel(key, body.preview)
      return remove(key)
    }
    if (op === 'stop') {
      starts.cancel(key, body.ticket)
      if (channel?.controller) {
        await channel.controller.stop()
        return channel.read()
      }
      if (channel) remove(key)
      await request('watch', signal, { id: body.id, revision: body.revision })
      return {}
    }
    if (op === 'start') return (await start(projectId, body, signal)).read()
    if (op === 'revokeMcp') return request(op, signal, body)
    if (op === 'preview') {
      return starts.start(key, body.preview, false, signal, async current => {
        const target = await authorize(current)
        current.throwIfAborted()
        return preview(target, body, key).read()
      })
    }
    if (['list', 'get', 'checkpoint'].includes(op)) await checkRead(projectId, authorize, signal)
    else await authorize(signal)
    if (op === 'list') {
      const { items, cursor } = await device.list(signal, {
        programIds: body.programIds,
        cursor: body.cursor,
        replaceCursor: body.replaceCursor,
      })
      if (indexing)
        await loadVisibleWatches(
          device.scope,
          items.map(({ definition, revision }) => ({ id: definition.id, revision })),
          signal
        )
      return {
        cursor,
        items: items.map(item => {
          const entry = channels.get(registered(device, item))
          return { ...item, interval: entry?.state.interval, live: entry?.read() }
        }),
      }
    }
    if (op === 'save' || op === 'remove') {
      if (op === 'save') supported(body)
      const previousKey = registered(device, {
        definition: { id: body.id },
        revision: body.revision,
      })
      return device.exclusive(body.id, signal, async () => {
        starts.cancel(previousKey)
        const result = await request(op, signal, body)
        channels.get(previousKey)?.controller?.disconnect()
        remove(previousKey)
        return result
      })
    }
    if (op === 'checkpoint') return request(op, signal, { id: body.id, revision: body.revision })
    requireValue(['get', 'authorizeMcp', 'approveMcp'].includes(op), 'permission')
    return request(op, signal, body)
  }
  return {
    dispatch,
    restore,
    active: () => channels.size > 0 || starts.active() || hasOpenProgramPages(),
    close() {
      events.close()
      starts.close()
      for (const [key, channel] of channels) {
        channel.controller?.disconnect()
        remove(key)
      }
    },
  }
}
