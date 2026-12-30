import { expect, test } from 'vitest'
import { previewResponse } from './workspace-preview.js'

const url = 'wework-preview://fixture/content'
const size = 5 * 1024 ** 3
const origin = 'https://localhost'

test('seeks directly to a large file tail and never reads for invalid ranges or HEAD', async () => {
  const reads: number[] = []
  const source = {
    size,
    close() {},
    async read(offset: number, length: number) {
      reads.push(offset)
      return new Uint8Array(length).fill(42)
    },
  }
  const response = (range: string, method = 'GET') =>
    previewResponse(new Request(url, { headers: { range }, method }), source, 'video/mp4', origin)
  expect(response('bytes=' + size + '-').status).toBe(416)
  expect(response('bytes=8-2').status).toBe(416)
  expect(response('bytes=0-', 'HEAD').body).toBeNull()
  const tail = response('bytes=-2')
  expect(tail.status).toBe(206)
  expect(tail.headers.get('content-range')).toBe('bytes 5368709118-5368709119/5368709120')
  expect([...new Uint8Array(await tail.arrayBuffer())]).toEqual([42, 42])
  expect(reads).toEqual([size - 2])
})

test('cancelling a preview interrupts the pending read without draining the source', async () => {
  let started!: (signal: AbortSignal) => void
  const pending = new Promise<AbortSignal>(resolve => {
    started = resolve
  })
  const response = previewResponse(
    new Request(url),
    {
      size,
      close() {},
      async read(_offset, length, signal) {
        started(signal)
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()))
        return new Uint8Array(length)
      },
    },
    'text/html',
    origin
  )
  const signal = await pending
  await response.body!.cancel()
  expect(signal.aborted).toBe(true)
})

test('reports an interrupted response after the HTML header has loaded', async () => {
  let failed = false
  const response = previewResponse(
    new Request(url),
    {
      size: 2,
      close() {},
      failed() {
        failed = true
      },
      async read(offset) {
        if (offset) throw new Error('File changed')
        return Uint8Array.of(65)
      },
    },
    'text/html',
    origin
  )
  await expect(response.text()).rejects.toThrow('File changed')
  expect(failed).toBe(true)
})

test('streams ASCII before detecting legacy HTML and preserves damaged UTF-8', async () => {
  const render = async (bytes: Uint8Array) => {
    const response = previewResponse(
      new Request(url),
      {
        size: bytes.length,
        close() {},
        async read(offset, length) {
          return bytes.subarray(offset, offset + Math.min(length, 4))
        },
      },
      'text/html',
      origin
    )
    return response.text()
  }
  expect(await render(Uint8Array.of(65, 65, 65, 65, 65, 65, 65, 0xd6, 0xd0, 0xb9, 0xfa))).toBe(
    'AAAAAAA中国'
  )
  expect(await render(Uint8Array.of(0xe4, 0xb8, 0xad, 0xff))).toBe('中�')
})
