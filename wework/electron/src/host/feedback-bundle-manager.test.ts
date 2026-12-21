import { FeedbackChannel } from './feedback-channel.js'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { FeedbackBundleManager } from './feedback-bundle-manager.js'

async function previewFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'feedback-logs-'))
  const captureScreenshot = vi.fn<() => Promise<Buffer | null>>()
  const preview = (logDirectories: string[], includeScreenshot = false) =>
    new FeedbackBundleManager({
      channel: new FeedbackChannel(),
      captureScreenshot,
      logDirectories,
      appVersion: () => '1',
      cacheDirectory: dir,
      downloadsDirectory: () => dir,
    }).preview({
      note: 'issue',
      includeRuntimeLogs: true,
      includeSystemInfo: false,
      includeScreenshot,
      includeTaskInfo: false,
      taskContext: null,
      composerDiagnostics: null,
      attachments: [],
    })
  return { dir, preview, captureScreenshot }
}

test('feedback only captures an opted-in screenshot and can preview without it on failure', async () => {
  const { dir, preview, captureScreenshot } = await previewFixture()
  try {
    await preview([])
    expect(captureScreenshot).not.toHaveBeenCalled()
    captureScreenshot.mockRejectedValueOnce(new Error('Window closed'))
    expect((await preview([], true)).skipped).toContain('screenshot')
    captureScreenshot.mockResolvedValueOnce(Buffer.from('page'))
    const result = await preview([], true)
    expect(result.entries).toContainEqual(
      expect.objectContaining({ archivePath: 'screenshot.png', sizeBytes: 4, content: null })
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('missing log roots are optional, while read failures give one path-free warning', async () => {
  const { dir, preview } = await previewFixture()
  try {
    const missing = join(dir, 'optional')
    const log = join(dir, 'app.log')
    await writeFile(log, 'application started')
    expect(await preview([missing])).toMatchObject({ skipped: ['runtimeLogs'], warnings: [] })
    const partial = await preview([missing, dir])
    expect(partial.warnings).toEqual([])
    expect(partial.skipped).toEqual([])
    expect(partial.entries).toContainEqual(
      expect.objectContaining({ archivePath: 'logs/app/app.log', content: 'application started' })
    )
    // A regular file in place of a log directory fails even under privileged test users.
    expect((await preview([log, join(log, 'nested'), dir])).warnings).toEqual(['logs_unreadable'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
