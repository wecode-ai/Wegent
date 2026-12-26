import { randomUUID } from 'node:crypto'
import { withTimeout } from './browser-operation-timeout.js'
import { createSourcePage } from './project-source-page.js'

interface PostRequest {
  batch: string
  keepPage: boolean
  source: string
  path: string
  encoding: 'form' | 'json'
  account: { selector: string; attribute?: string; expected: string }
  payload: string
  resultFields: string[]
}

function valid(input: Record<string, unknown>): boolean {
  const { source, path, account, encoding, payload, resultFields } = input
  if (typeof input.batch !== 'string' || !/^[a-f0-9]{64}$/.test(input.batch)) return false
  if (
    typeof source !== 'string' ||
    !URL.canParse(source) ||
    typeof path !== 'string' ||
    !/^\/[\w./~-]*$/.test(path) ||
    path.includes('//')
  )
    return false
  const target = new URL(path, source)
  if (target.origin !== new URL(source).origin || target.pathname !== path) return false
  return (
    (encoding === 'form' || encoding === 'json') &&
    typeof payload === 'string' &&
    Buffer.byteLength(payload) <= 256 * 1024 &&
    !!account &&
    typeof account === 'object' &&
    'expected' in account &&
    typeof account.expected === 'string' &&
    !!account.expected.trim() &&
    'selector' in account &&
    typeof account.selector === 'string' &&
    !!account.selector.trim() &&
    Array.isArray(resultFields) &&
    resultFields.length <= 16 &&
    resultFields.every(
      key => typeof key === 'string' && /^[a-zA-Z][\w-]{0,63}(?:\.length)?$/.test(key)
    )
  )
}

// Serialized into an isolated world. Check the account and start fetch in the same turn.
// Neither response headers nor unselected response data cross the browser boundary.
export async function postResource(input: PostRequest) {
  const { source, path, encoding, payload, account, resultFields } = input
  const blocked = { notSent: true, error: 'browserAccount' }
  if (location.href !== source) return blocked
  try {
    const nodes = document.querySelectorAll(account.selector)
    if (nodes.length !== 1) return blocked
    const value = account.attribute
      ? nodes[0].getAttribute(account.attribute)
      : nodes[0].textContent
    if (value?.trim() !== account.expected) return blocked
  } catch {
    return blocked
  }
  const response = await fetch(new URL(path, location.origin), {
    method: 'POST',
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: {
      'Content-Type':
        encoding === 'json'
          ? 'application/json'
          : 'application/x-www-form-urlencoded;charset=UTF-8',
    },
    body: payload,
  })
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  const json = type === 'application/json' || type?.endsWith('+json')
  // Some form endpoints return JSON as text. Only confirm a declared array count
  // after parsing the bounded body as a JSON object, never by the HTTP status alone.
  const countFromText =
    (type === 'text/plain' || type === 'text/html') && resultFields.some(k => k.endsWith('.length'))
  if (
    !response.ok ||
    response.redirected ||
    (!json && !countFromText && (resultFields.length || response.status !== 204))
  ) {
    await response.body?.cancel()
    return { error: 'unconfirmed' }
  }
  const fields: Record<string, unknown> = {}
  if (resultFields.length) {
    const reader = response.body?.getReader()
    if (!reader) return { error: 'unconfirmed' }
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let text = ''
    let size = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 1024 * 1024) {
        await reader.cancel()
        return { error: 'unconfirmed' }
      }
      text += decoder.decode(value, { stream: true })
    }
    let data
    try {
      data = JSON.parse(text + decoder.decode())
    } catch {
      return { error: 'unconfirmed' }
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'unconfirmed' }
    for (const key of resultFields) {
      if (key.endsWith('.length')) {
        const name = key.slice(0, -7)
        if (!Object.hasOwn(data, name) || !Array.isArray(data[name]))
          return { error: 'unconfirmed' }
        fields[key] = data[name].length
        continue
      }
      if (!Object.hasOwn(data, key)) continue
      const value = data[key]
      if (
        value === null ||
        typeof value === 'boolean' ||
        Number.isFinite(value) ||
        (typeof value === 'string' && value.length <= 256)
      )
        fields[key] = value
    }
    if (!Object.keys(fields).length) return { error: 'unconfirmed' }
  } else await response.body?.cancel()
  return { result: { httpStatus: response.status, fields } }
}

type Page = ReturnType<typeof createSourcePage>
type ActivePage = { page: Page; current: () => boolean }
type Prepared = ActivePage & { input: PostRequest; timer: ReturnType<typeof setTimeout> }
const prepared = new Map<string, Prepared>()
let idle: (ActivePage & { batch: string; timer: ReturnType<typeof setTimeout> }) | undefined
const blocked = { notSent: true, error: 'browserBlocked' }

function releaseIdle() {
  if (!idle) return
  clearTimeout(idle.timer)
  idle.page.close()
  idle = undefined
}

async function prepare(input: PostRequest) {
  let page: Page | undefined
  try {
    let current: () => boolean
    if (idle && idle.batch === input.batch && idle.current()) {
      clearTimeout(idle.timer)
      page = idle.page
      current = idle.current
      idle = undefined
    } else {
      releaseIdle()
      page = createSourcePage(input.source, false)
      await withTimeout(page.open(), 15000, 'Browser POST navigation deadline')
      current = page.trackSession()
    }
    const ticket = randomUUID()
    const timer = setTimeout(() => {
      prepared.delete(ticket)
      page?.close()
    }, 5000)
    prepared.set(ticket, { page, current, input, timer })
    return { ticket }
  } catch {
    page?.close()
    return blocked
  }
}

// Only the private device pipe can consume this one-shot ticket. No caller-supplied request at commit.
export async function projectPost(params: Record<string, unknown>) {
  if (params.phase === 'prepare') {
    const request = params.request
    if (!request || typeof request !== 'object' || !valid(request as Record<string, unknown>))
      return blocked
    return prepare(request as PostRequest)
  }
  const ticket = typeof params.ticket === 'string' ? params.ticket : ''
  const entry = prepared.get(ticket)
  if (!entry) return blocked
  prepared.delete(ticket)
  clearTimeout(entry.timer)
  const { page, current, input } = entry
  let retained = false
  try {
    if (params.phase !== 'send' || !current()) return blocked
    const code = '(' + postResource.toString() + ')(' + JSON.stringify(input) + ')'
    const result = await withTimeout(page.evaluate(code), 15000, 'Browser POST deadline')
    if (result && typeof result === 'object') {
      if ('error' in result && result.error === 'browserBlocked') return blocked
      if ('result' in result && input.keepPage && current()) {
        releaseIdle()
        idle = { page, current, batch: input.batch, timer: setTimeout(releaseIdle, 3000) }
        retained = true
      }
    }
    return result
  } catch {
    return { error: 'unconfirmed' }
  } finally {
    if (!retained) page.close()
  }
}
