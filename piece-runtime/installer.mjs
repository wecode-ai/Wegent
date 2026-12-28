// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createServer } from 'node:http'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createMarketplace, statusOf } from './marketplace.mjs'
import { authorized, busy, readInput, respond } from './protocol.mjs'

// Separate from the invocation service. Only this process has write access
// to the online library, and it never receives member credentials.
export async function createInstaller({ key, libraryDir, personalDir }) {
  if (!/^[!-~]{32,256}$/.test(key ?? '')) throw new Error('Invalid PIECE_RUNTIME_KEY')
  if (!libraryDir || !isAbsolute(libraryDir)) throw new Error('Invalid PIECE_LIBRARY_DIR')
  const market = await createMarketplace(libraryDir, undefined, undefined, personalDir)
  const token = Buffer.from(key)
  const slots = { search: 12, install: 2, publish: 2, 'personal/search': 12, 'personal/resolve': 2 }
  const server = createServer(
    { maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 5000 },
    async (req, res) => {
      if (req.method === 'GET' && req.url === '/healthz') return respond(res, 200, { ok: true })
      const prefix = '/v1/marketplace/'
      const operation = req.url.startsWith(prefix) && req.url.slice(prefix.length)
      if (
        !Object.hasOwn(slots, operation) ||
        req.method !== 'POST' ||
        !authorized(req.headers['x-wegent-runtime-key'], token)
      ) {
        return respond(res, 404, { error: 'not_found' })
      }
      if (!slots[operation]) return busy(res)
      slots[operation]--
      try {
        const limit = operation === 'publish' ? 128 * 1024 : 1024
        const body = await readInput(req, limit).catch(() => null)
        if (!body) return respond(res, 400, { error: 'invalid_request' })
        respond(res, 200, await market(operation, body))
      } catch (error) {
        // Never return registry responses, package metadata errors or file paths.
        respond(res, statusOf(error), { error: 'marketplace_unavailable' })
      } finally {
        slots[operation]++
      }
    }
  )
  server.maxConnections = 64
  server.setTimeout(30000, socket => socket.destroy())
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await createInstaller({
    key: process.env.PIECE_RUNTIME_KEY,
    libraryDir: process.env.PIECE_LIBRARY_DIR,
    personalDir: process.env.PIECE_PERSONAL_DIR || undefined,
  })
  server.listen(Number(process.env.PORT ?? 8211), process.env.HOST ?? '127.0.0.1')
  process.once('SIGTERM', () => server.close())
}
