import type { CustomMcpConfig, CustomMcpService } from '../../../../src/providers/mcpContracts'

export const transportFields = {
  stdio: ['command', 'args', 'env', 'env_vars', 'cwd'],
  http: ['url', 'bearer_token_env_var', 'http_headers', 'env_http_headers'],
} as const
export const rowLabels = {
  args: ['argument'],
  env: ['variable', 'value'],
  env_vars: ['variable'],
  http_headers: ['header', 'value'],
  env_http_headers: ['header', 'variable'],
} as const

export type McpTransport = keyof typeof transportFields
export type McpRowGroup = keyof typeof rowLabels
type Field = (typeof transportFields)[McpTransport][number]
export type McpField = Exclude<Field, McpRowGroup>

export function isRowGroup(field: Field): field is McpRowGroup {
  return Object.hasOwn(rowLabels, field)
}

export interface McpFormIssue {
  field?: string
  code:
    | 'invalid_url'
    | 'invalid_env'
    | 'invalid_header'
    | 'duplicate_env'
    | 'duplicate_header'
    | ReturnType<CustomMcpService['errorCode']>
}

export interface McpRow {
  id: string
  group: McpRowGroup
  stored: boolean
  key: string
  value: string
}

const invalidVariable = (name: string) => !name || name.includes('=') || name.includes('\0')

function canParseUrl(value: string) {
  try {
    return Boolean(new URL(value).hostname)
  } catch {
    return false
  }
}

function validate(row: McpRow): McpFormIssue | undefined {
  const { id: field, group, key, value } = row
  if (group === 'args' || (!key && !value)) return
  if (group === 'env' || group === 'env_vars') {
    if (invalidVariable(key)) return { field, code: 'invalid_env' }
  } else {
    if (!/^[!#$%&'*+.^_\x60|~\w-]+$/.test(key)) return { field, code: 'invalid_header' }
    if (group === 'env_http_headers' && invalidVariable(value)) {
      return { field: field + '-value', code: 'invalid_env' }
    }
  }
}

// A draft owns one transport. Index edited keys as they change so typing never
// serializes the form or reads the other transport's credentials.
export function createMcpDraft(
  transport: McpTransport,
  original: CustomMcpConfig = {},
  options: { emptyRows?: boolean } = {}
) {
  const http = transport === 'http'
  const initial = {
    command: original.command ?? '',
    cwd: original.cwd ?? '',
    url: original.url ?? '',
    bearer_token_env_var: original.bearer_token_env_var ?? '',
  }
  const fields = { ...initial }
  const rows = new Map<McpRowGroup, Map<string, McpRow>>()
  const keys = new Map<string, Set<string>>()
  const duplicates = new Map<string, McpFormIssue>()
  const issues = new Map<string, McpFormIssue>()
  const changes = new Set<string>()
  let sequence = 0

  function index(key: string, field: string, add: boolean) {
    if (!key) return
    const name = http ? key.toLowerCase() : key
    const matches = keys.get(name) ?? new Set<string>()
    if (add) matches.add(field)
    else matches.delete(field)
    if (matches.size) keys.set(name, matches)
    else keys.delete(name)
    if (matches.size > 1) {
      const [, duplicate] = matches
      duplicates.set(name, { field: duplicate, code: http ? 'duplicate_header' : 'duplicate_env' })
    } else duplicates.delete(name)
  }

  function add(group: McpRowGroup, key?: string, value = '') {
    const row = {
      id: group + '-' + sequence++,
      group,
      key: key ?? '',
      value,
      stored: key !== undefined,
    }
    const groupRows = rows.get(group) ?? new Map<string, McpRow>()
    groupRows.set(row.id, row)
    rows.set(group, groupRows)
    if (group !== 'args') index(row.key, row.id, true)
    const issue = validate(row)
    if (issue) issues.set(row.id, issue)
    return row
  }

  if (http && fields.bearer_token_env_var) index('authorization', 'bearer_token_env_var', true)
  for (const group of transportFields[transport]) {
    if (!isRowGroup(group)) continue
    const values = original[group]
    if (Array.isArray(values)) {
      for (const key of values) add(group, key)
    } else if (values) {
      for (const [key, value] of Object.entries(values)) add(group, key, value)
    }
    if (!rows.has(group)) {
      if (options.emptyRows === false) rows.set(group, new Map())
      else add(group)
    }
  }

  function editRow(row: McpRow, part: 'key' | 'value', input: string) {
    const { group, id } = row
    const groupRows = rows.get(group)!
    const previous = groupRows.get(id)!
    const trim = group !== 'args' && (part === 'key' || group === 'env_http_headers')
    const next = { ...previous, [part]: trim ? input.trim() : input }
    if (group !== 'args' && next.key !== previous.key) {
      index(previous.key, id, false)
      index(next.key, id, true)
    }
    groupRows.set(id, next)
    const issue = validate(next)
    if (issue) issues.set(id, issue)
    else issues.delete(id)
    if (next.key === row.key && next.value === row.value) changes.delete(id)
    else changes.add(id)
  }

  function remove(row: McpRow) {
    const groupRows = rows.get(row.group)!
    if (row.group !== 'args') index(groupRows.get(row.id)!.key, row.id, false)
    groupRows.delete(row.id)
    issues.delete(row.id)
    if (row.stored) changes.add(row.id)
    else changes.delete(row.id)
  }

  function set(field: McpField, value: string) {
    const next = value.trim()
    if (field === 'bearer_token_env_var') {
      index('authorization', field, !!next)
      if (next && invalidVariable(next)) issues.set(field, { field, code: 'invalid_env' })
      else issues.delete(field)
    }
    if (field === 'url') {
      if (next && (!/^https?:\/\//i.test(next) || !canParseUrl(next)))
        issues.set(field, { field, code: 'invalid_url' })
      else issues.delete(field)
    }
    fields[field] = next
    if (next === initial[field]) changes.delete(field)
    else changes.add(field)
  }

  function config(): CustomMcpConfig {
    const result: CustomMcpConfig = http ? { url: fields.url } : { command: fields.command }
    if (!http && fields.cwd) result.cwd = fields.cwd
    if (http && fields.bearer_token_env_var)
      result.bearer_token_env_var = fields.bearer_token_env_var
    for (const [group, entries] of rows) {
      // A saved empty positional argument still occupies a slot in argv.
      const values = Array.from(entries.values()).filter(
        row => row.key || (group === 'args' && row.stored)
      )
      if (!values.length) continue
      if (group === 'args' || group === 'env_vars') result[group] = values.map(row => row.key)
      else result[group] = Object.fromEntries(values.map(row => [row.key, row.value]))
    }
    return result
  }

  return {
    add,
    remove,
    editRow,
    set,
    config,
    rows: (group: McpRowGroup) => Array.from(rows.get(group)!.values()),
    get changed() {
      return changes.size > 0
    },
    get issue(): McpFormIssue | undefined {
      return duplicates.values().next().value ?? issues.values().next().value
    },
    get valid() {
      return !!(http ? fields.url : fields.command) && !issues.size && !duplicates.size
    },
  }
}

export type McpDraft = ReturnType<typeof createMcpDraft>
