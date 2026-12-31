import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { waitForValue } from '../modules/collaboration-cloud-story-checks.mjs'
import assert from 'node:assert/strict'
import { createDevtoolsClient } from '../../../scripts/ai-verify-devtools.mjs'

export async function mainRenderer(resultDir, timeoutMs) {
  const client = await createDevtoolsClient(resultDir, timeoutMs)
  const target = (await client({ action: 'targets' })).find(
    item =>
      item.type === 'window' &&
      !item.url.startsWith('devtools:') &&
      !item.url.includes('startup-splash')
  )
  assert.ok(Number.isInteger(target?.pid) && target.pid > 1, 'Missing isolated Electron renderer')
  return target.pid
}

export async function pauseUntilExpired(app, pid) {
  assert.equal(app.exitCode, null)
  let stopped = true
  function resume() {
    if (!stopped) return
    stopped = false
    process.off('exit', resume)
    if (app.exitCode === null) process.kill(pid, 'SIGCONT')
  }
  process.kill(pid, 'SIGSTOP')
  process.once('exit', resume)
  // Hold the producer through expiry even if a rotation raced the plugin's startup.
  const timer = setTimeout(resume, 8000 + 1200)
  try {
    await waitForValue(
      async () =>
        (
          await promisify(execFile)('ps', ['-p', String(pid), '-o', 'stat='], { timeout: 1000 })
        ).stdout.trim(),
      state => state.startsWith('T'),
      'isolated renderer stopped before sampling the credential',
      2500
    )
  } catch (error) {
    clearTimeout(timer)
    resume()
    throw error
  }
  return () => {
    clearTimeout(timer)
    resume()
  }
}
