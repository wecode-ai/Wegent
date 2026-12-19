import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createDevtoolsClient, writeDiagnosticFile } from '../../../scripts/ai-verify-devtools.mjs'

export async function startRendererCpuProfile(
  directory,
  fileName,
  timeoutMs,
  { captureControlDiagnostics = false } = {}
) {
  let client
  let target
  let phase = 'control-registry'
  try {
    client = await createDevtoolsClient(directory, timeoutMs)
    phase = 'enumerate-targets'
    const targets = await client({ action: 'targets' })
    phase = 'select-main-window'
    target = targets.find(
      entry =>
        entry.type === 'window' &&
        !entry.url.startsWith('devtools:') &&
        !entry.url.includes('startup-splash')
    )?.id
    assert.ok(target, 'The main renderer is unavailable for CPU sampling')
    phase = 'enable-profiler'
    await client({ action: 'command', target, method: 'Profiler.enable' })
    phase = 'start-profiler'
    await client({ action: 'command', target, method: 'Profiler.start' })
  } catch (error) {
    if (target) await client({ action: 'detach', target }).catch(() => {})
    console.info('[desktop-e2e-profile] CPU profile unavailable', {
      phase,
      name: error.name,
      code: error.code,
    })
    return async () => {}
  }
  const startedAt = Date.now()
  let stopping
  return () =>
    (stopping ??= (async () => {
      try {
        const { profile } = await client({ action: 'command', target, method: 'Profiler.stop' })
        await writeDiagnosticFile(join(directory, fileName), {
          ...profile,
          startedAtUnixMs: startedAt,
          finishedAtUnixMs: Date.now(),
        })
      } catch {
        console.info('[desktop-e2e-profile] CPU profile unavailable', { phase: 'stop' })
      } finally {
        if (captureControlDiagnostics) {
          try {
            const snapshot = await client({
              action: 'command',
              target,
              method: 'Runtime.evaluate',
              params: {
                expression: 'window.__WEWORK_E2E__?.getControlDiagnostics()',
                returnByValue: true,
              },
            })
            assert.ok(Array.isArray(snapshot.result?.value), 'Control diagnostics unavailable')
            await writeDiagnosticFile(
              join(directory, `${fileName}.transport.json`),
              snapshot.result.value
            )
          } catch {
            console.info('[desktop-e2e-profile] Renderer transport diagnostics unavailable')
          }
        }
        await client({ action: 'detach', target }).catch(() => {})
      }
    })())
}
