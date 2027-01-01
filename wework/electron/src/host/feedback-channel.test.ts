import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { FeedbackChannel } from './feedback-channel.js'
import { FeedbackBundleManager } from './feedback-bundle-manager.js'
import { dispatchDiagnosticsMcp } from './diagnostics-mcp.js'

afterEach(() => vi.unstubAllGlobals())

function setup() {
  const channel = new FeedbackChannel(
    'https://preview.example/team/api/v1/feedback?channel=desktop'
  )
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ state: 'configured', project_id: '42' }))
  vi.stubGlobal('fetch', request)
  return { channel, request }
}

async function review(channel: FeedbackChannel) {
  const destination = await channel.destination()
  if (destination.state !== 'configured') throw new Error('Missing feedback destination')
  return { projectId: destination.project_id, destinationId: destination.destination_id }
}

test('verifies the reviewed endpoint without sending credentials', async () => {
  const { channel, request } = setup()
  expect(await new FeedbackChannel().destination()).toEqual({ state: 'unconfigured' })
  expect(await new FeedbackChannel('https://user@example.org').destination()).toEqual({
    state: 'failed',
    reason: 'unavailable',
  })
  const target = await review(channel)
  expect(String(request.mock.calls[0][0])).toBe(
    'https://preview.example/team/api/v1/feedback?channel=desktop&preview=true'
  )
  expect(request.mock.calls[0][1]).toMatchObject({ redirect: 'error', credentials: 'omit' })
  expect(
    await new FeedbackChannel('https://other.example').submit(
      target,
      'WF-1',
      'title',
      'description'
    )
  ).toEqual({ state: 'failed', reason: 'changed' })
  expect(request).toHaveBeenCalledTimes(1)
})

test('retains the staged ZIP after partial success and retries the same report', async () => {
  const { channel, request } = setup()
  const dir = await mkdtemp(join(tmpdir(), 'feedback-'))
  try {
    const manager = new FeedbackBundleManager({
      channel,
      captureScreenshot: async () => null,
      logDirectories: [],
      appVersion: () => '1',
      cacheDirectory: dir,
      downloadsDirectory: () => dir,
    })
    const target = await review(channel)
    const { stagingId, reportId } = await manager.preview({
      note: 'issue',
      includeRuntimeLogs: false,
      includeSystemInfo: true,
      includeScreenshot: false,
      includeTaskInfo: false,
      taskContext: null,
      composerDiagnostics: null,
      attachments: [],
    })
    const receipt = { project_id: '42', item_id: 'FB-1', report_id: reportId }
    request.mockResolvedValueOnce(
      Response.json({ ...receipt, duplicate: false, attachment_error: 'failed' })
    )
    request.mockResolvedValueOnce(Response.json({ ...receipt, duplicate: true }))
    expect(await manager.submit(stagingId, 'issue', 'description', target)).toMatchObject({
      state: 'partial',
      item_id: 'FB-1',
    })
    expect(await manager.submit(stagingId, 'issue', 'description', target)).toMatchObject({
      state: 'submitted',
      item_id: 'FB-1',
      duplicate: true,
    })
    for (const [url, options] of request.mock.calls.slice(1)) {
      expect(String(url)).toBe('https://preview.example/team/api/v1/feedback?channel=desktop')
      const form = options?.body as FormData
      expect(form.get('expected_project_id')).toBe('42')
      expect(form.get('report_id')).toBe(reportId)
      expect((form.get('bundle') as File).size).toBeGreaterThan(0)
    }
    expect(await manager.submit(stagingId, 'issue', 'description', target)).toEqual({
      state: 'failed',
      reason: 'expired',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a lost text-only response remains unknown and receipt lookup never resubmits', async () => {
  const { channel, request } = setup()
  request
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ state: 'configured', project_id: '42', accepts_bundle: false })
    )
  const target = await review(channel)
  request.mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'))
  const state = await channel.submit(target, 'WF-1', 'issue', 'description')
  expect(state).toEqual({ state: 'unknown', report_id: 'WF-1' })
  expect((request.mock.calls[1][1]?.body as FormData).has('bundle')).toBe(false)
  request.mockResolvedValueOnce(Response.json({ state: 'configured', project_id: '42' }))
  expect(await channel.lookup(target, 'WF-1')).toEqual(state)
  const proof = (request.mock.calls[1][1]?.body as FormData).get('receipt_token')
  expect(proof).toMatch(/^[a-f0-9]{64}$/)
  expect((request.mock.calls[2][1]?.body as FormData).get('receipt_token')).toBe(proof)
  expect(String(request.mock.calls[2][0])).toMatch(/preview=true$/)
  expect((request.mock.calls[2][1]?.body as FormData).has('title')).toBe(false)
})

