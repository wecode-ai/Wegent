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
      readTextPage('fixture', bytes.length, index, 'utf-8', new AbortController().signal)
    const last = await page(2)
    const middle = await page(1)
    expect(middle.startsWith('😀')).toBe(true)
    expect(middle.endsWith('\n')).toBe(true)
    expect(text.slice(0, PAGE_BYTES - 1) + middle + last).toBe(text)
  } finally {
    vi.unstubAllGlobals()
  }
})
