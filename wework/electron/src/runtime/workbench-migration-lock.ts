import { spawn } from 'node:child_process'
import { basename, dirname, join } from 'node:path'

export interface WorkbenchMigrationLock {
  assertHeld(): void
  release(): Promise<void>
}

export type WorkbenchMigrationLockAdapter = (resources: string[]) => Promise<WorkbenchMigrationLock>

export function executorMigrationLock(
  executorPath: string,
  options: { wait?: boolean; signal?: AbortSignal } = {}
): WorkbenchMigrationLockAdapter {
  return async resources => {
    if (options.signal?.aborted) {
      throw new Error('Workbench Home migration lock aborted')
    }
    const files = [
      ...new Set(
        resources.map(path => join(dirname(path), `.wework-home-migration-${basename(path)}.lock`))
      ),
    ].sort()
    const child = spawn(
      executorPath.trim(),
      [
        '--workbench-lock',
        JSON.stringify(files),
        '--version',
        ...(options.wait ? ['--workbench-lock-wait'] : []),
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
        },
        windowsHide: true,
      }
    )
    let closed = false
    let spawnError = false
    child.stdin.on('error', () => {
      spawnError = true
    })
    const ended = new Promise<number | null>(accept => {
      child.once('error', () => {
        spawnError = true
        closed = true
        accept(null)
      })
      child.once('close', code => {
        closed = true
        accept(code)
      })
    })
    child.stderr.resume()
    let timeout: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
      await new Promise<void>((accept, reject) => {
        let output = ''
        let settled = false
        const fail = (message = 'Workbench Home migration lock unavailable') => {
          if (settled) return
          settled = true
          reject(new Error(message))
        }
        if (!options.wait) {
          timeout = setTimeout(() => fail(), 5_000)
        }
        if (options.signal) {
          onAbort = () => fail('Workbench Home migration lock aborted')
          if (options.signal.aborted) {
            onAbort()
            return
          }
          options.signal.addEventListener('abort', onAbort, { once: true })
        }
        child.once('error', () => fail())
        void ended.then(() => fail())
        child.stdout.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => {
          output += chunk
          if (output.length > 4096) return fail()
          if (!output.includes('\n')) return
          try {
            const response = JSON.parse(output.trim())
            if (response?.protocol_version !== 1 || response?.locked !== true) return fail()
            if (settled) return
            settled = true
            accept()
          } catch {
            fail()
          }
        })
      })
    } catch (error) {
      child.kill('SIGKILL')
      child.stdin.destroy()
      await ended
      throw error
    } finally {
      clearTimeout(timeout)
      if (onAbort) options.signal?.removeEventListener('abort', onAbort)
    }
    const assertHeld = () => {
      if (closed || spawnError || child.exitCode !== null || child.signalCode !== null) {
        throw new Error('Workbench Home migration lock process exited unexpectedly')
      }
    }
    return {
      assertHeld,
      async release() {
        const wasLost = closed || spawnError || child.exitCode !== null || child.signalCode !== null
        child.stdin.end()
        const kill = setTimeout(() => child.kill('SIGKILL'), 5_000)
        try {
          const code = await ended
          if (wasLost || code !== 0) throw new Error('Workbench Home migration lock release failed')
        } finally {
          clearTimeout(kill)
        }
      },
    }
  }
}
