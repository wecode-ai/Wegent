import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { openLocalWorkspace } from './local-workspace-openers.js'

const { accessMock, execFileMock } = vi.hoisted(() => {
  const execFileMock = vi.fn()
  Object.defineProperty(execFileMock, Symbol.for('nodejs.util.promisify.custom'), {
    value: (...args: unknown[]) =>
      new Promise<{ stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
        execFileMock(...args, (error: unknown, stdout?: string, stderr?: string) => {
          if (error) rejectPromise(error)
          else resolvePromise({ stdout: stdout ?? '', stderr: stderr ?? '' })
        })
      }),
  })
  return { accessMock: vi.fn(), execFileMock }
})

vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: execFileMock,
}))

vi.mock('node:fs/promises', async importOriginal => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  access: accessMock,
}))

describe('Rex workspace openers', () => {
  beforeEach(() => {
    accessMock.mockRejectedValue(new Error('Path is not installed'))
    execFileMock.mockClear()
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args.at(-1)
      if (typeof callback === 'function') {
        callback(new Error('Spotlight result is unavailable'), '', '')
      }
      return undefined
    })
  })

  test.runIf(process.platform === 'darwin')('opens a Rex workspace through its CLI', async () => {
    const rexApp = '/Applications/Rex.app'
    const rexServerEndpoint = 'unix:///tmp/wework-rex.sock'
    const rexCli = join(
      homedir(),
      'Library',
      'Application Support',
      'com.superlogical.rex',
      'RexServer',
      'Versions',
      'Current',
      'Rex Server.app',
      'Contents',
      'MacOS',
      'rex'
    )
    const previousRexServer = process.env.REX_SERVER
    process.env.REX_SERVER = 'remote.example:9999'
    try {
      accessMock.mockImplementation(async path => {
        if (path === rexApp || path === rexCli) return
        throw new Error('Path is not installed')
      })
      let sessions: Array<{ session_id: string; label: string }> = []
      execFileMock.mockImplementation((...args: unknown[]) => {
        const file = String(args[0])
        const commandArgs = Array.isArray(args[1]) ? args[1].map(String) : []
        const rexArgs = commandArgs[0] === '-S' ? commandArgs.slice(2) : commandArgs
        const callback = args.at(-1)
        if (typeof callback !== 'function') return undefined
        if (file === '/usr/bin/mdfind') {
          callback(new Error('Spotlight result is unavailable'), '', '')
          return undefined
        }
        if (file === '/usr/bin/open') {
          callback(null, '', '')
          return undefined
        }
        if (file === rexCli && commandArgs[0] === 'whoami') {
          callback(null, JSON.stringify({ endpoint: rexServerEndpoint }), '')
          return undefined
        }
        if (file === rexCli && rexArgs[0] === 'ls') {
          callback(null, JSON.stringify({ sessions }), '')
          return undefined
        }
        if (file === rexCli && rexArgs[0] === 'new') {
          sessions = [{ session_id: 'session:test', label: rexArgs[1] }]
          callback(
            null,
            JSON.stringify({
              session_id: 'session:test',
              initial_windows: [{ window_id: 'window:test', block_ids: ['block:test'] }],
            }),
            ''
          )
          return undefined
        }
        if (file === rexCli && rexArgs[0] === 'client' && rexArgs[1] === 'ls') {
          callback(
            null,
            JSON.stringify({
              clients: [
                {
                  client_id: 'client:remote',
                  connection_state: 'connected',
                  info: { kind: 'app', platform: 'macos' },
                  principal: { kind: 'peer', transport: 'tcp', display: 'other-mac' },
                },
                {
                  client_id: 'client:lost',
                  connection_state: 'lost',
                  info: { kind: 'app', platform: 'macos' },
                },
                {
                  client_id: 'client:app',
                  connection_state: 'connected',
                  info: { kind: 'app', platform: 'macos' },
                  principal: { kind: 'peer', transport: 'unix', display: 'local' },
                },
              ],
            }),
            ''
          )
          return undefined
        }
        if (file === rexCli && rexArgs[0] === '-C' && rexArgs[2] === 'do') {
          callback(null, '', '')
          return undefined
        }
        callback(new Error('Not found'), '', '')
        return undefined
      })

      await openLocalWorkspace('rex', '/workspace/rex/.')

      const newCallsAfterCreate = execFileMock.mock.calls.filter(
        call =>
          String(call[0]) === rexCli &&
          Array.isArray(call[1]) &&
          call[1][0] === '-S' &&
          call[1][2] === 'new'
      )
      expect(newCallsAfterCreate).toHaveLength(1)
      const createdArgs = (newCallsAfterCreate[0][1] as string[]).slice(2)
      const pathHash = createHash('sha256').update('/workspace/rex').digest('hex').slice(0, 6)
      expect(createdArgs[1]).toBe(`[Wework]rex (${pathHash})`)

      expect(execFileMock).toHaveBeenCalledWith(
        '/usr/bin/open',
        ['-a', rexApp],
        expect.objectContaining({ timeout: 10_000 }),
        expect.any(Function)
      )
      expect(execFileMock).toHaveBeenCalledWith(
        rexCli,
        ['-S', rexServerEndpoint, 'new', createdArgs[1], '--cwd', '/workspace/rex', '--json'],
        expect.objectContaining({ timeout: 10_000 }),
        expect.any(Function)
      )
      expect(execFileMock).toHaveBeenCalledWith(
        rexCli,
        ['-S', rexServerEndpoint, 'client', 'ls', '--json'],
        expect.objectContaining({ timeout: 3_000 }),
        expect.any(Function)
      )
      expect(execFileMock).toHaveBeenCalledWith(
        rexCli,
        [
          '-S',
          rexServerEndpoint,
          '-C',
          'client:app',
          'do',
          'session.select',
          'session_id=session:test',
          'window_id=window:test',
        ],
        expect.objectContaining({ timeout: 8_000 }),
        expect.any(Function)
      )

      await openLocalWorkspace('rex', '/workspace/rex')

      const newCallsAfterReuse = execFileMock.mock.calls.filter(
        call =>
          String(call[0]) === rexCli &&
          Array.isArray(call[1]) &&
          call[1][0] === '-S' &&
          call[1][2] === 'new'
      )
      expect(newCallsAfterReuse).toHaveLength(1)
      expect(execFileMock).toHaveBeenCalledWith(
        rexCli,
        [
          '-S',
          rexServerEndpoint,
          '-C',
          'client:app',
          'do',
          'session.select',
          'session_id=session:test',
        ],
        expect.objectContaining({ timeout: 8_000 }),
        expect.any(Function)
      )

      const rexCalls = execFileMock.mock.calls.filter(call => String(call[0]) === rexCli)
      for (const call of rexCalls) {
        const options = call[2] as { env: NodeJS.ProcessEnv }
        expect(options.env).not.toHaveProperty('REX_SERVER')
      }
      const sessionCalls = rexCalls.filter(call => {
        const args = Array.isArray(call[1]) ? (call[1] as string[]) : []
        return args[0] !== 'whoami'
      })
      expect(sessionCalls.length).toBeGreaterThan(0)
      for (const call of sessionCalls) {
        const args = call[1] as string[]
        expect(args[0]).toBe('-S')
        expect(args[1]).toBe(rexServerEndpoint)
      }
    } finally {
      if (previousRexServer === undefined) delete process.env.REX_SERVER
      else process.env.REX_SERVER = previousRexServer
    }
  })

  test.runIf(process.platform === 'darwin')(
    'fails actionably when the Rex server cannot be resolved',
    async () => {
      const rexApp = '/Applications/Rex.app'
      const rexCli = join(
        homedir(),
        'Library',
        'Application Support',
        'com.superlogical.rex',
        'RexServer',
        'Versions',
        'Current',
        'Rex Server.app',
        'Contents',
        'MacOS',
        'rex'
      )
      accessMock.mockImplementation(async path => {
        if (path === rexApp || path === rexCli) return
        throw new Error('Path is not installed')
      })
      execFileMock.mockImplementation((...args: unknown[]) => {
        const file = String(args[0])
        const commandArgs = Array.isArray(args[1]) ? args[1].map(String) : []
        const callback = args.at(-1)
        if (typeof callback !== 'function') return undefined
        if (file === '/usr/bin/mdfind') {
          callback(new Error('Spotlight result is unavailable'), '', '')
          return undefined
        }
        if (file === rexCli && commandArgs[0] === 'whoami') {
          callback(new Error('Rex server unavailable'), '', '')
          return undefined
        }
        callback(new Error('Not found'), '', '')
        return undefined
      })

      await expect(openLocalWorkspace('rex', '/workspace/rex')).rejects.toThrow(
        'Rex server is not available: Rex server unavailable'
      )
      expect(execFileMock.mock.calls.some(call => String(call[0]) === '/usr/bin/open')).toBe(false)
    }
  )

  test.runIf(process.platform === 'darwin')(
    'opens Rex but reports when the CLI is unavailable',
    async () => {
      const rexApp = '/Applications/Rex.app'
      accessMock.mockImplementation(async path => {
        if (path === rexApp) return
        throw new Error('Path is not installed')
      })
      execFileMock.mockImplementation((...args: unknown[]) => {
        const file = String(args[0])
        const callback = args.at(-1)
        if (typeof callback !== 'function') return undefined
        if (file === '/usr/bin/mdfind') {
          callback(new Error('Spotlight result is unavailable'), '', '')
          return undefined
        }
        if (file === '/usr/bin/open') {
          callback(null, '', '')
          return undefined
        }
        callback(new Error('Not found'), '', '')
        return undefined
      })

      await expect(openLocalWorkspace('rex', '/workspace/rex')).rejects.toThrow(
        'Rex CLI was not found'
      )
      expect(execFileMock).toHaveBeenCalledWith(
        '/usr/bin/open',
        ['-a', rexApp, '/workspace/rex'],
        expect.objectContaining({ timeout: 10_000 }),
        expect.any(Function)
      )
    }
  )

  test.runIf(process.platform === 'darwin')(
    'rejects an invalid Rex session listing instead of creating a session',
    async () => {
      const rexApp = '/Applications/Rex.app'
      const rexCli = join(
        homedir(),
        'Library',
        'Application Support',
        'com.superlogical.rex',
        'RexServer',
        'Versions',
        'Current',
        'Rex Server.app',
        'Contents',
        'MacOS',
        'rex'
      )
      accessMock.mockImplementation(async path => {
        if (path === rexApp || path === rexCli) return
        throw new Error('Path is not installed')
      })
      const newCalls: string[][] = []
      execFileMock.mockImplementation((...args: unknown[]) => {
        const file = String(args[0])
        const commandArgs = Array.isArray(args[1]) ? args[1].map(String) : []
        const rexArgs = commandArgs[0] === '-S' ? commandArgs.slice(2) : commandArgs
        const callback = args.at(-1)
        if (typeof callback !== 'function') return undefined
        if (file === '/usr/bin/mdfind') {
          callback(new Error('Spotlight result is unavailable'), '', '')
          return undefined
        }
        if (file === '/usr/bin/open') {
          callback(null, '', '')
          return undefined
        }
        if (file === rexCli && commandArgs[0] === 'whoami') {
          callback(null, JSON.stringify({ endpoint: 'unix:///tmp/wework-rex.sock' }), '')
          return undefined
        }
        if (file === rexCli && rexArgs[0] === 'ls') {
          callback(null, JSON.stringify({}), '')
          return undefined
        }
        if (file === rexCli && rexArgs[0] === 'new') {
          newCalls.push(rexArgs)
          callback(null, JSON.stringify({ session_id: 'session:test' }), '')
          return undefined
        }
        callback(new Error('Not found'), '', '')
        return undefined
      })

      await expect(openLocalWorkspace('rex', '/workspace/rex')).rejects.toThrow(
        'Rex session listing did not include sessions'
      )
      expect(newCalls).toHaveLength(0)
    }
  )

  test.runIf(process.platform === 'darwin')(
    'rejects ambiguous Rex app clients without device identity',
    async () => {
      const rexApp = '/Applications/Rex.app'
      const rexCli = join(
        homedir(),
        'Library',
        'Application Support',
        'com.superlogical.rex',
        'RexServer',
        'Versions',
        'Current',
        'Rex Server.app',
        'Contents',
        'MacOS',
        'rex'
      )
      accessMock.mockImplementation(async path => {
        if (path === rexApp || path === rexCli) return
        throw new Error('Path is not installed')
      })
      execFileMock.mockImplementation((...args: unknown[]) => {
        const file = String(args[0])
        const commandArgs = Array.isArray(args[1]) ? args[1].map(String) : []
        const rexArgs = commandArgs[0] === '-S' ? commandArgs.slice(2) : commandArgs
        const callback = args.at(-1)
        if (typeof callback !== 'function') return undefined
        if (file === '/usr/bin/mdfind') {
          callback(new Error('Spotlight result is unavailable'), '', '')
          return undefined
        }
        if (file === '/usr/bin/open') {
          callback(null, '', '')
          return undefined
        }
        if (file === rexCli && commandArgs[0] === 'whoami') {
          callback(null, JSON.stringify({ endpoint: 'unix:///tmp/wework-rex.sock' }), '')
          return undefined
        }
        if (file === rexCli && rexArgs[0] === 'ls') {
          callback(null, JSON.stringify({ sessions: [] }), '')
          return undefined
        }
        if (file === rexCli && rexArgs[0] === 'new') {
          callback(null, JSON.stringify({ session_id: 'session:test' }), '')
          return undefined
        }
        if (file === rexCli && rexArgs[0] === 'client' && rexArgs[1] === 'ls') {
          callback(
            null,
            JSON.stringify({
              clients: [
                {
                  client_id: 'client:first',
                  connection_state: 'connected',
                  info: { kind: 'app', platform: 'macos' },
                },
                {
                  client_id: 'client:second',
                  connection_state: 'connected',
                  info: { kind: 'app', platform: 'macos' },
                },
              ],
            }),
            ''
          )
          return undefined
        }
        callback(new Error('Not found'), '', '')
        return undefined
      })

      vi.useFakeTimers()
      try {
        const pending = openLocalWorkspace('rex', '/workspace/rex')
        const rejection = expect(pending).rejects.toThrow('Rex app client is ambiguous')
        await vi.advanceTimersByTimeAsync(6_000)
        await rejection
      } finally {
        vi.useRealTimers()
      }
    }
  )
})
