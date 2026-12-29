import * as SecureStore from 'expo-secure-store'
import {
  readShellEnvironment,
  writeShellEnvironment,
  isCodexConfigConflict,
} from '../../../wework/src/providers/codex/shellEnvironment'
import type { LocalRuntime } from './localRuntime'
import { throwIfAborted } from './mobileAbort'
import { configClient } from './phoneMcp'

export interface Variable {
  name: string
  value: string
  note: string
  shell: boolean
}
export const validName = (name: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
function validate(input: unknown, trusted = false) {
  if (!Array.isArray(input)) throw new Error('无法读取变量列表。')
  const names = new Set<string>()
  return input.map((row): Variable => {
    if (
      !row ||
      typeof row.name !== 'string' ||
      !validName(row.name) ||
      typeof row.value !== 'string' ||
      row.value.includes('\0') ||
      typeof row.note !== 'string' ||
      names.has(row.name)
    )
      throw new Error('变量名称重复、内容无效或格式不正确。')
    names.add(row.name)
    return {
      name: row.name,
      value: row.value,
      note: row.note,
      shell: trusted && row.shell === true,
    }
  })
}

export function parseVariables(text: string) {
  const raw = text.trim()
  if (raw.startsWith('[') || raw.startsWith('{')) {
    let input
    try {
      input = JSON.parse(raw)
    } catch {
      throw new Error('请检查 JSON 文件格式。')
    }
    return validate(
      Array.isArray(input)
        ? input
        : Object.entries(input).map(([name, value]) => ({ name, value, note: '' }))
    )
  }
  return validate(
    raw.split(/\r?\n/).flatMap(line => {
      if (!line.trim() || line.trimStart().startsWith('#')) return []
      const match = /^\s*(?:export\s+)?(\w+)\s*=\s*(.*)$/.exec(line)
      if (!match) throw new Error('每行应为一个名称和值，用等号分隔。')
      let value = match[2].trim()
      if (value.startsWith("'") || value.startsWith('"')) {
        if (value.length < 2 || value.at(-1) !== value[0]) throw new Error('请检查变量值的引号。')
        value = value.slice(1, -1)
      }
      return [{ name: match[1], value, note: '', shell: false }]
    })
  )
}

type Shell = Awaited<ReturnType<typeof readShellEnvironment>>
type Snapshot = { raw: string | null; entries: Variable[]; shell: Shell }

export class EnvironmentRefreshRequired extends Error {}

const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }
const operations = new Map<string, Promise<unknown>>()

// Serialize reads that may recover an interrupted write with edits to the same profile.
async function serialize<T>(key: string, action: () => Promise<T>) {
  const last = operations.get(key) ?? Promise.resolve()
  const current = last.then(action, action)
  operations.set(key, current)
  try {
    return await current
  } finally {
    if (operations.get(key) === current) operations.delete(key)
  }
}

function grants(entries: Variable[]) {
  return new Map(entries.filter(row => row.shell).map(row => [row.name, row.value]))
}

function shellEdit(previous: Snapshot, next: Variable[]) {
  const owned = grants(previous.entries)
  const enabled = grants(next)
  const values = new Map(previous.shell.values)
  let changed = false
  for (const name of owned.keys()) {
    if (!enabled.has(name)) {
      values.delete(name)
      changed = true
    }
  }
  for (const [name, value] of enabled) {
    if (values.has(name) && !owned.has(name))
      throw new Error('此名称已由本机 Shell 使用，请换一个名称。')
    if (values.get(name) === value) continue
    values.set(name, value)
    changed = true
  }
  return changed ? values : null
}

function snapshot<T extends string | null>(raw: T, entries: Variable[], shell: Shell) {
  return {
    raw,
    entries: entries.map(v => ({ ...v, shell: v.shell && shell.values.get(v.name) === v.value })),
    shell,
  }
}

function decodeRecord(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('本机变量记录损坏，未覆盖原数据。')
  }
}

