import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { join, toNamespacedPath } from 'node:path'
import { writeDiagnosticFile } from '../../../scripts/ai-verify-devtools.mjs'
import { waitForValue } from '../modules/wait.mjs'

const STALE_IMAGES = 12
const OLD_DATE = new Date('2000-01-01T00:00:00Z')
const IMAGE_PREFIX = 'wework-image-preview-'
// Chromium trace completion has a separate 15s deadline in live-renderer-diagnostics.ts.
const TRACE_EXPORT_TIMEOUT_MS = 15_000

function summarizeFilesystemTrace(events, paths) {
  const operations = {}
  const pending = new Set()
  let peak = 0
  for (const event of events.toSorted((left, right) => left.ts - right.ts)) {
    if (event.cat !== 'node.fs.async') continue
    const key = `${event.pid}:${event.id2?.local}`
    if (event.ph === 'e') pending.delete(key)
    if (event.ph !== 'b' || !paths.has(event.args?.path)) continue
    assert.ok(event.id2?.local, 'Filesystem request is missing its trace identity')
    assert.ok(!pending.has(key), 'Filesystem request reused an in-flight trace identity')
    operations[event.name] = (operations[event.name] ?? 0) + 1
    pending.add(key)
    peak = Math.max(peak, pending.size)
  }
  assert.equal(pending.size, 0, 'Filesystem trace ended with unfinished fixture requests')
  return { operations, peak }
}

function tracedPaths(paths) {
  return new Set(paths.flatMap(path => [path, toNamespacedPath(path)]))
}

async function readTrace(path) {
  let contents
  try {
    contents = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'missing' }
    throw error
  }
  try {
    const { traceEvents } = JSON.parse(contents) ?? {}
    if (Array.isArray(traceEvents)) return traceEvents
    return { state: 'missing traceEvents array', bytes: Buffer.byteLength(contents) }
  } catch (error) {
    if (error instanceof SyntaxError)
      return { state: 'invalid JSON', bytes: Buffer.byteLength(contents) }
    throw error
  }
}

export async function createDesktopScenario({ executorHome, resultDir, uiTimeoutMs }) {
  const directory = await realpath(resultDir)
  const temp = join(directory, 'image-cleanup-fixtures')
  await mkdir(temp)
  const logs = join(executorHome, 'logs')
  const tracePath = join(directory, 'idle-filesystem-raw-trace.json')
  const stale = Array.from({ length: STALE_IMAGES }, (_, index) => `${IMAGE_PREFIX}stale-${index}`)
  const fresh = `${IMAGE_PREFIX}fresh`
  const unrelated = 'other-application'
  const oldLog = join(logs, 'io-fixture-expired.log')
  const freshLog = join(logs, 'io-fixture-active.log')
  const unrelatedLog = join(logs, 'io-fixture-keep.json')
  const imagePaths = [temp]
  await mkdir(logs, { recursive: true })
  for (const name of [...stale, fresh, unrelated]) {
    const path = join(temp, name)
    const image = join(path, 'preview.png')
    await mkdir(path)
    await writeFile(image, 'preview')
    if (name !== fresh) await utimes(path, OLD_DATE, OLD_DATE)
    imagePaths.push(path, image)
  }
  for (const path of [oldLog, freshLog, unrelatedLog]) await writeFile(path, 'fixture')
  await utimes(oldLog, OLD_DATE, OLD_DATE)

  return {
    appEnvironment: {
      WEWORK_E2E_FILESYSTEM_TRACE: tracePath,
      WEWORK_E2E_SYSTEM_PRESSURE: 'idle',
      WEWORK_E2E_BACKGROUND_WINDOW: '0',
    },
    async verify(control) {
      // Wait independently for idle scheduling, the serial sweep, and trace finalization.
      // Observe the cleanup from the runner so its own reads are outside the trace.
      try {
        await waitForValue(
          () => readdir(temp),
          remaining => stale.some(name => !remaining.includes(name)),
          'Electron did not start removing expired fixture directories',
          uiTimeoutMs
        )
      } catch (error) {
        try {
          const debug = JSON.parse(
            await control.command('getWorkbenchDebugSnapshot', 'body', { value: 'state-only' })
          )
          console.info('[idle-filesystem-io] Scheduler at cleanup deadline', debug.idleTasks)
        } catch (diagnosticError) {
          console.warn(
            '[idle-filesystem-io] Scheduler diagnostics unavailable',
            diagnosticError.message
          )
        }
        throw error
      }
      await waitForValue(
        () => readdir(temp),
        remaining => stale.every(name => !remaining.includes(name)),
        'Electron idle cleanup did not remove the expired fixture directories',
        uiTimeoutMs
      )
      const events = await waitForValue(
        () => readTrace(tracePath),
        Array.isArray,
        'Electron did not finalize the filesystem trace after idle cleanup',
        Math.max(uiTimeoutMs, TRACE_EXPORT_TIMEOUT_MS)
      )
      const images = summarizeFilesystemTrace(events, tracedPaths(imagePaths))
      const root = summarizeFilesystemTrace(events, tracedPaths([temp]))
      const logFiles = summarizeFilesystemTrace(events, tracedPaths([oldLog, freshLog]))
      const unrelatedFiles = summarizeFilesystemTrace(
        events,
        tracedPaths([unrelatedLog, join(temp, unrelated), join(temp, unrelated, 'preview.png')])
      )
      await writeDiagnosticFile(join(directory, 'idle-filesystem-io.json'), {
        images,
        root,
        logFiles,
        unrelatedFiles,
      })
      assert.deepEqual(root.operations, { scandir: 1 }, 'Idle cleanup rescanned the temp root')
      assert.equal(
        images.operations.stat,
        STALE_IMAGES + 1,
        'Image metadata reads exceeded the budget'
      )
      assert.equal(
        images.operations.unlink,
        STALE_IMAGES,
        'Stale images were not each removed once'
      )
      assert.equal(images.peak, 1, 'Idle image cleanup issued concurrent filesystem requests')
      assert.deepEqual(
        logFiles.operations,
        { lstat: 2, unlink: 1 },
        'Log retention repeated fixture I/O'
      )
      assert.deepEqual(unrelatedFiles.operations, {}, 'Maintenance touched unrelated files')
      const remainingImages = await readdir(temp)
      assert.ok(
        stale.every(name => !remainingImages.includes(name)),
        'Stale image directory survived'
      )
      for (const name of [fresh, unrelated])
        assert.equal(await readFile(join(temp, name, 'preview.png'), 'utf8'), 'preview')
      await assert.rejects(readFile(oldLog), { code: 'ENOENT' })
      for (const path of [freshLog, unrelatedLog])
        assert.equal(await readFile(path, 'utf8'), 'fixture')
      return { images, logFiles }
    },
    async cleanup() {
      await Promise.all([
        rm(tracePath, { force: true }),
        rm(temp, {
          recursive: true,
          force: true,
          maxRetries: process.platform === 'win32' ? 20 : 0,
          retryDelay: 100,
        }),
      ])
    },
  }
}
