import { authorize, approve, revoke, readTool, commitGrants } from './project-mcp.js'
import { projectStorage, check, enabledPrograms, clearProgramWatch } from './project-storage.js'

const limit = 2 * 1024 * 1024
async function readText(stream) {
  if (!stream) return ''
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    check(size <= limit, 'limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}
function endpoint(input, write = false) {
  const url = new URL(input)
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  check(url.protocol === 'https:' || (url.protocol === 'http:' && (!write || local)), 'invalidURL')
  check(
    !url.username &&
      !url.password &&
      !url.hash &&
      !['169.254.169.254', 'metadata.google.internal', '[fd00:ec2::254]'].includes(url.hostname),
    'invalidURL'
  )
  url.searchParams.forEach((_, key) =>
    check(
      !/password|secret|authorization|credential|cookie|api[_.-]?key|token/i.test(key),
      'invalidURL'
    )
  )
  return url
}

async function sendEvent(url, event, signal) {
  const response = await fetch(endpoint(url, true), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': event.eventId },
    redirect: 'error',
    credentials: 'omit',
    body: JSON.stringify(event),
    signal,
  })
  await response.body?.cancel()
  check(response.ok, 'unconfirmed')
}

async function readSource(body, signal, vault) {
  const { source, args } = body
  const url = endpoint(source.url, source.auth === 'device')
  if (source.kind === 'http') {
    check(!Object.keys(args ?? {}).length, 'arguments')
    const result = await fetch(url, {
      signal,
      redirect: 'error',
      credentials: 'omit',
      headers: { Accept: !source.format || source.format === 'json' ? 'application/json' : '*/*' },
    })
    const denied = [401, 403].includes(result.status)
    if (denied || (!result.ok && source.format !== 'response')) {
      await result.body?.cancel()
      check(false, denied ? 'auth' : 'read')
    }
    const body = await readText(result.body)
    if (source.format === 'text') return body
    if (source.format === 'response')
      return { status: result.status, type: result.headers.get('content-type') ?? '', body }
    try {
      return JSON.parse(body)
    } catch {
      check(false, 'read')
    }
  }
  check(source.kind === 'mcp')
  return readTool(vault, body, url.href, signal)
}

async function updateBinding(root, store, body, vault) {
  const previous = body.revision ? await store.get(body) : undefined
  const result = await store.mutate(body, publish => commitGrants(vault, body, publish))
  if (previous) await clearProgramWatch(root, body)
  const retained = new Set(Object.values(result?.mcp ?? {}))
  for (const ref of new Set(Object.values(previous?.mcp ?? {}))) {
    if (!retained.has(ref)) await revoke(vault, body, ref)
  }
  return result
}

export async function projectOperation(root, body, signal, vault, browserPost) {
  signal.throwIfAborted()
  const store = projectStorage(root, body.scope, signal)
  switch (body.op) {
    case 'authorizeMcp':
      return authorize(vault, body, endpoint(body.endpoint.url, true).href, signal)
    case 'approveMcp':
      return store.withProgram(body.id, () => approve(vault, body, signal))
    case 'revokeMcp':
      return store.withProgram(body.id, () => revoke(vault, body, body.ref))
    case 'read':
      return readSource(body, signal, vault)
    case 'watches':
      return enabledPrograms(root, body.scope, signal)
    case 'watching':
      return store.watching(body)
    case 'watch':
      return store.watch(body)
    case 'list':
      return store.list(body)
    case 'get':
      return store.get(body)
    case 'save':
    case 'remove':
      return updateBinding(root, store, body, vault)
    case 'commit':
      return store.commit(body)
    case 'checkpoint':
      return store.checkpoint(body)
    case 'finish':
      return store.finish(body)
    case 'postResult':
      return store.postResult(body)
    case 'receipt':
      return store.receiptStatus(body)
    case 'links':
      return store.links(body)
    case 'receipts':
      return store.receipts(body)
    case 'deliver':
      return store.deliver(body, (url, event) => sendEvent(url, event, signal), browserPost)
    default:
      check(false)
  }
}
export async function serveProject(req, res, root, vault, browserPost) {
  const cancel = new AbortController()
  res.once('close', () => cancel.abort())
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(60000)])
  const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' }
  try {
    check(
      req.method === 'POST' && req.headers['content-type']?.split(';')[0] === 'application/json',
      'permission'
    )
    const result = await projectOperation(
      root,
      JSON.parse(await readText(req)),
      signal,
      vault,
      browserPost
    )
    const payload = JSON.stringify({ result })
    check(Buffer.byteLength(payload) <= limit, 'limit')
    res.writeHead(200, headers).end(payload)
  } catch (error) {
    if (res.destroyed || res.writableEnded) return
    const code =
      error?.integrationCode ??
      (error?.code === 'connection_auth_required'
        ? 'auth'
        : error?.code === 'connection_tool_denied'
          ? 'permission'
          : 'read')
    res.writeHead(400, headers).end(JSON.stringify({ error: code }))
  }
}
