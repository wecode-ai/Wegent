import type { AutomationApi } from '@/features/workbench/workbenchServices'
import { notifyWorkbenchAutomationsChanged } from '@/features/workbench/workbenchCloudDataEvents'
import { isUsableDevice } from '@/lib/device-capabilities'
import { invalidatesExperienceRead } from '@/lib/invalidatesExperienceRead'
import { isInvalidLocalRuntimeIdentityError } from '@/lib/local-runtime-sidebar-identity'
import {
  AmbiguousExecutorIdentityError,
  getWorkbenchDeviceIds,
  LOCAL_WORKBENCH_DEVICE_ALIAS,
} from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import type { Automation, AutomationListResponse } from '@/types/automation'

interface Source {
  id: string
  instanceId?: string | null
  peerAliases?: string[]
  api?: AutomationApi
  items?: Map<string, Automation>
  pending?: Promise<void>
  failed?: boolean
  stale?: boolean
  revision: number
}

interface Routing {
  userId: number
  signal?: AbortSignal
  localApi: AutomationApi
  cloudApi(deviceId: string): AutomationApi
  resolve(deviceId: string): string | undefined
  discover(deviceId: string): Promise<void>
}

interface Snapshot {
  sources: Source[]
  revisions: number[]
  result: AutomationListResponse
}

const localId = LOCAL_WORKBENCH_DEVICE_ALIAS
const noPeers: readonly string[] = []

