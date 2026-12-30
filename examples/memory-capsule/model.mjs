// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'

// Read only synthetic provider keys, never OAuth credentials or production keys.
const accounts = new Map(Object.entries(JSON.parse(readFileSync(process.argv[2], 'utf8'))))
const calls = new Map()

async function complete(req, send) {
  if (req.url === '/stats' && req.method === 'GET') return send(200, Object.fromEntries(calls))
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return send(404, {})
  const account = accounts.get(req.headers.authorization?.match(/^Bearer (.+)$/)?.[1])
  if (!account) return send(401, {})
  let raw = ''
  req.setEncoding('utf8')
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 16384) return send(413, {})
  }
  const body = JSON.parse(raw)
  if (body.model !== 'capsule-sim') return send(400, {})
  const line = body.messages
    .at(-1)
    .content.trim()
    .replace(/[。！？]+$/u, '')
  const count = (calls.get(account) || 0) + 1
  calls.set(account, count)
  const content =
    '那天，' + line + '。\n\n后来再想起这一天，最先浮现的，还是那个寻常却值得留住的瞬间。'
  send(200, {
    id: 'local-' + count,
    model: body.model,
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    demo: { account, count },
  })
}

createServer((req, res) => {
  function send(status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(data))
  }
  if (req.headers.host !== '127.0.0.1:39484') return send(403, {})
  complete(req, send).catch(() => send(400, {}))
}).listen(39484, '127.0.0.1')
