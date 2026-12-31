// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import type { Duplex } from 'node:stream'

export const ideOrigin = 'https://proxy.example.org'
export const webOrigin = 'https://web.example.org'
const port = 18443
const runner = process.env.E2E_BROWSER_HOST_GATEWAY
const mappings = [
  ...[ideOrigin, webOrigin].map(origin => `MAP ${new URL(origin).host} 127.0.0.1:${port}`),
  ...(runner ? [`MAP localhost ${runner}`] : []),
]
export const ideResolver = '--host-resolver-rules=' + mappings.join(',')

// The public distribution returns direct device URLs. Publish those real sessions
// through the same TLS edge that strips the device prefix on the way in.
async function publishSession(upstream: IncomingMessage, res: ServerResponse, base: string) {
  const session = JSON.parse(await text(upstream))
  const url = new URL(session.url)
  if (url.protocol !== 'http:' || !url.pathname.startsWith('/s/code-')) {
    throw new Error('Expected a direct code-server session')
  }
  session.url = base + url.pathname + url.search
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(session))
}

// Pin only this worker's ephemeral certificate for both sides of the redirect.
export async function createIdeCertificate() {
  const root = await mkdtemp(join(tmpdir(), 'wegent-ide-tls-'))
  try {
    const file = join(root, 'edge.key')
    const names = [ideOrigin, webOrigin].map(origin => 'DNS:' + new URL(origin).hostname)
    const cert = execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=proxy.example.org',
        '-addext',
        'subjectAltName=' + names.join(','),
        '-keyout',
        file,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    )
    const publicKey = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })
    const pin = createHash('sha256').update(publicKey).digest('base64')
    return { key: await readFile(file), cert, pin }
  } finally {
    await rm(root, { recursive: true })
  }
}

export type IdeCertificate = Awaited<ReturnType<typeof createIdeCertificate>>

export async function startIdeProxy(tls: IdeCertificate, device: string, gateway: URL) {
  const prefix = '/' + device
  const frontend = new URL(process.env.E2E_BASE_URL || 'http://localhost:3000')
  const server = createServer({ key: tls.key, cert: tls.cert })
  const sockets = new Set<Duplex>()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  let rejectCookies = false
  let launches = 0

  function forward(req: IncomingMessage, res?: ServerResponse, socket?: Duplex, head?: Buffer) {
    const path = req.url || '/'
    const ide = req.headers.host === new URL(ideOrigin).host
    if (ide ? !path.startsWith(prefix + '/') : req.headers.host !== new URL(webOrigin).host) {
      res?.writeHead(404).end()
      socket?.destroy()
      return
    }
    const headers = { ...req.headers, 'accept-encoding': 'identity' }
    if (ide) {
      Object.assign(headers, {
        'x-forwarded-host': req.headers.host,
        'x-forwarded-proto': 'https',
        'x-forwarded-prefix': prefix,
        forwarded: 'host=' + req.headers.host + ';proto=https',
      })
    }
    const outgoing = request(ide ? gateway.origin : frontend.origin, {
      method: req.method,
      headers,
      path: ide ? path.slice(prefix.length) : path,
    })
    outgoing.on('error', () => {
      res?.destroy()
      socket?.destroy()
    })
    if (socket) {
      outgoing.on('upgrade', (response, upstream, first) => {
        socket.write('HTTP/1.1 101 Switching Protocols\r\n')
        for (let i = 0; i < response.rawHeaders.length; i += 2) {
          socket.write(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}\r\n`)
        }
        socket.write('\r\n')
        socket.write(first)
        if (head) upstream.write(head)
        socket.on('error', () => upstream.destroy())
        upstream.on('error', () => socket.destroy())
        socket.on('close', () => upstream.destroy())
        upstream.pipe(socket).pipe(upstream)
      })
    }
    outgoing.on('response', response => {
      if (!res) {
        socket?.destroy()
        response.resume()
        return
      }
      const code = response.statusCode || 502
      if (
        !ide &&
        req.method === 'POST' &&
        /^\/api\/(devices|projects)\/[^/]+\/code-server(\?|$)/.test(path)
      ) {
        launches++
        if (code === 200) {
          void publishSession(response, res, ideOrigin + prefix).catch(() => res.destroy())
          return
        }
      }
      const h = response.headers
      if (ide && h.location?.startsWith('/')) h.location = prefix + h.location
      if (ide && h['set-cookie']) {
        h['set-cookie'] = h['set-cookie'].map(cookie => {
          const scoped = cookie.replace(/Path=\//i, 'Path=' + prefix + '/')
          // Chromium rejects an unrelated Domain before the gateway confirmation.
          return rejectCookies ? scoped + '; Domain=unrelated.invalid' : scoped
        })
      }
      res.writeHead(code, h)
      response.pipe(res)
    })
    req.pipe(outgoing)
  }

  server.on('request', (req, res) => forward(req, res))
  server.on('upgrade', (req, socket, head) => forward(req, undefined, socket, head))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return {
    rejectCookies() {
      rejectCookies = true
    },
    get launches() {
      return launches
    },
    close() {
      server.close()
      for (const socket of sockets) socket.destroy()
    },
  }
}