/** One snapshot per runtime and account, shared by all views of its schedules. */
export function createHybridAutomationApi(routing: Routing) {
  const localSource = (): Source => ({ id: localId, api: routing.localApi, revision: 0 })
  let local = localSource()
  let remote = new Map<string, Source>()
  let views = new WeakMap<readonly string[], Snapshot>()
  let queued = false
  routing.signal?.addEventListener(
    'abort',
    () => {
      local = localSource()
      remote.clear()
      views = new WeakMap()
    },
    { once: true }
  )

  function publish() {
    if (queued) return
    queued = true
    requestAnimationFrame(() => {
      queued = false
      if (!routing.signal?.aborted) notifyWorkbenchAutomationsChanged()
    })
  }

  // An ambiguous alias must not interfere with reads from other devices.
  function resolveForList(id: string) {
    try {
      return routing.resolve(id)
    } catch (error) {
      if (!(error instanceof AmbiguousExecutorIdentityError)) throw error
      return null
    }
  }

  function observe(devices: readonly DeviceInfo[]) {
    if (routing.signal?.aborted) return
    const next = new Map<string, Source>()
    let changed = false
    for (const device of devices) {
      const id = device.device_id
      if (!isUsableDevice(device) || resolveForList(id) !== id) continue
      const aliases = device.device_type === 'app' ? getWorkbenchDeviceIds(device) : undefined
      const current = remote.get(id)
      const instanceId = device.runtime_instance_id
      if (
        !current ||
        Boolean(current.peerAliases) !== Boolean(aliases) ||
        current.instanceId !== instanceId
      ) {
        next.set(id, { id, instanceId, peerAliases: aliases, revision: 0 })
        changed = true
        continue
      }
      if (
        aliases &&
        (aliases.length !== current.peerAliases?.length ||
          aliases.some((alias, i) => alias !== current.peerAliases?.[i]))
      ) {
        current.peerAliases = aliases
        changed = true
      }
      next.set(id, current)
    }
    if (!changed && next.size === remote.size) return
    remote = next
    views = new WeakMap()
    notifyWorkbenchAutomationsChanged()
  }

  const current = (id?: string) => (id === localId ? local : id ? remote.get(id) : undefined)
  async function sourceFor(deviceId?: string) {
    routing.signal?.throwIfAborted()
    const id = deviceId?.trim()
    if (!id) throw new Error('Automation device is required')
    const known = current(routing.resolve(id))
    if (known) return known
    await routing.discover(id)
    const source = current(routing.resolve(id))
    if (!source) throw new Error(`executor-not-found:${id}`)
    return source
  }
  const apiFor = (source: Source) => (source.api ??= routing.cloudApi(source.id))
  const visible = (source: Source, item: Automation) =>
    !source.peerAliases ||
    (item.taskRequest?.standInCalendar && item.taskRequest.standInOwner?.userId === routing.userId)

  async function refresh(source: Source) {
    const { id, revision } = source
    source.stale = false
    try {
      const response = await apiFor(source).listAutomations()
      if (current(id) !== source || source.revision !== revision) return
      const items = new Map<string, Automation>()
      let changed = source.failed
      for (const item of response.items) {
        if (!visible(source, item)) continue
        const old = source.items?.get(item.id)
        if (
          old &&
          old.version === item.version &&
          old.nextRunAt === item.nextRunAt &&
          old.lastRunAt === item.lastRunAt &&
          old.updatedAt === item.updatedAt &&
          old.sourceDeviceId === item.sourceDeviceId
        ) {
          items.set(item.id, old)
        } else {
          items.set(item.id, item)
          changed = true
        }
      }
      if (!changed && source.items?.size === items.size) return
      source.items = items
      source.failed = false
    } catch (error) {
      if (current(id) !== source || source.revision !== revision) return
      const revoked =
        invalidatesExperienceRead(error) ||
        isInvalidLocalRuntimeIdentityError(error) ||
        (error as { code?: string })?.code === 'remote_control_disabled'
      if (source.failed && !(revoked && source.items)) return
      if (revoked) {
        source.items = undefined
        views = new WeakMap()
      }
      source.failed = true
      console.warn('[Wework] Failed to refresh automations', { deviceId: id, error })
    } finally {
      if (source.revision === revision) source.pending = undefined
    }
    source.revision++
    publish()
  }

  function read(source: Source, cached: boolean) {
    if (cached && !source.stale && (source.items || source.failed)) return
    return (source.pending ??= refresh(source))
  }

  // Reject late reads after a write. A manual run does not return a schedule,
  // so only its runtime needs a fresh list on the next read.
  function update(source: Source, id?: string, item?: Automation) {
    if (current(source.id) !== source) return
    source.revision++
    source.pending = undefined
    if (!id || !source.items || source.failed) source.stale = true
    if (item && visible(source, item)) source.items?.set(item.id, item)
    else if (id) source.items?.delete(id)
    publish()
  }

  async function save(
    deviceId: string | undefined,
    write: (api: AutomationApi) => Promise<{ automation: Automation }>
  ) {
    const source = await sourceFor(deviceId)
    const result = await write(apiFor(source))
    update(source, result.automation.id, result.automation)
    return result
  }

  const api: AutomationApi = {
    async listAutomations({ deviceId, assistantDeviceIds, cached = false } = {}) {
      routing.signal?.throwIfAborted()
      const first = deviceId ? await sourceFor(deviceId) : local
      // The directory renders each source as it settles. Other views need
      // their primary list before selecting a schedule.
      const primary = read(first, cached)
      if (deviceId || !assistantDeviceIds) await primary
      if (first !== current(first.id)) return { items: [], failed: true }
      if (deviceId) return { items: Array.from(first.items?.values() ?? []), failed: first.failed }

      const devices = assistantDeviceIds ?? noPeers
      const peers = new Set<string>()
      let failed = Boolean(first.failed)
      for (const id of devices) {
        const resolved = resolveForList(id)
        if (resolved === null) failed = true
        if (resolved) peers.add(resolved)
      }
      const sources = [first]
      for (const source of remote.values()) {
        if (source.peerAliases && !peers.has(source.id)) continue
        void read(source, cached)
        if (source.failed) failed = true
        sources.push(source)
      }
      const view = views.get(devices)
      if (
        view &&
        view.sources.length === sources.length &&
        sources.every((s, i) => view.sources[i] === s && view.revisions[i] === s.revision) &&
        Boolean(view.result.failed) === failed
      )
        return view.result
      const result: AutomationListResponse = { items: [] }
      if (failed) result.failed = true
      for (const source of sources) {
        if (!source.items && !source.failed) result.pending = true
        if (source.items) for (const item of source.items.values()) result.items.push(item)
      }
      views.set(devices, {
        sources,
        revisions: sources.map(source => source.revision),
        result,
      })
      return result
    },
    async getAutomation(address) {
      return apiFor(await sourceFor(address.sourceDeviceId)).getAutomation(address)
    },
    createAutomation: data => save(data.taskRequest.deviceId, api => api.createAutomation(data)),
    updateAutomation: (address, data) =>
      save(address.sourceDeviceId, api => api.updateAutomation(address, data)),
    toggleAutomation: (address, enabled) =>
      save(address.sourceDeviceId, api => api.toggleAutomation(address, enabled)),
    async deleteAutomation(address) {
      const source = await sourceFor(address.sourceDeviceId)
      const result = await apiFor(source).deleteAutomation(address)
      update(source, address.id)
      return result
    },
    async runAutomationNow(address) {
      const source = await sourceFor(address.sourceDeviceId)
      const result = await apiFor(source).runAutomationNow(address)
      update(source)
      return result
    },
    async listAutomationRuns(address) {
      const source = await sourceFor(address ? address.sourceDeviceId : localId)
      return apiFor(source).listAutomationRuns(address)
    },
  }
  return {
    api,
    observe,
    invalidateLocal() {
      if (!local.pending && !local.items && !local.failed) return
      local = localSource()
      views = new WeakMap()
      publish()
    },
  }
}
