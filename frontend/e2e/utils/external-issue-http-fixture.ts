// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createServer } from 'node:http'

export type ExternalIssueProvider = 'github' | 'gitlab'

/** Only the third-party HTTP boundary is mocked; Wegent authorization stays real. */
export async function createExternalIssueHttpFixture(
  provider: ExternalIssueProvider,
  creatorId: number,
  security: 'open' | 'related',
  issueCount: 1 | 2 = 1
) {
  const repository = `mention-e2e/${crypto.randomUUID()}`
  const token = `e2e-provider-${crypto.randomUUID()}`
  const collection =
    provider === 'github'
      ? `/repos/${repository}/issues`
      : `/api/v4/projects/${encodeURIComponent(repository)}/issues`
  const labels = [`wegent:creator:${creatorId}`, `wegent:security:${security}`]
  const requests: { method: string | undefined; path: string; status: number }[] = []
  let assigneeId: number | undefined
  const numbers = new Map([[`${collection}/1`, 1]])
  if (issueCount === 2) numbers.set(`${collection}/2`, 2)
  const issue = (number: number) => ({
    ...(provider === 'github' ? { number } : { iid: number }),
    title: 'External confidential Issue',
    ...(provider === 'github'
      ? { body: 'Provider-owned Issue description' }
      : { description: 'Provider-owned Issue description' }),
    state: provider === 'github' ? 'open' : 'opened',
    labels: [...labels, ...(assigneeId ? [`wegent:assignee:user:${assigneeId}`] : [])].map(label =>
      provider === 'github' ? { name: label } : label
    ),
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
  })
  const server = createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://fixture')
    const isList = url.pathname === collection
    const number = numbers.get(url.pathname)
    const authenticated =
      provider === 'github'
        ? request.headers.authorization === `Bearer ${token}`
        : request.headers['private-token'] === token
    const update = number === 1 && request.method === (provider === 'github' ? 'PATCH' : 'PUT')
    if (authenticated && update) {
      let body = ''
      for await (const chunk of request) body += chunk
      const { labels } = JSON.parse(body) as { labels: string | string[] }
      const values = Array.isArray(labels) ? labels : labels.split(',')
      const owner = values.find(label => label.startsWith('wegent:assignee:user:'))
      assigneeId = owner ? Number(owner.split(':')[3]) : undefined
    }
    const status = !authenticated
      ? 401
      : update || (request.method === 'GET' && (number !== undefined || isList))
        ? 200
        : 404
    requests.push({ method: request.method, path: request.url || '', status })
    response.writeHead(status, { 'content-type': 'application/json' })
    if (status !== 200) {
      response.end(JSON.stringify({ message: 'Unexpected provider request' }))
      return
    }
    const firstPage = Number(url.searchParams.get('page') || '1') === 1
    response.end(
      JSON.stringify(
        number !== undefined ? issue(number) : firstPage ? Array.from(numbers.values(), issue) : []
      )
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('External Issue mock did not expose a TCP port')
  }
  const base = `http://127.0.0.1:${address.port}`
  return {
    config: { repository, token, api_base: provider === 'github' ? base : `${base}/api/v4` },
    requests,
    setAssignee: (userId: number) => {
      assigneeId = userId
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()))
        server.closeAllConnections()
      })
    },
  }
}
