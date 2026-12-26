import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  decodeBrowserGzipJson,
  PackedTranscriptJson,
  readRuntimeTaskList,
  readRuntimeTranscript,
  TRANSCRIPT_CHUNK_BYTES as chunkSize,
} from './runtime-transcript-transport'

const address = { taskId: 'task-1', threadId: 'thread-1', deviceId: 'device-1', refresh: true }

function fixture(transcript: unknown, strings: string[] = [], references: unknown[] = []) {
  const bytes = gzipSync(JSON.stringify({ transcript, strings, references }))
  const snapshotId = createHash('sha256').update(bytes).digest('hex')
  const packets = Array.from({ length: Math.ceil(bytes.length / chunkSize) }, (_, index) => {
    const offset = index * chunkSize
    const end = Math.min(offset + chunkSize, bytes.length)
    return {
      success: true,
      transcriptProtocolVersion: 2,
      transfer: {
        snapshotId,
        offset,
        totalBytes: bytes.length,
        encoding: 'gzip+base64+json',
        nextOffset: end < bytes.length ? end : null,
        payload: bytes.subarray(offset, end).toString('base64'),
      },
    }
  })
  return { packets, snapshotId }
}

describe('lossless transcript transfer', () => {
  it('opts in without requiring old executors to implement a new RPC', async () => {
    const transcript = { messages: [], turns: [], fullContent: false }
    const request = vi.fn().mockResolvedValue(transcript)
    expect(await readRuntimeTranscript(address, request)).toBe(transcript)
    expect(request).toHaveBeenCalledExactlyOnceWith({ ...address, transcriptProtocolVersion: 2 })
  })

  it('bounds read-ahead and restores Unicode and tool output in order when packets race', async () => {
    const text = Array.from(
      { length: 34_000 },
      (_, index) => createHash('sha256').update(String(index)).digest('hex') + '中文🙂\n'
    ).join('')
    const body = {
      messages: [{ content: null }],
      turns: [{ items: [{ tool_output: { content: null } }] }],
      beforeCursor: 'older',
      fullContent: true,
    }
    const { packets, snapshotId } = fixture(
      body,
      [text],
      [
        { path: ['messages', 0, 'content'], index: 0 },
        { path: ['turns', 0, 'items', 0, 'tool_output', 'content'], index: 0 },
      ]
    )
    expect(packets.length).toBeGreaterThan(3)
    let release!: () => void
    let notifyAhead!: () => void
    const blocked = new Promise<void>(resolve => {
      release = resolve
    })
    const ahead = new Promise<void>(resolve => {
      notifyAhead = resolve
    })
    let call = 0
    const request = vi.fn(async () => {
      const index = call++
      if (index === 1) await blocked
      if (index === 2) notifyAhead()
      return packets[index]
    })
    const reading = readRuntimeTranscript(address, request)
    await ahead
    expect(call).toBe(3)
    release()
    const result = await reading
    expect(result).toEqual({
      ...body,
      messages: [{ content: text }],
      turns: [{ items: [{ tool_output: { content: text } }] }],
    })
    packets.forEach((packet, index) => {
      expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThan(512 * 1024)
      if (index)
        expect(request).toHaveBeenNthCalledWith(
          index + 1,
          {
            ...address,
            transcriptProtocolVersion: 2,
            transcriptTransfer: { snapshotId, offset: index * chunkSize },
          },
          expect.any(AbortSignal),
          true
        )
    })
  })

  it.each(['expired', 'cancelled'])(
    'aborts pending reads and releases the decoder when %s',
    async mode => {
      const createDecoder = () => decoder
      const decoder = { push: () => chunkSize, finish: vi.fn(), release: vi.fn() }
      const caller = new AbortController()
      const aborted: number[] = []
      let call = 0
      const request = async (_query: unknown, signal?: AbortSignal) => {
        const index = call++
        if (!index)
          return {
            transcriptProtocolVersion: 2,
            transfer: {
              encoding: 'gzip+base64+json',
              snapshotId: 'a'.repeat(64),
              offset: 0,
              nextOffset: chunkSize,
              totalBytes: chunkSize * 5,
              payload: 'YQ==',
            },
          }
        if (index === 2 && mode === 'expired') return { success: false, error: mode }
        return new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => {
            aborted.push(index)
            reject(signal!.reason)
          })
          if (index === 2) caller.abort(new Error(mode))
        })
      }
      await expect(
        readRuntimeTranscript(address, request, {
          createDecoder,
          signal: caller.signal,
        })
      ).rejects.toThrow(mode)
      expect(call).toBe(3)
      expect(aborted).toEqual(mode === 'expired' ? [1] : [1, 2])
      expect(decoder.finish).not.toHaveBeenCalled()
      expect(decoder.release).toHaveBeenCalledTimes(1)
    }
  )

  it('does not accept missing, repeated, swapped, or incomplete chunks', async () => {
    await expect(readRuntimeTranscript(address, vi.fn().mockResolvedValue(null))).rejects.toThrow(
      'incomplete transcript'
    )
    const text = Array.from({ length: 15_000 }, (_, i) =>
      createHash('sha256').update(String(i)).digest('hex')
    ).join('')
    const { packets } = fixture({ messages: [{ content: text }], turns: [] })
    expect(packets.length).toBeGreaterThan(1)
    for (const patch of [
      { offset: 0 },
      { snapshotId: 'b'.repeat(64) },
      { totalBytes: 1 },
      { payload: '' },
    ]) {
      const request = vi
        .fn()
        .mockResolvedValueOnce(packets[0])
        .mockResolvedValueOnce({
          ...packets[1],
          transfer: { ...packets[1].transfer, ...patch },
        })
      await expect(readRuntimeTranscript(address, request)).rejects.toThrow('incomplete transcript')
    }
    await expect(
      readRuntimeTranscript(
        address,
        vi.fn().mockResolvedValue({
          ...packets[0],
          transfer: { ...packets[0].transfer, nextOffset: null },
        })
      )
    ).rejects.toThrow('incomplete transcript')
  })

  it('preserves expired snapshot and runtime errors instead of returning an empty chat', async () => {
    await expect(
      readRuntimeTranscript(
        address,
        vi.fn().mockResolvedValue({
          success: false,
          code: 'transcript_snapshot_expired',
          error: 'Reload history',
        })
      )
    ).rejects.toThrow('Reload history')
    await expect(
      readRuntimeTranscript(
        address,
        vi.fn().mockResolvedValue({
          success: false,
          code: 'runtime_rpc_response_too_large',
        })
      )
    ).rejects.toThrow('Upgrade the Executor')
    await expect(
      readRuntimeTranscript(
        address,
        vi.fn().mockResolvedValue({
          transcriptProtocolVersion: 3,
        })
      )
    ).rejects.toThrow('Unsupported transcript protocol')
  })

  it('rejects corrupt compressed data before publishing a page', async () => {
    const { packets } = fixture({ messages: [], turns: [] })
    const bytes = Buffer.from(packets[0].transfer.payload, 'base64')
    bytes[bytes.length - 5] ^= 255
    packets[0].transfer.payload = bytes.toString('base64')
    await expect(
      readRuntimeTranscript(address, vi.fn().mockResolvedValue(packets[0]))
    ).rejects.toThrow()
  })

  it('preserves short fields and marker-like values alongside large strings in a single packet', async () => {
    const output = '中文🎉'.repeat(25_000) + '"\\\n'
    const body = {
      short: ['\0', '\u00000', '\\u00001', '0', '', null, true, -10.5, { ['__proto__']: '\0x' }],
      output: null,
      ['\0key']: output,
    }
    const { packets } = fixture(body, [output], [{ path: ['output'], index: 0 }])
    expect(packets).toHaveLength(1)
    await expect(readRuntimeTranscript(address, async () => packets[0])).resolves.toEqual({
      ...body,
      output,
    })
  })

  it('distinguishes escaped quotes from field boundaries across short and long fragments', () => {
    const escaped = '\\"\\\\\\n中文'.repeat(150)
    const blocks = [
      '{"items":[{"name":"sh',
      'ort"},{"name":"\\u00',
      '000"}],"body":"',
      'x'.repeat(511),
      'y',
      escaped + '\\uD83',
      'D\\uDE00' + escaped + '","next":"' + escaped,
      escaped + '","tail":"\\u00001"}',
    ]
    const parser = new PackedTranscriptJson()
    for (const block of blocks) parser.push(block, !/["\\\x00-\x1f]/.test(block))
    expect(parser.finish()).toStrictEqual(JSON.parse(blocks.join('')))
  })

  it.each(['\\u12!', '\\q', '\n', '\0'])(
    'rejects invalid data inside a long literal (%j)',
    async bad => {
      const text = '{"output":"' + 'x'.repeat(80_000) + bad + 'y'.repeat(80_000) + '"}'
      await expect(decodeBrowserGzipJson(gzipSync(text).toString('base64'))).rejects.toThrow()
    }
  )

  it.each([0, 80_000])('rejects malformed UTF-8 after %i bytes of text', async size => {
    const bytes = Buffer.concat([
      Buffer.from('{"output":"' + 'x'.repeat(size)),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('"}'),
    ])
    await expect(decodeBrowserGzipJson(gzipSync(bytes).toString('base64'))).rejects.toThrow()
  })

  it('never follows inherited reference paths into prototypes', async () => {
    const { packets } = fixture({}, ['value'], [{ path: ['__proto__', 'injected'], index: 0 }])
    await expect(
      readRuntimeTranscript(address, vi.fn().mockResolvedValue(packets[0]))
    ).rejects.toThrow('incomplete transcript')
    expect(Object.prototype).not.toHaveProperty('injected')
    const ownKey = JSON.parse('{"__proto__":null}')
    const valid = fixture(ownKey, ['value'], [{ path: ['__proto__'], index: 0 }])
    expect(
      await readRuntimeTranscript(address, vi.fn().mockResolvedValue(valid.packets[0]))
    ).toEqual(JSON.parse('{"__proto__":"value"}'))
  })
})

it('stops reading a task list when cancelled as the second chunk arrives', async () => {
  const controller = new AbortController()
  const payload = gzipSync(Buffer.alloc(3 * chunkSize), { level: 0 }).subarray(0, chunkSize).toString('base64')
  let offset = 0
  const request = async () => {
    const start = offset
    offset += chunkSize
    if (start === chunkSize) controller.abort()
    return {
      taskListProtocolVersion: 1,
      transfer: {
        snapshotId: 'a'.repeat(32),
        offset: start,
        totalBytes: 3 * chunkSize,
        encoding: 'gzip+base64+json',
        nextOffset: offset < 3 * chunkSize ? offset : null,
        payload,
      },
    }
  }

  await expect(readRuntimeTaskList({}, request, controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  })
  expect(offset).toBe(2 * chunkSize)
})
