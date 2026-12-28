import { browserPreview } from './browserPreview'
import { expect, it, vi } from 'vitest'
import { PAGE_BYTES, readTextPage } from './previewTextPage'

it('preserves split multibyte characters and line boundaries across independently loaded pages', async () => {
  const text =
    'a'.repeat(PAGE_BYTES - 1) +
    '😀' +
    '中'.repeat(Math.floor(PAGE_BYTES / 3) - 10) +
    '\nlast line without a newline'.repeat(4)
  const bytes = new TextEncoder().encode(text)
  vi.stubGlobal('fetch', async (_url: string, { headers }: { headers: { Range: string } }) => {
    const [start, end] = headers.Range.slice(6).split('-').map(Number)
    return new Response(bytes.slice(start, end + 1), { status: 206 })
  })
  try {
    const page = (index: number) =>
      readTextPage(
        { url: 'fixture', size: bytes.length, close() {} },
        index,
        undefined,
        new AbortController().signal
      )
    const last = await page(2)
    const middle = await page(1)
    expect(middle.startsWith('😀')).toBe(true)
    expect(middle.endsWith('\n')).toBe(true)
    expect(text.slice(0, PAGE_BYTES - 1) + middle + last).toBe(text)
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each([1, PAGE_BYTES])(
  'reads GB18030 after %i ASCII bytes without dropping split characters',
  async count => {
    const bytes = new Uint8Array(count + 8 * 80000)
    bytes.fill(97, 0, count)
    for (let i = count; i < bytes.length; i += 8)
      bytes.set([0xd6, 0xd0, 0xb9, 0xfa, 0xc4, 0xda, 0xc8, 0xdd], i)
    const stream = {
      size: bytes.length,
      url: '',
      close() {},
      readRange: async (start: number, end: number) => bytes.slice(start, end).buffer,
    }
    const prefix = new TextDecoder('gb18030').decode(bytes.slice(0, PAGE_BYTES), { stream: true })
    const last = await readTextPage(stream, 2, prefix, new AbortController().signal)
    expect(last.endsWith('中国内容'.repeat(10))).toBe(true)
    let actual = prefix
    for (let page = 1; page * PAGE_BYTES < bytes.length; page++)
      actual += await readTextPage(stream, page, prefix, new AbortController().signal)
    expect(actual === 'a'.repeat(count) + '中国内容'.repeat(80000)).toBe(true)
  }
)

it('loads just the requested browser range and rejects an incomplete file', async () => {
  const signal = new AbortController().signal
  const read = vi.fn(async (offset: number) => (offset === PAGE_BYTES ? btoa('tail') : ''))
  const stream = await browserPreview(PAGE_BYTES + 4, 'text/plain', read, true, signal)
  const data = await stream.readRange!(PAGE_BYTES, stream.size, signal)
  expect(new TextDecoder().decode(data)).toBe('tail')
  expect(read).toHaveBeenCalledTimes(1)
  await expect(
    browserPreview(PAGE_BYTES + 4, 'application/pdf', read, false, signal)
  ).rejects.toThrow('Invalid workspace chunk')
})

it('uses the prefix encoding for pages valid in both encodings', async () => {
  const bytes = new Uint8Array(PAGE_BYTES + 2)
  for (let i = 0; i < PAGE_BYTES; i += 2) bytes.set([0xd6, 0xd0], i)
  bytes.set([0xc2, 0xa1], PAGE_BYTES)
  const stream = {
    size: bytes.length,
    url: '',
    close() {},
    readRange: async (start: number, end: number) => bytes.slice(start, end).buffer,
  }
  expect(
    await readTextPage(stream, 1, '中'.repeat(PAGE_BYTES / 2), new AbortController().signal)
  ).toBe('隆')
  bytes.fill(65)
  bytes.set([0, 0xff, 0xc3, 0xa9])
  bytes.set([0xc3, 0xa9], PAGE_BYTES)
  const prefix = new TextDecoder().decode(bytes.subarray(0, PAGE_BYTES))
  expect(await readTextPage({ ...stream }, 1, prefix, new AbortController().signal)).toBe('é')
})
