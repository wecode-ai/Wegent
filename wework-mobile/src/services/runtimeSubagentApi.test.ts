import { gzipSync, strToU8 } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installReactNativeAbortGlobals } from '../../test/reactNativeAbortController'
import {
  decodeMobileGzipJson,
  readMobileRuntimeTranscript,
  TRANSCRIPT_TIMEOUT_MS,
} from './mobileTranscriptTransfer'
import { PackedTranscriptJson } from '../../../packages/chat-core/src/runtime-transcript-transport'
import { RuntimeApi, RuntimeApiError } from './runtimeApi'
import { MobileTransportError } from './mobileAbort'

const config = {
  apiBaseUrl: 'https://example.com/api',
  backendUrl: 'https://example.com',
  socketBaseUrl: 'https://example.com',
  socketPath: '/socket.io',
  accessToken: 'test-token',
}
const address = {
  deviceId: 'cloud-owner',
  taskId: 'parent',
  threadId: 'parent-thread',
  runtime: 'codex',
  workspacePath: '/worktrees/parent',
  runtimeHandle: { threadId: 'parent-thread' },
}
const transcript = (threadId = 'child-thread') => ({
  taskId: 'parent',
  threadId,
  runtime: 'codex',
  workspacePath: address.workspacePath,
  messages: [],
  runtimeTurns: [],
  turns: [
    {
      id: 'child-turn',
      status: 'completed',
      items: [{ id: 'reply', type: 'assistant_text', content: '子代理完成 🙂' }],
    },
  ],
})

