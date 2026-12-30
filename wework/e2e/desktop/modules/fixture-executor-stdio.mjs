import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { appendProcessOutput } from './shared.mjs'

export async function requestFixtureExecutor({
  binary,
  configPath,
  env,
  logPath,
  method,
  params,
  timeoutMs,
}) {
  const id = 'desktop-e2e-provider-setup'
  const executor = spawn(binary, ['--config', configPath], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: executor.stdout })
  const finished = once(executor, 'close')
  const abort = new AbortController()
  const deadline = setTimeout(
    () => abort.abort(new Error(`${method} timed out; see ${logPath}`)),
    timeoutMs
  )
  try {
    await appendProcessOutput(executor.stderr, logPath, executor)
    const response = new Promise((resolve, reject) => {
      lines.on('line', line => {
        try {
          const reply = JSON.parse(line)
          if (reply.id === id) resolve(reply)
        } catch (error) {
          reject(error)
        }
      })
      abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true })
      executor.stdin.on('error', reject)
    })
    executor.stdin.write(`${JSON.stringify({ type: 'request', id, method, params })}\n`)
    const result = await Promise.race([
      response,
      finished.then(([code]) => {
        throw new Error(`Fixture Executor exited (${code}) during ${method}; see ${logPath}`)
      }),
    ])
    assert.equal(result.ok, true, result.error?.message)
    executor.stdin.end()
    const [code] = await Promise.race([
      finished,
      once(abort.signal, 'abort').then(() => {
        throw abort.signal.reason
      }),
    ])
    assert.equal(code, 0, `Fixture Executor did not exit cleanly; see ${logPath}`)
    return result.result
  } finally {
    clearTimeout(deadline)
    lines.close()
    if (executor.exitCode === null && executor.signalCode === null) {
      executor.kill('SIGKILL')
      await finished.catch(() => {})
    }
  }
}
