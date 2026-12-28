// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  declaresOAuth,
  editableHttp,
  managedServer,
  managedSlug,
  resourceUrl,
  serviceAuth,
  validHeaders,
} from './mcpAuthentication'

const url = 'https://mcp.example.test/work'
const metadata = (resource: string) =>
  Response.json({ resource, authorization_servers: ['https://auth.example.test'] })

describe('MCP authentication', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('recognizes only exact gateway bindings and preserves custom configurations', () => {
    const slug = 'umcp-' + 'a'.repeat(32)
    const personal = managedServer(slug)
    expect(managedSlug(personal)).toBe(slug)
    expect(personal.headers['X-Connector-Loading']).toBe('lazy')
    expect(
      managedSlug({
        ...personal,
        headers: { ...personal.headers, 'X-Connector-Loading': 'static' },
      })
    ).toBeUndefined()
    const bound = managedServer('linear')
    expect(managedSlug(bound)).toBe('linear')
    expect(serviceAuth(bound)).toBe('oauth')
    expect(managedSlug({ ...bound, url: 'https://example.org/mcp' })).toBeUndefined()
    expect(
      managedSlug({ ...bound, headers: { ...bound.headers, 'X-Team': 'other' } })
    ).toBeUndefined()
    expect(
      managedSlug({ ...bound, headers: { ...bound.headers, Authorization: 'other' } })
    ).toBeUndefined()
  })

  it('requires a matching protected resource and never sends user credentials', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(metadata(url + '/other'))
      .mockResolvedValueOnce(metadata(url))
    vi.stubGlobal('fetch', request)
    expect(await declaresOAuth(new URL(url), new AbortController().signal)).toBe(true)
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      'https://mcp.example.test/.well-known/oauth-protected-resource/work',
      'https://mcp.example.test/.well-known/oauth-protected-resource',
    ])
    for (const [, options] of request.mock.calls) {
      expect(options).toMatchObject({
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      })
      expect(options.headers).toEqual({ Accept: 'application/json' })
    }
  })
  it('cancels error bodies before checking the next metadata location', async () => {
    const cancel = vi.fn()
    const failed = new Response(new ReadableStream({ cancel }), { status: 404 })
    const request = vi.fn().mockResolvedValueOnce(failed).mockResolvedValueOnce(metadata(url))
    vi.stubGlobal('fetch', request)
    expect(await declaresOAuth(new URL(url), new AbortController().signal)).toBe(true)
    expect(cancel).toHaveBeenCalledOnce()
    request
      .mockResolvedValueOnce(new Response('x'.repeat(65537)))
      .mockResolvedValueOnce(metadata(url))
    expect(await declaresOAuth(new URL(url), new AbortController().signal)).toBe(true)
  })

  it('does not treat missing metadata as anonymous or an OAuth grant', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('blocked')))
    expect(await declaresOAuth(new URL(url), new AbortController().signal)).toBe(false)
    expect(serviceAuth({ url })).toBe('unknown')
    expect(resourceUrl(url + '?')).toBeNull()
    expect(resourceUrl(url + '#')).toBeNull()
    expect(resourceUrl(url + '?token=example')).toBeNull()
    expect(resourceUrl('https://user@example.test')).toBeNull()
  })
  it('distinguishes task identity, fixed credentials, and opaque services', () => {
    expect(serviceAuth({ headers: { Authorization: 'Bearer ${{task_token}}' } })).toBe('task')
    expect(serviceAuth({ headers: { 'X-API-Key': 'example' } })).toBe('credential')
    expect(serviceAuth({})).toBe('hidden')
    expect(editableHttp({ url: managedServer('linear').url })).toBe(false)
    expect(editableHttp({ url, oauth: {} })).toBe(false)
    expect(
      validHeaders([
        ['X-Team', 'a'],
        ['x-team', 'b'],
      ])
    ).toBe(false)
    expect(validHeaders([['X-Team', 'a\r\nb']])).toBe(false)
  })
})