function chunkedTranscript(threadId: string) {
  const bytes = gzipSync(
    strToU8(JSON.stringify({ transcript: transcript(threadId), strings: [], references: [] }))
  )
  const snapshotId = 'a'.repeat(64)
  const split = Math.floor(bytes.length / 2)
  function chunk(init: RequestInit) {
    const query = JSON.parse(init.body as string)
    const offset = query.transcriptTransfer?.offset ?? 0
    const end = offset === 0 ? split : bytes.length
    return new Response(
      JSON.stringify({
        success: true,
        transcriptProtocolVersion: 2,
        transfer: {
          snapshotId,
          offset,
          totalBytes: bytes.length,
          encoding: 'gzip+base64+json',
          nextOffset: end === bytes.length ? null : end,
          payload: btoa(String.fromCharCode(...bytes.subarray(offset, end))),
        },
      })
    )
  }
  return { chunk, snapshotId, split }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
beforeEach(installReactNativeAbortGlobals)

describe('Mobile transcript routing', () => {
  const appApi = () =>
    new RuntimeApi(config, undefined, undefined, {
      executeCommand: vi.fn(),
      request: vi.fn(),
      isAppDevice: () => true,
    })

  it.each([false, true])(
    'measures App inactivity from the last nonempty read (stall=%s)',
    async stall => {
      vi.useFakeTimers()
      let writer!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          writer = controller
        },
      })
      const fetch = vi.fn().mockResolvedValue(new Response(body))
      vi.stubGlobal('fetch', fetch)
      const page = appApi().getTranscript(address)
      const bytes = new TextEncoder().encode(JSON.stringify(transcript()))
      const split = bytes.indexOf(0xf0) + 1
      await vi.advanceTimersByTimeAsync(10_000)
      writer.enqueue(bytes.subarray(0, split))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fetch.mock.calls[0][1].signal.aborted).toBe(false)
      if (stall) {
        writer.enqueue(new Uint8Array(0))
        const failed = expect(page).rejects.toThrow('读取会话记录超时')
        await vi.advanceTimersByTimeAsync(5_000)
        await failed
        expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
      } else {
        writer.enqueue(bytes.subarray(split))
        writer.close()
        expect((await page).messages[0]?.content).toBe('子代理完成 🙂')
      }
      expect(body.locked).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it('loads a page that takes longer than one timeout when each App chunk arrives in time', async () => {
    vi.useFakeTimers()
    const { chunk } = chunkedTranscript(address.threadId)
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(chunk(init)), TRANSCRIPT_TIMEOUT_MS - 1)
          init.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              reject(new Error('aborted'))
            },
            { once: true }
          )
        })
    )
    vi.stubGlobal('fetch', fetch)
    const [page] = await Promise.all([
      appApi().getTranscript(address, { beforeCursor: 'offset:5' }),
      vi.advanceTimersByTimeAsync(2 * (TRANSCRIPT_TIMEOUT_MS - 1)),
    ])
    expect(page.messages[0]?.content).toBe('子代理完成 🙂')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['first', 'next'])(
    'aborts a stalled %s App chunk and lets a new read succeed',
    async stalled => {
      vi.useFakeTimers()
      const fetch = vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            })
          })
      )
      if (stalled === 'next') {
        const { chunk } = chunkedTranscript(address.threadId)
        fetch.mockImplementationOnce(async (_url, init) => chunk(init))
      }
      vi.stubGlobal('fetch', fetch)
      const api = appApi()
      const read = api.getTranscript(address)
      const rejection = expect(read).rejects.toThrow('读取会话记录超时')
      await vi.advanceTimersByTimeAsync(TRANSCRIPT_TIMEOUT_MS)
      await rejection
      await expect(read).rejects.toBeInstanceOf(MobileTransportError)
      expect(fetch.mock.calls.at(-1)![1].signal?.aborted).toBe(true)

      fetch.mockResolvedValueOnce(new Response(JSON.stringify(transcript())))
      const recovered = await api.getTranscript(address)
      expect(recovered.messages[0]?.content).toBe('子代理完成 🙂')
      expect(fetch.mock.calls.at(-1)![1].signal?.aborted).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
      fetch.mockRejectedValueOnce(new TypeError('Network request failed'))
      await expect(api.getTranscript(address)).rejects.toBeInstanceOf(MobileTransportError)
      fetch.mockResolvedValueOnce(new Response('{}', { status: 403 }))
      await expect(api.getTranscript(address)).rejects.toBeInstanceOf(RuntimeApiError)
    }
  )

  it('ends a timed-out App read even if the native response body ignores cancellation', async () => {
    vi.useFakeTimers()
    const { chunk } = chunkedTranscript(address.threadId)
    let finish!: (body: string) => void
    const body = new Promise<string>(resolve => {
      finish = resolve
    })
    const response = new Response()
    const text = vi.spyOn(response, 'text').mockReturnValue(body)
    const fetch = vi.fn().mockResolvedValueOnce(response)
    vi.stubGlobal('fetch', fetch)
    const failed = vi.fn()
    const read = appApi().getTranscript(address).catch(failed)
    await vi.advanceTimersByTimeAsync(TRANSCRIPT_TIMEOUT_MS)
    expect(text).toHaveBeenCalledOnce()
    expect(failed).toHaveBeenCalledWith(new Error('读取会话记录超时'))

    finish(await chunk(fetch.mock.calls[0][1]).text())
    await read
    expect(fetch).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('uses the PC Backend endpoint for the latest and older pages of App tasks', async () => {
    const appAddress = { ...address, deviceId: 'app-record-11' }
    const fetch = vi
      .fn()
      .mockImplementation(
        async () =>
          new Response(JSON.stringify({ ...transcript('parent-thread'), beforeCursor: 'offset:5' }))
      )
    vi.stubGlobal('fetch', fetch)
    const socketRead = vi.fn()
    const api = new RuntimeApi(config, undefined, undefined, {
      executeCommand: vi.fn(),
      request: vi.fn(),
      isAppDevice: id => id === appAddress.deviceId,
      getTranscript: socketRead,
    })

    const latest = await api.getTranscript(appAddress)
    expect(latest.messages).toEqual([
      expect.objectContaining({ role: 'assistant', content: '子代理完成 🙂' }),
    ])
    expect(latest.beforeCursor).toBe('offset:5')
    await api.getTranscript(appAddress, { beforeCursor: latest.beforeCursor! })
    await api.getTranscript(appAddress, { refresh: true })

    expect(fetch.mock.calls.map(([url, init]) => [url, JSON.parse(init.body)])).toEqual([
      [
        `${config.apiBaseUrl}/runtime-work/transcript`,
        { ...appAddress, limit: 5, transcriptProtocolVersion: 2 },
      ],
      [
        `${config.apiBaseUrl}/runtime-work/transcript`,
        { ...appAddress, limit: 5, beforeCursor: 'offset:5', transcriptProtocolVersion: 2 },
      ],
      [
        `${config.apiBaseUrl}/runtime-work/transcript`,
        { ...appAddress, limit: 5, refresh: true, transcriptProtocolVersion: 2 },
      ],
    ])
    expect(socketRead).not.toHaveBeenCalled()
  })
})

