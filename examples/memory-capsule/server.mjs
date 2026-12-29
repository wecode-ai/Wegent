// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { sessionStore } from './session.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'

const { WEGENT_URL, WEGENT_CLIENT_ID, WEGENT_CLIENT_SECRET } = process.env
if (!WEGENT_CLIENT_ID || !WEGENT_CLIENT_SECRET || !WEGENT_URL) {
  throw new Error('Set WEGENT_URL, WEGENT_CLIENT_ID and WEGENT_CLIENT_SECRET')
}
const origin = 'http://127.0.0.1:39483'
const callback = origin + '/callback'
const oauth = WEGENT_URL + '/api/external/oauth/delegated'
const basic =
  'Basic ' + Buffer.from(WEGENT_CLIENT_ID + ':' + WEGENT_CLIENT_SECRET).toString('base64')
const page = readFileSync(new URL('./index.html', import.meta.url))
const sessions = sessionStore(WEGENT_URL, WEGENT_CLIENT_ID, clientRequest)
const random = () => randomBytes(32).toString('base64url')
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}
const redirect = (res, location) => {
  res.writeHead(303, { Location: location })
  res.end()
}

function save(res, session, seconds) {
  const id = random()
  sessions.set(id, { ...session, until: Date.now() + seconds * 1000 })
  res.setHeader('Set-Cookie', `capsule=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${seconds}`)
}

function start(res) {
  const verifier = random()
  const state = random()
  save(res, { verifier, state }, 300)
  const params = new URLSearchParams({
    client_id: WEGENT_CLIENT_ID,
    response_type: 'code',
    redirect_uri: callback,
    scope: 'userinfo.read models.invoke',
    state,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })
  redirect(res, oauth + '/authorize?' + params)
}

function clientRequest(path, fields) {
  return fetch(oauth + path, {
    method: 'POST',
    headers: { Authorization: basic },
    body: new URLSearchParams(fields),
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  })
}

async function finish(res, id, session, params) {
  if (!session?.state || params.get('state') !== session.state) {
    return redirect(res, '/?error=state')
  }
  sessions.delete(id)
  if (params.get('error') === 'access_denied') return redirect(res, '/?error=denied')
  if (!params.get('code')) return redirect(res, '/?error=login')
  const exchange = await clientRequest('/token', {
    grant_type: 'authorization_code',
    code: params.get('code'),
    code_verifier: session.verifier,
    redirect_uri: callback,
  })
  if (!exchange.ok) return redirect(res, '/?error=token')
  const tokens = await exchange.json()
  const identity = await fetch(oauth + '/userinfo', {
    headers: { Authorization: 'Bearer ' + tokens.access_token },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  })
  if (!identity.ok) return redirect(res, '/?error=identity')
  const { sub, user_name } = await identity.json()
  if (!sub || !user_name) return redirect(res, '/?error=identity')
  save(
    res,
    {
      sub,
      user_name,
      tokens,
      accessUntil: Date.now() + tokens.expires_in * 1000,
    },
    30 * 86400,
  )
  redirect(res, '/')
}

function completion(memory, model) {
  const message = { role: 'user', content: memory }
  if (model === 'capsule-draft') return { model, messages: [message] }
  return {
    model,
    messages: [
      {
        role: 'system',
        content:
          '把用户的回忆写成一段自然的中文短文。保留原意，不虚构细节。只输出正文，最多 100 字。',
      },
      message,
    ],
    max_tokens: 256,
    thinking: { type: 'disabled' },
  }
}

async function draft(req, res, id, session, model) {
  if (model !== 'capsule-draft' && model !== 'deepseek') return json(res, 400, {})
  let body = ''
  req.setEncoding('utf8')
  for await (const chunk of req) {
    body += chunk
    if (body.length > 1000) return json(res, 413, {})
  }
  if (!body.trim()) return json(res, 400, {})
  const result = await fetch(
    WEGENT_URL + '/api/runtime-work/llm-responses-proxy/chat/completions',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + session.tokens.access_token,
        'X-Wegent-Model-Type': 'user',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(completion(body, model)),
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    },
  )
  if (!result.ok) {
    const failure = await result.json().catch(() => null)
    if (result.status === 401 && !failure?.error?.message) {
      sessions.delete(id)
      return json(res, 401, {})
    }
    const invalidModel = /model.*(not exist|not found|invalid|not supported)/i.test(
      failure?.error?.message,
    )
    return json(res, 502, {
      error: invalidModel ? 'invalid_model' : 'proxy',
      status: result.status,
    })
  }
  const { choices, demo, usage, model: providerModel } = await result.json()
  const text = choices?.[0]?.message?.content
  if (!text?.trim()) return json(res, 502, { error: 'empty' })
  if (model === 'capsule-draft')
    return json(res, 200, { text, account: demo?.account, count: demo?.count })
  json(res, 200, {
    text,
    model: providerModel,
    input: usage?.prompt_tokens,
    output: usage?.completion_tokens,
    total: usage?.total_tokens,
    truncated: choices[0].finish_reason === 'length',
  })
}

async function handle(req, res) {
  if ('http://' + req.headers.host !== origin) return json(res, 403, {})
  if (req.method === 'POST' && req.headers.origin !== origin) return json(res, 403, {})
  const url = new URL(req.url, origin)
  const id = req.headers.cookie?.match(/(?:^|; *)capsule=([\w-]+)/)?.[1]
  const route = req.method + ' ' + url.pathname
  if (route === 'POST /logout') {
    sessions.delete(id)
    res.setHeader('Set-Cookie', 'capsule=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax')
    return redirect(res, '/')
  }
  const session = ['POST /draft', 'POST /login', 'GET /session'].includes(route)
    ? await sessions.active(id)
    : ['GET /callback', 'POST /revoke'].includes(route)
      ? sessions.get(id)
      : undefined
  if (route === 'GET /') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end(page)
  }
  if (route === 'GET /session') return json(res, 200, { name: session?.user_name })
  if (route === 'POST /login') {
    if (session?.tokens) return redirect(res, '/')
    sessions.delete(id)
    return start(res)
  }
  if (route === 'GET /callback') return finish(res, id, session, url.searchParams)
  if (!session?.tokens) return json(res, 401, {})
  if (route === 'POST /draft')
    return draft(req, res, id, session, url.searchParams.get('model') ?? 'capsule-draft')
  if (route === 'POST /revoke') {
    const response = await clientRequest('/revoke', {
      token: session.tokens.refresh_token,
    })
    if (!response.ok) return json(res, 502, {})
    sessions.delete(id)
    res.setHeader('Set-Cookie', 'capsule=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax')
    return json(res, 200, {})
  }
  json(res, 404, {})
}

createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader('X-Frame-Options', 'DENY')
  handle(req, res).catch(() => json(res, 502, { error: 'upstream' }))
}).listen(39483, '127.0.0.1')
