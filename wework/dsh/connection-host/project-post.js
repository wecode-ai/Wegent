// The renderer supplies a proposal. Rebuild the request from the installed grant at the device boundary.
function allow(condition) {
  if (!condition) throw Object.assign(new Error('permission'), { integrationCode: 'permission' })
}
function name(value) {
  return (
    typeof value === 'string' &&
    /^[A-Za-z][\w-]{0,63}$/.test(value) &&
    !/^(constructor|prototype)$|password|secret|authorization|credential|cookie|api[_.-]?key|token/i.test(
      value
    )
  )
}
function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
}

export function postGrant(action, sources, values) {
  const { path, fields, sourceId, encoding, account, resultFields = [] } = action
  const source = sources.get(sourceId)
  allow(source?.kind === 'browser' && source.access === 'site' && action.url === undefined)
  const start = new URL(source.url)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(start.hostname)
  allow(
    !start.username &&
      !start.password &&
      (start.protocol === 'https:' || (local && start.protocol === 'http:'))
  )
  allow(
    typeof path === 'string' &&
      path.length <= 2048 &&
      /^\/[\w./~-]*$/.test(path) &&
      !path.includes('//') &&
      new URL(path, start).pathname === path
  )
  allow(encoding === 'form' || encoding === 'json')
  allow(
    Array.isArray(resultFields) &&
      resultFields.length <= 16 &&
      resultFields.every(key => typeof key === 'string' && name(key.replace(/\.length$/, '')))
  )
  function bound(key) {
    const value = values?.[key]
    allow(name(key) && typeof value === 'string' && value.trim() && value.length <= 256)
    return value
  }
  allow(
    record(account) &&
      typeof account.selector === 'string' &&
      account.selector.trim() &&
      account.selector.length <= 512 &&
      (account.attribute === undefined || name(account.attribute))
  )
  const expected = bound(account.fromBinding)
  allow(record(fields) && Object.keys(fields).length <= 64)
  const rules = new Map()
  for (const [key, rule] of Object.entries(fields)) {
    allow(name(key) && record(rule))
    if (Object.hasOwn(rule, 'fromBinding')) {
      rules.set(key, { fixed: bound(rule.fromBinding) })
    } else {
      allow(['number', 'boolean', 'string'].includes(rule.type))
      allow(rule.required === undefined || typeof rule.required === 'boolean')
      allow(rule.array === undefined || ['repeat', 'brackets'].includes(rule.array))
      allow(
        rule.maxLength === undefined ||
          (Number.isSafeInteger(rule.maxLength) && rule.maxLength > 0 && rule.maxLength <= 8192)
      )
      allow(
        rule.enum === undefined ||
          (Array.isArray(rule.enum) && rule.enum.length > 0 && rule.enum.length <= 64)
      )
      rules.set(key, { ...rule, fixed: undefined, allowed: rule.enum && new Set(rule.enum) })
    }
  }
  const target = {
    source: start.href,
    path,
    encoding,
    resultFields,
    account: { selector: account.selector, attribute: account.attribute, expected },
  }
  return { target, rules }
}

export function preparePost({ target, rules }, body) {
  allow(record(body) && Object.keys(body).every(key => rules.has(key)))
  const form = target.encoding === 'form' ? new URLSearchParams() : null
  for (const [key, rule] of rules) {
    if (!Object.hasOwn(body, key)) {
      allow(!rule.required && rule.fixed === undefined)
      continue
    }
    const items = rule.array ? body[key] : [body[key]]
    allow(Array.isArray(items) && items.length > 0 && items.length <= 128)
    for (const value of items) {
      if (rule.fixed !== undefined) allow(value === rule.fixed)
      else {
        allow(typeof value === rule.type && (!rule.allowed || rule.allowed.has(value)))
        if (rule.type === 'string') allow(value.length <= (rule.maxLength ?? 8192))
        if (rule.type === 'number') allow(Number.isFinite(value))
      }
      if (form) form.append(rule.array === 'brackets' ? key + '[]' : key, String(value))
    }
  }
  const payload = form ? form.toString() : JSON.stringify(body)
  allow(Buffer.byteLength(payload) <= 256 * 1024)
  return { ...target, payload }
}