test('diagnostics rejects a report without the reviewed destination binding', async () => {
  const { channel } = setup()
  const target = await review(channel)
  const collect = vi.fn()
  const submit = (args: Record<string, unknown>) =>
    dispatchDiagnosticsMcp(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'submit_feedback_report', arguments: args },
      },
      collect
    )
  const report = { projectId: '42', reportId: 'WF-1', title: 'Issue', description: 'Repro' }
  expect((await submit(report))?.result).toMatchObject({
    isError: true,
    content: [{ text: expect.stringMatching(/arguments\.destinationId.*destination_id/) }],
  })
  const extra = await submit({ ...target, ...report, action: 'private value' })
  expect(extra?.result).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('Use only these arguments') }],
  })
  expect(JSON.stringify(extra)).not.toContain('private value')
  await submit({ ...target, ...report, title: '   ' })
  expect(collect).not.toHaveBeenCalled()
  await submit({ ...target, ...report })
  expect(collect).toHaveBeenCalledWith({ action: 'submit-feedback-report', ...target, ...report })
})

test('offers feedback only while a usable destination is confirmed', async () => {
  const { channel, request } = setup()
  const changes: (boolean | null)[] = []
  const stop = channel.watchAvailability(available => changes.push(available))
  expect(changes).toEqual([])
  await channel.destination()
  expect(request).toHaveBeenCalledTimes(1)
  request.mockResolvedValueOnce(new Response(null, { status: 403 }))
  await channel.destination()
  request.mockResolvedValueOnce(Response.json({ state: 'unconfigured' }))
  await channel.destination()
  request.mockResolvedValueOnce(
    Response.json({ state: 'configured', project_id: '42', accepts_bundle: false })
  )
  await channel.destination()
  expect(changes).toEqual([true, null, null, false])
  stop()
  request.mockResolvedValueOnce(Response.json({ state: 'configured', project_id: '42' }))
  await channel.destination()
  expect(changes).toHaveLength(4)
})

test('coalesces concurrent checks but never caches a previous grant or denial', async () => {
  const { channel, request } = setup()
  const [first, second] = await Promise.all([channel.destination(), channel.destination()])
  expect(first.state).toBe('configured')
  expect(first).toEqual(second)
  expect(request).toHaveBeenCalledTimes(1)
  request.mockResolvedValueOnce(new Response(null, { status: 403 }))
  expect(await channel.destination()).toEqual({ state: 'failed', reason: 'forbidden' })
  request.mockResolvedValueOnce(Response.json({ state: 'unconfigured' }))
  expect(await channel.destination()).toEqual({ state: 'unconfigured' })
})

test.each([
  [401, 'login'],
  [403, 'forbidden'],
  [409, 'changed'],
  [413, 'too_large'],
  [422, 'invalid'],
  [429, 'limited'],
] as const)(
  'maps a definitive HTTP %i rejection without exposing its body',
  async (status, reason) => {
    const { channel, request } = setup()
    request
      .mockReset()
      .mockResolvedValueOnce(
        Response.json({ state: 'configured', project_id: '42', accepts_bundle: false })
      )
    const target = await review(channel)
    request.mockResolvedValueOnce(new Response('private response', { status }))
    expect(await channel.submit(target, 'WF-1', 'issue', 'description')).toEqual({
      state: 'failed',
      reason,
    })
  }
)

test('a gateway failure can be resolved from the original receipt without a second write', async () => {
  const { channel, request } = setup()
  request
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ state: 'configured', project_id: '42', accepts_bundle: false })
    )
  const target = await review(channel)
  request.mockResolvedValueOnce(new Response(null, { status: 502 }))
  expect(await channel.submit(target, 'WF-2', 'issue', 'description')).toEqual({
    state: 'unknown',
    report_id: 'WF-2',
  })
  request.mockResolvedValueOnce(
    Response.json({ state: 'configured', project_id: '42', item_id: 'FB-2', attached: true })
  )
  expect(await channel.lookup(target, 'WF-2')).toMatchObject({
    state: 'submitted',
    item_id: 'FB-2',
    report_id: 'WF-2',
  })
})

test.each(['too_large', 'unsupported', 'failed'])(
  'recovers the attachment error %s without another upload',
  async reason => {
    const { channel, request } = setup()
    const target = await review(channel)
    request.mockResolvedValueOnce(
      Response.json({
        state: 'configured',
        project_id: '42',
        item_id: 'FB-1',
        attached: false,
        attachment_error: reason,
      })
    )
    expect(await channel.lookup(target, 'WF-1')).toMatchObject({
      state: 'partial',
      item_id: 'FB-1',
      attachment_error: reason,
    })
    expect((request.mock.calls[1][1]?.body as FormData).has('bundle')).toBe(false)
  }
)
