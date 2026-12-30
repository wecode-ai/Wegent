import { readFile } from 'node:fs/promises'
import { fetchLocalRuntime } from './runtime-request.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'

export async function restartCodexWhenIdle(restart, timeoutMs) {
  // A rejected idle-only restart has not interrupted or restarted any work.
  return waitForValue(
    restart,
    result => result.restarted === true,
    'The native app server did not become idle before loading the model catalog',
    timeoutMs
  )
}

export async function currentExecutorPid(control) {
  const diagnostics = JSON.parse(await control.command('getDesktopRuntimeDiagnostics', 'body'))
  const pid = Number(diagnostics.executorPid)
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

async function hasRestartedProtocol(path, pid, restartRequestedAt) {
  let later = ''
  for (let rotation = 0; ; rotation++) {
    const chunk = await readFile(rotation ? `${path}.${rotation}` : path, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (chunk === null) {
      if (rotation === 0) continue // The supervisor may be renaming the active log.
      return false
    }
    const marker = ` [supervisor] spawned pid=${pid} `
    const spawn = chunk.lastIndexOf(marker)
    if (spawn >= 0) {
      const timestamp = chunk.slice(chunk.lastIndexOf('\n', spawn) + 1, spawn)
      if (timestamp < restartRequestedAt) return false
      const processLog = (chunk.slice(spawn + marker.length) + later).split(
        /\[supervisor\] (?:exited|spawned)\b/,
        1
      )[0]
      return /app IPC request started request_id=(\S+) method=executor\.protocol\.describe[\s\S]*?app IPC request finished request_id=\1 method=executor\.protocol\.describe[^\n]*ok=true/.test(
        processLog
      )
    }
    // Each retained file starts with a timestamp written by the supervisor.
    if (chunk.length && chunk.slice(0, 24) < restartRequestedAt) return false
    later = chunk + later
  }
}

async function bridgeIsReady(control, origin, timeoutMs) {
  try {
    // This endpoint succeeds only after the bridge caches its negotiated method list.
    const response = await fetchLocalRuntime(control, `${origin}/wework/executor/v1`, {
      headers: { accept: 'application/json' },
      timeoutMs,
    })
    return response.ok
  } catch (error) {
    if (error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error.name))
      return false
    throw error
  }
}

export async function waitForRestartedExecutor({
  control,
  originalPid,
  executorLogPath,
  restartRequestedAt,
  timeoutMs,
}) {
  const startedAt = Date.now()
  const origin = await control.command('getLocationOrigin', 'body')
  let negotiatedPid
  while (Date.now() - startedAt < timeoutMs) {
    const pid = await currentExecutorPid(control)
    if (
      pid &&
      pid !== originalPid &&
      pid !== negotiatedPid &&
      (await hasRestartedProtocol(executorLogPath, pid, restartRequestedAt))
    ) {
      negotiatedPid = pid
    }
    if (
      pid &&
      pid !== originalPid &&
      pid === negotiatedPid &&
      (await bridgeIsReady(control, origin, Math.max(1, timeoutMs - (Date.now() - startedAt))))
    ) {
      return pid
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The restarted executor did not become protocol-ready through the DSH bridge')
}
