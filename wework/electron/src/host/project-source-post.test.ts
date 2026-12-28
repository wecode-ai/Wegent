import { afterEach, expect, it, vi } from 'vitest'
import { createSourcePage } from './project-source-page.js'
import { postResource, projectPost } from './project-source-post.js'

vi.mock('./project-source-page.js', () => ({ createSourcePage: vi.fn() }))

const input = {
  batch: 'a'.repeat(64),
  keepPage: false,
  source: 'https://catalog.example/list',
  path: '/labels',
  encoding: 'form' as const,
  account: { selector: '#current', expected: 'operator' },
  payload: 'text=red',
  resultFields: ['code'],
}
function page(account: string) {
  vi.stubGlobal('location', new URL(input.source))
  vi.stubGlobal('document', { querySelectorAll: () => [{ textContent: account }] })
}
afterEach(() => vi.unstubAllGlobals())

it('does not start a request on account change or source navigation', async () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  page('other')
  expect(await postResource(input)).toMatchObject({ notSent: true })
  page('operator')
  vi.stubGlobal('location', new URL('/login', input.source))
  expect(await postResource(input)).toMatchObject({ notSent: true })
  expect(send).not.toHaveBeenCalled()
})

it('keeps only allowlisted scalar response fields and blocks redirection', async () => {
  page('operator')
  const send = vi.fn(async (url: URL, options: RequestInit) => {
    expect(url.href).toBe('https://catalog.example/labels')
    expect(options).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
      body: input.payload,
    })
    return Response.json({ code: 1, privateData: 'unselected' })
  })
  vi.stubGlobal('fetch', send)
  expect(await postResource(input)).toEqual({ result: { httpStatus: 200, fields: { code: 1 } } })
  vi.stubGlobal(
    'fetch',
    async () => new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } })
  )
  expect(await postResource(input)).toEqual({ error: 'unconfirmed' })
  vi.stubGlobal('fetch', async () => Response.json({ code: { nested: 'private' } }))
  expect(await postResource(input)).toEqual({ error: 'unconfirmed' })
})

it('returns only declared array lengths and requires an actual JSON array even for text replies', async () => {
  page('operator')
  const request = { ...input, resultFields: ['code', 'data.length'] }
  const reply = (body: string, type = 'text/html') =>
    vi.stubGlobal('fetch', async () => new Response(body, { headers: { 'content-type': type } }))
  reply('{"code":1,"data":[{"email":"private"},{"email":"other"}]}')
  expect(await postResource(request)).toEqual({
    result: { httpStatus: 200, fields: { code: 1, 'data.length': 2 } },
  })
  expect(await postResource(input)).toEqual({ error: 'unconfirmed' })
  reply('{"data":[]}', 'application/json')
  expect(await postResource(request)).toEqual({
    result: { httpStatus: 200, fields: { 'data.length': 0 } },
  })
  for (const body of [
    '<html>login</html>',
    '{"code":1,"data":{"length":1}}',
    '{"data.length":2}',
  ]) {
    reply(body)
    expect(await postResource(request)).toEqual({ error: 'unconfirmed' })
  }
})

it('rejects an off-origin destination before opening a source page', async () => {
  expect(
    await projectPost({ phase: 'prepare', request: { ...input, path: '//other.invalid/labels' } })
  ).toMatchObject({ notSent: true })
  expect(createSourcePage).not.toHaveBeenCalled()
})

it('reuses the active page for a batch, consumes tickets once and closes on cancellation', async () => {
  const open = vi.fn(async () => {})
  const evaluate = vi.fn(async () => ({ result: { httpStatus: 204, fields: {} } }))
  const close = vi.fn()
  vi.mocked(createSourcePage).mockReturnValue({
    open,
    evaluate,
    close,
    trackSession: () => () => true,
  } as unknown as ReturnType<typeof createSourcePage>)
  async function prepare(keepPage: boolean) {
    const value = (await projectPost({ phase: 'prepare', request: { ...input, keepPage } })) as {
      ticket: string
    }
    expect(value.ticket).toBeTruthy()
    return value.ticket
  }
  const ticket = await prepare(true)
  expect(await projectPost({ phase: 'send', ticket })).toMatchObject({
    result: { httpStatus: 204 },
  })
  expect(await projectPost({ phase: 'send', ticket })).toMatchObject({ notSent: true })
  const next = await prepare(false)
  expect(await projectPost({ phase: 'cancel', ticket: next })).toMatchObject({ notSent: true })
  expect(await projectPost({ phase: 'send', ticket: next })).toMatchObject({ notSent: true })
  expect(open).toHaveBeenCalledOnce()
  expect(evaluate).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
})
