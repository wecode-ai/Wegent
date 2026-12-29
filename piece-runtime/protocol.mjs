// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { timingSafeEqual } from 'node:crypto'

export function authorized(header, key) {
  const supplied = Buffer.from(header ?? '')
  return supplied.length === key.length && timingSafeEqual(supplied, key)
}

export async function readInput(req, maxRequest = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxRequest) return null
    chunks.push(chunk)
  }
  const value = size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

export function respond(res, status, body) {
  if (res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body))
}

export function busy(res) {
  res.setHeader('Retry-After', '1')
  return respond(res, 429, { error: 'busy' })
}
