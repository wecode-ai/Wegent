import {
  requireValue,
  type Binding,
  type BrowserPost,
  type Definition,
  type Source,
  type State,
} from './contract'

function object(value: unknown): value is State {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function fieldName(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    /^[A-Za-z][\w-]{0,63}$/.test(key) &&
    !/^(constructor|prototype)$|password|secret|authorization|credential|cookie|api[_.-]?key|token/i.test(
      key
    )
  )
}
function scalar(type: unknown, value: unknown) {
  return type === 'number' ? Number.isFinite(value) : typeof value === type
}
function checkField(field: unknown) {
  requireValue(object(field))
  if ('fromBinding' in field) {
    requireValue(Object.keys(field).length === 1 && fieldName(field.fromBinding))
    return
  }
  requireValue(
    Object.keys(field).every(k => ['type', 'required', 'maxLength', 'array', 'enum'].includes(k))
  )
  requireValue(field.type === 'string' || field.type === 'number' || field.type === 'boolean')
  requireValue(field.required === undefined || typeof field.required === 'boolean')
  requireValue(field.array === undefined || field.array === 'repeat' || field.array === 'brackets')
  const size = field.maxLength
  requireValue(
    size === undefined ||
      (field.type === 'string' &&
        typeof size === 'number' &&
        Number.isSafeInteger(size) &&
        size > 0 &&
        size <= 8192)
  )
  if (field.enum !== undefined)
    requireValue(
      Array.isArray(field.enum) &&
        field.enum.length > 0 &&
        field.enum.length <= 64 &&
        field.enum.every(value => scalar(field.type, value))
    )
}

export function checkPost(row: State, sources: Map<string, Source>) {
  requireValue(
    Object.keys(row).every(k =>
      [
        'kind',
        'id',
        'sourceId',
        'path',
        'encoding',
        'fields',
        'account',
        'resultFields',
        'review',
      ].includes(k)
    )
  )
  const source = typeof row.sourceId === 'string' && sources.get(row.sourceId)
  requireValue(source && source.kind === 'browser' && source.access === 'site', 'permission')
  const path = row.path
  requireValue(
    typeof path === 'string' &&
      path.length <= 2048 &&
      /^\/[\w./~-]*$/.test(path) &&
      !path.includes('//') &&
      new URL(path, source.url).pathname === path,
    'invalidURL'
  )
  requireValue(row.encoding === 'form' || row.encoding === 'json')
  const account = row.account
  requireValue(
    object(account) &&
      fieldName(account.fromBinding) &&
      typeof account.selector === 'string' &&
      account.selector.trim() &&
      account.selector.length <= 512 &&
      (account.attribute === undefined || fieldName(account.attribute)) &&
      Object.keys(account).every(k => ['selector', 'attribute', 'fromBinding'].includes(k))
  )
  requireValue(object(row.fields) && Object.keys(row.fields).length <= 64)
  for (const [key, field] of Object.entries(row.fields)) {
    requireValue(fieldName(key))
    checkField(field)
  }
  const result = row.resultFields
  requireValue(
    result === undefined ||
      (Array.isArray(result) &&
        result.length <= 16 &&
        result.every(key => typeof key === 'string' && fieldName(key.replace(/\.length$/, ''))))
  )
}

export function actionTargets(
  def: Definition,
  sources?: ReadonlyMap<string, { kind: string; url?: string }>
) {
  return new Map<string, { url: string; post?: BrowserPost }>(
    def.actions?.map(action => {
      if (action.kind !== 'browserPost')
        return [action.id, { url: action.url, post: undefined }] as const
      sources ??= new Map(def.sources?.map(s => [s.id, s]))
      const base = sources.get(action.sourceId)?.url
      return [action.id, { url: new URL(action.path, base).href, post: action }] as const
    })
  )
}

export function postSettings(def: Definition) {
  const keys = new Set<string>()
  for (const action of def.actions ?? []) {
    if (action.kind !== 'browserPost') continue
    keys.add(action.account.fromBinding)
    for (const field of Object.values(action.fields))
      if ('fromBinding' in field) keys.add(field.fromBinding)
  }
  return Array.from(keys)
}

// Resolve the approved body before preview and confirmation. Program output cannot set bound fields.
export function postBody(post: BrowserPost, input: unknown, binding: Binding) {
  requireValue(
    object(input) && Object.keys(input).every(key => Object.hasOwn(post.fields, key)),
    'arguments'
  )
  const body: State = {}
  for (const [name, field] of Object.entries(post.fields)) {
    if ('fromBinding' in field) {
      requireValue(
        !Object.hasOwn(input, name) && binding.postValues?.[field.fromBinding],
        'permission'
      )
      body[name] = binding.postValues[field.fromBinding]
    } else if (!Object.hasOwn(input, name)) {
      requireValue(!field.required, 'arguments')
    } else {
      const value = input[name]
      const items = field.array ? value : [value]
      requireValue(Array.isArray(items) && items.length && items.length <= 128, 'arguments')
      for (const item of items)
        requireValue(
          scalar(field.type, item) &&
            (!field.enum || field.enum.includes(item)) &&
            (typeof item !== 'string' || item.length <= (field.maxLength ?? 8192)),
          'arguments'
        )
      body[name] = value
    }
  }
  return body
}
