import * as SecureStore from 'expo-secure-store'
import {
  readShellEnvironment,
  writeShellEnvironment,
  isCodexConfigConflict,
} from '../../../wework/src/providers/codex/shellEnvironment'
import type { LocalRuntime } from './localRuntime'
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

export function environmentStore(runtime: LocalRuntime) {
  const client = configClient(runtime)
  const guard = runtime.createRequestGuard(runtime.status.deviceId!)
  const key = 'wework.mobile.environment.' + runtime.accountScope
  const read = async () => {
    const [raw, shell] = await Promise.all([
      SecureStore.getItemAsync(key),
      readShellEnvironment(client),
    ])
    guard()
    let stored: unknown = []
    if (raw !== null)
      try {
        stored = JSON.parse(raw)
      } catch {
        throw new Error('本机变量记录损坏，未覆盖原数据。')
      }
    const entries = validate(stored, true).map(v => ({
      ...v,
      shell: v.shell && shell.values.get(v.name) === v.value,
    }))
    return { entries, shell, raw }
  }
  async function save(previous: Awaited<ReturnType<typeof read>>, next: Variable[]) {
    guard()
    validate(next)
    const values = new Map(previous.shell.values)
    let changed = false
    const owned = new Set(previous.entries.filter(v => v.shell).map(v => v.name))
    const enabled = new Map(next.filter(row => row.shell).map(row => [row.name, row.value]))
    for (const row of previous.entries) {
      if (row.shell && !enabled.has(row.name)) {
        values.delete(row.name)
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
    const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }
    const raw = JSON.stringify(next)
    if (raw !== previous.raw) await SecureStore.setItemAsync(key, raw, options)
    if (changed) {
      try {
        guard()
        await writeShellEnvironment(client, previous.shell.version, values)
      } catch (error) {
        if (raw !== previous.raw) {
          if (previous.raw == null) await SecureStore.deleteItemAsync(key)
          else await SecureStore.setItemAsync(key, previous.raw, options)
        }
        if (isCodexConfigConflict(error)) throw new Error('本机配置已变化，请重新打开环境变量。')
        throw error
      }
    }
    return changed ? read() : { entries: next, shell: previous.shell, raw }
  }
  return { read, save }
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