function recover(record: unknown, shell: Shell, generation: number) {
  if (
    !record ||
    typeof record !== 'object' ||
    !('before' in record) ||
    !('after' in record) ||
    typeof record.after !== 'string' ||
    !('version' in record) ||
    typeof record.version !== 'string' ||
    !record.version ||
    !('generation' in record) ||
    !Number.isSafeInteger(record.generation)
  )
    throw new Error('本机变量记录损坏，未覆盖原数据。')
  // A timed-out request can still commit against the original user layer until the
  // version changes or the executor which accepted it has stopped.
  if (record.generation === generation && record.version === shell.version)
    throw new EnvironmentRefreshRequired(
      'Shell 写入尚未确认，请重试。若持续未确认，请重启本机执行环境。'
    )
  const before = validate(record.before, true)
  const after = validate(decodeRecord(record.after), true)
  const prior = grants(before)
  const target = grants(after)
  const retained = before.some(
    v => v.shell && target.get(v.name) !== v.value && shell.values.get(v.name) === v.value
  )
  const granted = after.some(
    v => v.shell && prior.get(v.name) !== v.value && shell.values.get(v.name) === v.value
  )
  if (retained && granted)
    throw new EnvironmentRefreshRequired('Shell 中同时存在变更前后的变量，请核对配置后重试。')
  const applied =
    !retained &&
    after.every(
      v => !v.shell || prior.get(v.name) === v.value || shell.values.get(v.name) === v.value
    )
  return applied
    ? snapshot(record.after, after, shell)
    : snapshot(JSON.stringify(before), before, shell)
}

export function environmentStore(runtime: LocalRuntime) {
  const client = configClient(runtime)
  const guard = runtime.createRequestGuard(runtime.status.deviceId!)
  const key = 'wework.mobile.environment.' + runtime.accountScope
  const generation = runtime.status.generation
  const read = async (signal?: AbortSignal) => {
    throwIfAborted(signal)
    guard()
    const [raw, shell] = await Promise.all([
      SecureStore.getItemAsync(key),
      readShellEnvironment(client),
    ])
    guard()
    const stored = raw === null ? [] : decodeRecord(raw)
    if (Array.isArray(stored)) return snapshot(raw, validate(stored, true), shell)
    const recovered = recover(stored, shell, generation)
    await SecureStore.setItemAsync(key, recovered.raw, options)
    return recovered
  }

  async function save(previous: Snapshot, next: Variable[]) {
    guard()
    if ((await SecureStore.getItemAsync(key)) !== previous.raw)
      throw new EnvironmentRefreshRequired('变量记录已变化，请重新读取。')
    guard()
    const entries = validate(next, true)
    const values = shellEdit(previous, entries)
    const raw = JSON.stringify(entries)
    if (!values) {
      if (raw !== previous.raw) await SecureStore.setItemAsync(key, raw, options)
      return { entries, shell: previous.shell, raw }
    }
    const version = previous.shell.version
    // Keep both possible ownership states in a single atomic keychain replacement.
    const pending = JSON.stringify({
      before: previous.entries,
      after: raw,
      version,
      generation,
    })
    await SecureStore.setItemAsync(key, pending, options)
    try {
      guard()
      await writeShellEnvironment(client, version, values)
    } catch (error) {
      if (!isCodexConfigConflict(error))
        throw new EnvironmentRefreshRequired('Shell 写入结果尚未确认，请重新读取。', {
          cause: error,
        })
      if (previous.raw == null) await SecureStore.deleteItemAsync(key)
      else await SecureStore.setItemAsync(key, previous.raw, options)
      throw new Error('本机配置已变化，请重新打开环境变量。')
    }
    try {
      await SecureStore.setItemAsync(key, raw, options)
      const shell = await readShellEnvironment(client)
      guard()
      return snapshot(raw, entries, shell)
    } catch (error) {
      throw new EnvironmentRefreshRequired('Shell 已更新，请重新读取变量。', { cause: error })
    }
  }
  return {
    read: (signal?: AbortSignal) => serialize(key, () => read(signal)),
    save: (previous: Snapshot, next: Variable[]) => serialize(key, () => save(previous, next)),
  }
}

export async function shareVariables(entries: Variable[]) {
  const [{ File, Paths }, { randomUUID }, { shareAsync }] = await Promise.all([
    import('expo-file-system'),
    import('expo-crypto'),
    import('expo-sharing'),
  ])
  const file = new File(Paths.cache, 'environment-' + randomUUID() + '.json')
  try {
    file.create()
    file.write(
      JSON.stringify(
        entries.map(({ name, value, note }) => ({ name, value, note })),
        null,
        2
      )
    )
    await shareAsync(file.uri, { mimeType: 'application/json', UTI: 'public.json' })
  } finally {
    if (file.exists) file.delete()
  }
}
