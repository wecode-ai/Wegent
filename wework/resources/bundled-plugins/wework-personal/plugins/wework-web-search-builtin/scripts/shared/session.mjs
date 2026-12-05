import { execFile } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import path from 'node:path'

export class SettingsRequestError extends Error {
  constructor(code, reason) {
    super('The local settings request is invalid.')
    this.code = code
    this.reason = reason
  }
}

export function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

export async function readBody(request, maximum = 64 * 1024) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new SettingsRequestError('invalid_request', 'json_invalid')
  }
  const chunks = []
  let bytes = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > maximum) {
      request.pause()
      throw new SettingsRequestError('invalid_request', 'request_too_large')
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new SettingsRequestError('invalid_request', 'json_invalid')
  }
}

function tokenMatches(received, expected) {
  if (typeof received !== 'string') return false
  const actual = Buffer.from(received)
  const desired = Buffer.from(expected)
  return actual.length === desired.length && timingSafeEqual(actual, desired)
}

function securityHeaders(response, nonce) {
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`
  )
}

export async function launchBrowser(url, signal) {
  const [program, args] =
    process.platform === 'darwin'
      ? ['/usr/bin/open', [url]]
      : process.platform === 'win32'
        ? [
            path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'),
            ['url.dll,FileProtocolHandler', url],
          ]
        : ['xdg-open', [url]]
  await new Promise((resolve, reject) => {
    execFile(
      program,
      args,
      { timeout: 10_000, windowsHide: true, detached: process.platform !== 'win32', signal },
      error => {
        if (error) reject(new Error('The local settings page could not be opened.'))
        else resolve()
      }
    )
  })
}

function listenForOpenCommands(input, reopen, cancel, invalid) {
  const command = Buffer.from('open\n')
  let offset = 0
  const receive = chunk => {
    for (const byte of chunk) {
      if (byte !== command[offset]) {
        invalid()
        return
      }
      offset += 1
      if (offset === command.length) {
        offset = 0
        reopen()
      }
    }
  }
  input.on('data', receive)
  input.once('end', cancel)
  input.once('close', cancel)
  input.once('error', cancel)
  return () => {
    input.removeListener('data', receive)
    input.removeListener('end', cancel)
    input.removeListener('close', cancel)
    input.removeListener('error', cancel)
    input.destroy()
  }
}

export async function runManagedSettings(
  startSettings,
  { openBrowser = launchBrowser, input = process.stdin } = {}
) {
  const owner = new AbortController()
  let failure
  let ready
  const endpoint = new Promise(resolve => {
    ready = resolve
  })
  let opening = Promise.resolve()
  const open = (url, signal) => {
    const work = opening.then(async () => {
      if (owner.signal.aborted || signal.aborted) return
      await openBrowser(url, signal)
      if (!owner.signal.aborted && !signal.aborted) {
        process.stdout.write('{"status":"opened"}\n')
      }
    })
    opening = work.catch(() => {})
    return work.catch(error => {
      if (!signal.aborted) {
        failure = 'The local settings page could not be opened. Reopen settings from Wework.'
        owner.abort()
      }
      throw error
    })
  }
  const stopControl = listenForOpenCommands(
    input,
    () => {
      void endpoint.then(({ url, signal }) => open(url, signal)).catch(() => {})
    },
    () => owner.abort(),
    () => {
      failure = 'The local settings control request is invalid. Reopen settings from Wework.'
      owner.abort()
    }
  )
  try {
    const result = await startSettings({
      signal: owner.signal,
      openBrowser: (url, signal) => {
        const work = open(url, signal)
        ready({ url, signal })
        return work
      },
    })
    return failure ? { status: 'error', hint: failure } : result
  } finally {
    stopControl()
    owner.abort()
    await opening
  }
}

async function handleRequest(request, response, session) {
  const expected = new URL(session.origin)
  if (
    request.headers.host !== expected.host ||
    (request.headers.origin && request.headers.origin !== session.origin)
  ) {
    sendJson(response, 403, session.error('request_forbidden'))
    return
  }
  if (request.method === 'GET' && request.url === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(
      session.html
        .replaceAll('__NONCE__', session.nonce)
        .replaceAll('__EXPIRES_AT__', String(session.expiresAt))
    )
    return
  }
  if (request.method === 'GET' && Object.hasOwn(session.assets, request.url)) {
    response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
    response.end(session.assets[request.url])
    return
  }
  if (
    !tokenMatches(request.headers[session.headerName], session.token) ||
    (request.method === 'POST' && request.headers.origin !== session.origin)
  ) {
    sendJson(
      response,
      403,
      session.error(
        request.method === 'POST' && request.headers.origin !== session.origin
          ? 'request_forbidden'
          : 'session_expired'
      )
    )
    return
  }
  await session.onRequest(request, response, { finish: session.finish, signal: session.signal })
}

export async function startLocalSettings({
  html,
  assets = {},
  headerName,
  onRequest,
  error,
  openBrowser = launchBrowser,
  timeoutMs = 5 * 60 * 1000,
  signal,
  settled = () => {},
  messages = {},
}) {
  const token = randomBytes(32).toString('hex')
  const nonce = randomBytes(18).toString('base64')
  const expiresAt = timeoutMs === null ? null : Date.now() + timeoutMs
  const browser = new AbortController()
  const sockets = new Set()
  let finish
  let completed = false
  const outcome = new Promise(resolve => {
    finish = result => {
      if (completed) return
      completed = true
      resolve(result)
    }
  })
  let origin
  const server = createServer((request, response) => {
    securityHeaders(response, nonce)
    void handleRequest(request, response, {
      origin,
      token,
      nonce,
      html,
      assets,
      expiresAt,
      finish,
      onRequest,
      headerName: headerName.toLowerCase(),
      error,
      signal: browser.signal,
    }).catch(failure => {
      if (response.headersSent) {
        response.destroy()
        return
      }
      if (failure instanceof SettingsRequestError && failure.reason === 'request_too_large') {
        const socket = request.socket
        response.setHeader('Connection', 'close')
        response.once('finish', () => socket.destroy())
      }
      sendJson(response, 400, error(failure))
    })
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  const cancel = () =>
    finish({ status: 'cancelled', ...(messages.cancelled ? { hint: messages.cancelled } : {}) })
  const timer =
    timeoutMs === null
      ? undefined
      : setTimeout(
          () =>
            finish({ status: 'expired', ...(messages.expired ? { hint: messages.expired } : {}) }),
          timeoutMs
        )
  process.once('SIGTERM', cancel)
  process.once('SIGINT', cancel)
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    if (signal?.aborted) {
      cancel()
      return await outcome
    }
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    origin = `http://127.0.0.1:${server.address().port}`
    const opened = await Promise.race([
      Promise.resolve(openBrowser(`${origin}/#${token}`, browser.signal)).then(() => null),
      outcome.then(result => ({ result })),
    ])
    if (opened) return opened.result
    return await outcome
  } catch {
    return {
      status: 'error',
      hint:
        messages.error ||
        'The local settings page could not be opened. Check the system browser and try again.',
    }
  } finally {
    clearTimeout(timer)
    browser.abort()
    process.removeListener('SIGTERM', cancel)
    process.removeListener('SIGINT', cancel)
    signal?.removeEventListener('abort', cancel)
    server.close()
    for (const socket of sockets) socket.destroy()
    await settled()
  }
}