describe('isolated Mobile subagent transcript', () => {
  it('preserves parent routing and reads exactly the selected thread using the PC v2 protocol', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(transcript())))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    const result = await new RuntimeApi(config).getSubagentTranscript(
      address,
      'child-thread',
      controller.signal
    )
    expect(result.messages).toEqual([
      expect.objectContaining({ role: 'assistant', content: '子代理完成 🙂' }),
    ])
    expect(result.threadId).toBe('child-thread')
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${config.apiBaseUrl}/runtime-work/transcript`,
      expect.objectContaining({
        signal: controller.signal,
        method: 'POST',
        body: JSON.stringify({
          ...address,
          threadId: 'child-thread',
          includeFullContent: true,
          transcriptProtocolVersion: 2,
          threadViewId: 'child-thread',
        }),
      })
    )
    expect(address.threadId).toBe('parent-thread')
  })

  it('restores Unicode from native gzip chunks with every subsequent request scoped to the same child', async () => {
    const { chunk, snapshotId, split } = chunkedTranscript('child-thread')
    const fetch = vi.fn(async (_url: string, init: RequestInit) => chunk(init))
    vi.stubGlobal('fetch', fetch)
    const result = await new RuntimeApi(config).getSubagentTranscript(address, 'child-thread')
    expect(result.messages[0]?.content).toBe('子代理完成 🙂')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetch.mock.calls[1]![1].body as string)).toEqual({
      ...address,
      threadId: 'child-thread',
      includeFullContent: true,
      transcriptProtocolVersion: 2,
      transcriptTransfer: { snapshotId, offset: split },
      threadViewId: 'child-thread',
    })
  })

  it.each([
    [transcript('parent-thread'), 'different thread'],
    [{ ...transcript(), taskId: 'unrelated' }, 'different task'],
    [{ ...transcript(), taskId: undefined }, 'different task'],
    [{ ...transcript(), turns: undefined }, 'canonical turns'],
  ])(
    'rejects a wrong task, wrong thread or incomplete canonical response',
    async (body, message) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body))))
      await expect(
        new RuntimeApi(config).getSubagentTranscript(address, 'child-thread')
      ).rejects.toThrow(message)
    }
  )

  it('does not issue cancelled reads or publish a late result after cancellation', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    controller.abort()
    const api = new RuntimeApi(config)
    await expect(
      api.getSubagentTranscript(address, 'child-thread', controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).not.toHaveBeenCalled()
    let finish!: (response: Response) => void
    fetch.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    const next = new AbortController()
    const read = api.getSubagentTranscript(address, 'child-thread', next.signal)
    const rejected = expect(read).rejects.toMatchObject({ name: 'AbortError' })
    next.abort()
    finish(new Response(JSON.stringify(transcript())))
    await rejected
  })

  it('stops an in-progress decode when a child view closes, before reaching a broken trailer', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const packed = { transcript: transcript(), strings: ['a'.repeat(256 * 1024)], references: [] }
    const bytes = gzipSync(strToU8(JSON.stringify(packed)))
    bytes[bytes.length - 8]! ^= 1
    const response = new Response(
      JSON.stringify({
        transcriptProtocolVersion: 2,
        transfer: {
          encoding: 'gzip+base64+json',
          snapshotId: 'b'.repeat(64),
          totalBytes: bytes.length,
          offset: 0,
          nextOffset: null,
          payload: Buffer.from(bytes).toString('base64'),
        },
      })
    )
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
    // Close the child while the reader is draining a second native output block.
    setTimeout(() => controller.abort(), 0)
    const read = new RuntimeApi(config).getSubagentTranscript(
      address,
      'child-thread',
      controller.signal
    )
    const failed = expect(read).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(10)
    await failed
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('native gzip integrity', () => {
  it('parses packed literals across every escape boundary without touching nested tables', () => {
    const packed = {
      transcript: {
        strings: ['nested', '0', '1', '\0', '\u00000', '\\u00000'],
        text: '"strings":[""]',
        items: [{ content: null }],
        ['__proto__']: { '2': 'kept as data' },
      },
      strings: ['\\"{}[]\n\\\u0001中文🎉', '', '\\\\u1234', 'tail\\'],
      references: [{ path: ['items', 0, 'content'], index: 0 }],
    }
    const text = JSON.stringify(packed)
    for (let size = 1; size <= text.length; size++) {
      const parser = new PackedTranscriptJson()
      for (let i = 0; i < text.length; i += size) parser.push(text.slice(i, i + size))
      expect(parser.finish()).toEqual(packed)
    }
  })

  it('restores a compressed long string only after its split gzip trailer passes validation', async () => {
    const output = '工具输出📦"\n\\'.repeat(32_768)
    const packed = {
      references: ['first', 'second'].map(key => ({ path: [key], index: 0 })),
      strings: [output],
      transcript: { first: null, second: null, beforeCursor: 'older' },
    }
    const bytes = gzipSync(strToU8(JSON.stringify(packed)))
    const split = bytes.length - 3
    const read = () =>
      readMobileRuntimeTranscript({}, async query => {
        const offset = query.transcriptTransfer ? split : 0
        return {
          transcriptProtocolVersion: 2,
          transfer: {
            encoding: 'gzip+base64+json',
            snapshotId: 'a'.repeat(64),
            totalBytes: bytes.length,
            offset,
            nextOffset: offset ? null : split,
            payload: Buffer.from(bytes.subarray(offset, offset ? undefined : split)).toString(
              'base64'
            ),
          },
        }
      })
    await expect(read()).resolves.toEqual({ first: output, second: output, beforeCursor: 'older' })
    bytes[bytes.length - 1]! ^= 1
    await expect(read()).rejects.toThrow('Corrupted gzip transcript')
  })

  it.each(['crc', 'length', 'truncated'] as const)(
    'rejects a %s corruption before returning content',
    async fault => {
      const bytes = gzipSync(strToU8(JSON.stringify({ text: 'complete transcript 中文' })))
      if (fault === 'crc') bytes[bytes.length - 8]! ^= 1
      if (fault === 'length') bytes[bytes.length - 4]! ^= 1
      await expect(
        decodeMobileGzipJson(
          Buffer.from(fault === 'truncated' ? bytes.subarray(0, bytes.length - 3) : bytes).toString(
            'base64'
          )
        )
      ).rejects.toThrow('Corrupted gzip transcript')
    }
  )
})
