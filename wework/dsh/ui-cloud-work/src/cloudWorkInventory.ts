import type { DeviceInfo } from '@/types/devices'
import { isUsableDevice } from '@/lib/device-capabilities'

export const pageSize = 6
export type DeviceFilter = 'online' | 'offline' | 'all'

// Read only one page across the independent cloud and registration snapshots.
export function pageFor<T>(requested: number, ...groups: readonly T[][]) {
  const pages = Math.ceil(groups.reduce((total, group) => total + group.length, 0) / pageSize)
  const page = Math.max(0, Math.min(requested, pages - 1))
  let offset = page * pageSize
  const rows: T[] = []
  for (const group of groups) {
    if (offset < group.length) rows.push(...group.slice(offset, offset + pageSize - rows.length))
    if (rows.length === pageSize) break
    offset = Math.max(0, offset - group.length)
  }
  return { page, pages, rows }
}

export function deviceDisplayName(device: DeviceInfo): string {
  const name = device.name?.trim()
  const defaultNames = [
    device.device_id,
    device.cloud_config?.deviceName,
    device.remote_config?.deviceName,
  ].map(value => value?.trim())
  if (name && !defaultNames.includes(name)) return name
  return device.client_ip?.trim() || name || device.device_id
}

// Task inventory omits App registrations without remote task access.
export function registeredComputers(
  records: DeviceInfo[] | undefined,
  currentInstance?: string | null
) {
  const byInstance = new Map<string, string>()
  const current: DeviceInfo[] = []
  const others: DeviceInfo[] = []
  for (const record of records ?? []) {
    const target =
      currentInstance && record.runtime_instance_id === currentInstance ? current : others
    let computer = record
    if (record.device_type === 'app' && record.execution_target_id) {
      computer = { ...record, device_id: record.execution_target_id }
    } else if (record.device_type !== 'local') continue
    target.push(computer)
    if (record.runtime_instance_id) byInstance.set(record.runtime_instance_id, computer.device_id)
  }
  return { current, others, byInstance }
}

export type DeviceKind = 'any' | 'cloud' | 'remote' | 'computer'
type Matches = Record<DeviceFilter, DeviceInfo[]>
function emptyMatches(): Matches {
  return { all: [], online: [], offline: [] }
}
export const noMatches = emptyMatches()

export function deviceGroups(
  devices: DeviceInfo[],
  hasRestartNotice?: (device: DeviceInfo) => boolean
) {
  const results = emptyMatches()
  const positions = new Map<string, number>()
  for (const device of devices) {
    positions.set(device.device_id, results.all.length)
    results.all.push(device)
    const online = isUsableDevice(device) || hasRestartNotice?.(device)
    results[online ? 'online' : 'offline'].push(device)
  }

  let searchIndex: ReturnType<typeof indexDevices> | undefined
  function matches(query: string) {
    if (!query) return results
    searchIndex ??= indexDevices(results, hasRestartNotice)
    const match = searchIndex.get(query)
    if (!match) return noMatches
    if ('all' in match) return match
    const list = [match]
    const online = isUsableDevice(match) || hasRestartNotice?.(match)
    return { all: list, online: online ? list : [], offline: online ? [] : list }
  }
  return { results, positions, matches }
}

// Most ID and IP prefixes match one device. Allocate grouped results only
// for shared prefixes, once per catalog snapshot, when that type is searched.
function indexDevices(devices: Matches, hasRestartNotice?: (d: DeviceInfo) => boolean) {
  const index = new Map<string, DeviceInfo | Matches>()
  for (const status of ['online', 'offline'] as const) {
    for (const device of devices[status]) {
      for (const key of devicePrefixes(device)) {
        const match = index.get(key)
        if (!match) {
          index.set(key, device)
          continue
        }
        let rows: Matches
        if ('all' in match) rows = match
        else {
          rows = emptyMatches()
          rows.all.push(match)
          rows[isUsableDevice(match) || hasRestartNotice?.(match) ? 'online' : 'offline'].push(
            match
          )
          index.set(key, rows)
        }
        rows[status].push(device)
        rows.all.push(device)
      }
    }
  }
  return index
}

function devicePrefixes(device: DeviceInfo) {
  const keys = new Set<string>()
  const fields = [deviceDisplayName(device), device.name, device.device_id, device.client_ip]
  for (const field of new Set(fields)) {
    if (!field) continue
    const text = field.toLowerCase()
    const words = [...text.matchAll(/[^\s._-]+/gu)]
    const tokens = new Set([text])
    for (const [i, word] of words.entries()) {
      const last = words[i + 1] ?? word
      tokens.add(text.slice(word.index, last.index + last[0].length))
    }
    for (const token of tokens) {
      for (let end = 1; end <= token.length; end++) keys.add(token.slice(0, end))
    }
  }

  return keys
}
