import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import {
  listLocalWorkspaceOpeners,
  openFileInWorkspaceApp,
  openLocalWorkspace,
  saveCustomWorkspaceOpener,
} from './local-workspace-openers.js'

const { accessMock, execFileMock, spawnMock } = vi.hoisted(() => {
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
  return {
    accessMock: vi.fn(),
    execFileMock,
    spawnMock: vi.fn(),
  }
})

vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: execFileMock,
  spawn: spawnMock,
}))

vi.mock('node:fs/promises', async importOriginal => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  access: accessMock,
}))

async function importFreshOpeners() {
  vi.resetModules()
  return import('./local-workspace-openers.js')
}

describe('local workspace openers', () => {
  test.each(['vscode', 'cursor', 'terminal', 'rex', 'file-manager', 'custom'])(
    'opens a file through the selected %s target',
    async opener => {
      const directory = await mkdtemp(join(tmpdir(), 'wework-file-opener-'))
      const path = join(directory, 'test document.md')
      const services = { open: vi.fn().mockResolvedValue(undefined), reveal: vi.fn() }
      try {
        await writeFile(path, 'test')
        await openFileInWorkspaceApp(opener, path, services)
        const terminal = opener === 'terminal' || opener === 'rex'
        if (opener === 'file-manager') {
          expect(services.reveal).toHaveBeenCalledExactlyOnceWith(path)
          expect(services.open).not.toHaveBeenCalled()
        } else {
          expect(services.open).toHaveBeenCalledExactlyOnceWith(opener, terminal ? directory : path)
          expect(services.reveal).not.toHaveBeenCalled()
        }
        vi.clearAllMocks()
        await openFileInWorkspaceApp(opener, directory, services)
        if (opener === 'file-manager') {
          expect(services.reveal).toHaveBeenCalledExactlyOnceWith(directory)
          expect(services.open).not.toHaveBeenCalled()
        } else {
          expect(services.open).toHaveBeenCalledExactlyOnceWith(opener, directory)
          expect(services.reveal).not.toHaveBeenCalled()
        }
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  )
  beforeEach(() => {
    accessMock.mockRejectedValue(new Error('Path is not installed'))
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & { unref: () => void }
      child.unref = vi.fn()
      queueMicrotask(() => child.emit('spawn'))
      return child
    })
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args.at(-1)
      if (typeof callback === 'function') {
        callback(new Error('Spotlight result is unavailable'), '', '')
      }
      return undefined
    })
  })

  test('reports a missing target before attempting to launch the opener', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wework-missing-file-opener-'))
    const services = { open: vi.fn().mockResolvedValue(undefined), reveal: vi.fn() }
    try {
      await expect(
        openFileInWorkspaceApp('vscode', join(directory, 'missing.md'), services)
      ).rejects.toThrow('Workspace target not found:')
      expect(services.open).not.toHaveBeenCalled()
      expect(services.reveal).not.toHaveBeenCalled()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('always exposes the native file manager', async () => {
    await expect(listLocalWorkspaceOpeners()).resolves.toEqual(
      expect.arrayContaining([
        {
          id: 'file-manager',
          category: 'fileManager',
          available: true,
        },
      ])
    )
  })

  test.runIf(process.platform === 'darwin')(
    'loads native application icons with fallback-friendly metadata',
    async () => {
      accessMock.mockImplementation(async path => {
        if (path === '/Applications/VSCodium.app') return
        throw new Error('Path is not installed')
      })
      const loadIcon = vi.fn().mockResolvedValue('data:image/png;base64,AA==')

      const openers = await listLocalWorkspaceOpeners(undefined, loadIcon)

      expect(openers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'vscodium',
            available: true,
            iconDataUrl: 'data:image/png;base64,AA==',
          }),
          expect.objectContaining({
            id: 'file-manager',
            iconDataUrl: 'data:image/png;base64,AA==',
          }),
        ])
      )
      expect(loadIcon).toHaveBeenCalledWith('/Applications/VSCodium.app')
      expect(loadIcon).toHaveBeenCalledWith('/System/Library/CoreServices/Finder.app')
    }
  )

  test.runIf(process.platform === 'darwin')('detects the macOS system Terminal', async () => {
    accessMock.mockImplementation(async (path: string) => {
      if (path === '/System/Applications/Utilities/Terminal.app') return
      throw new Error('Path is not installed')
    })

    const openers = await listLocalWorkspaceOpeners()

    expect(openers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'vscode', category: 'general' }),
        expect.objectContaining({
          id: 'terminal',
          category: 'terminal',
          available: true,
        }),
      ])
    )
    expect(openers.findIndex(opener => opener.id === 'file-manager')).toBeGreaterThan(
      openers.findIndex(opener => opener.id === 'android-studio')
    )
    expect(openers.findIndex(opener => opener.id === 'file-manager')).toBeLessThan(
      openers.findIndex(opener => opener.id === 'terminal')
    )
  })

  test.runIf(process.platform === 'darwin')(
    'detects Zed, Neovide, Emacs and MacVim presets',
    async () => {
      const applicationPaths = new Set([
        '/Applications/VSCodium.app',
        '/Applications/Zed.app',
        '/Applications/Neovide.app',
        '/Applications/Emacs.app',
        '/Applications/MacVim.app',
        '/Applications/PyCharm.app',
        '/Applications/WebStorm.app',
        '/Applications/BBEdit.app',
        '/Applications/Nova.app',
        '/Applications/Rex.app',
      ])
      accessMock.mockImplementation(async path => {
        if (applicationPaths.has(path)) return
        throw new Error('Path is not installed')
      })

      const openers = await listLocalWorkspaceOpeners()

      expect(openers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'vscodium', label: 'VSCodium', available: true }),
          expect.objectContaining({ id: 'zed', label: 'Zed', available: true }),
          expect.objectContaining({ id: 'neovide', label: 'Neovide', available: true }),
          expect.objectContaining({ id: 'emacs', label: 'Emacs', available: true }),
          expect.objectContaining({ id: 'macvim', label: 'MacVim', available: true }),
          expect.objectContaining({ id: 'pycharm', label: 'PyCharm', available: true }),
          expect.objectContaining({ id: 'webstorm', label: 'WebStorm', available: true }),
          expect.objectContaining({ id: 'bbedit', label: 'BBEdit', available: true }),
          expect.objectContaining({ id: 'nova', label: 'Nova', available: true }),
          expect.objectContaining({
            id: 'rex',
            label: 'Rex',
            category: 'terminal',
            available: true,
          }),
        ])
      )
    }
  )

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

      expect(spawnMock).toHaveBeenCalledWith('/usr/bin/open', ['-a', rexApp], {
        detached: true,
        stdio: 'ignore',
      })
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
      expect(spawnMock).not.toHaveBeenCalled()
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
        callback(new Error('Not found'), '', '')
        return undefined
      })

      await expect(openLocalWorkspace('rex', '/workspace/rex')).rejects.toThrow(
        'Rex CLI was not found'
      )
      expect(spawnMock).toHaveBeenCalledWith('/usr/bin/open', ['-a', rexApp, '/workspace/rex'], {
        detached: true,
        stdio: 'ignore',
      })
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

  test('detects the cross-platform Windows editor presets', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const executableSuffixes = [
        '/Programs/VSCodium/VSCodium.exe',
        '/Programs/Zed/zed.exe',
        '/Programs/Neovide/neovide.exe',
        '/Emacs/bin/runemacs.exe',
        '/Programs/IntelliJ IDEA/bin/idea64.exe',
        '/Programs/PyCharm/bin/pycharm64.exe',
        '/Programs/WebStorm/bin/webstorm64.exe',
        '/Programs/GoLand/bin/goland64.exe',
        '/Programs/CLion/bin/clion64.exe',
        '/Programs/Rider/bin/rider64.exe',
        '/Programs/PhpStorm/bin/phpstorm64.exe',
        '/EditPlus/editplus.exe',
      ]
      accessMock.mockImplementation(async candidate => {
        const normalized = String(candidate).replaceAll('\\', '/')
        if (executableSuffixes.some(suffix => normalized.endsWith(suffix))) return
        throw new Error('Path is not installed')
      })
      execFileMock.mockImplementation((...args: unknown[]) => {
        const file = String(args[0])
        const command = Array.isArray(args[1]) ? String(args[1][0]) : ''
        const callback = args.at(-1)
        if (file === 'where.exe' && command === 'devenv' && typeof callback === 'function') {
          callback(
            null,
            'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\Common7\\IDE\\devenv.exe\n',
            ''
          )
          return undefined
        }
        if (file === 'powershell.exe' && typeof callback === 'function') {
          callback(null, '', '')
          return undefined
        }
        if (typeof callback === 'function') callback(new Error('Not found'), '', '')
        return undefined
      })

      const openers = await listLocalWorkspaceOpeners()

      expect(openers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'vscodium', label: 'VSCodium', available: true }),
          expect.objectContaining({ id: 'zed', label: 'Zed', available: true }),
          expect.objectContaining({ id: 'neovide', label: 'Neovide', available: true }),
          expect.objectContaining({ id: 'emacs', label: 'Emacs', available: true }),
          expect.objectContaining({ id: 'intellij-idea', label: 'IntelliJ IDEA', available: true }),
          expect.objectContaining({ id: 'pycharm', label: 'PyCharm', available: true }),
          expect.objectContaining({ id: 'webstorm', label: 'WebStorm', available: true }),
          expect.objectContaining({ id: 'goland', label: 'GoLand', available: true }),
          expect.objectContaining({ id: 'clion', label: 'CLion', available: true }),
          expect.objectContaining({ id: 'rider', label: 'Rider', available: true }),
          expect.objectContaining({ id: 'phpstorm', label: 'PhpStorm', available: true }),
          expect.objectContaining({
            id: 'visual-studio',
            label: 'Visual Studio 2022',
            available: true,
          }),
          expect.objectContaining({ id: 'editplus', label: 'EditPlus', available: true }),
        ])
      )
      expect(
        execFileMock.mock.calls.some(
          call =>
            String(call[0]) === 'where.exe' && Array.isArray(call[1]) && call[1][0] === 'devenv'
        )
      ).toBe(true)
      expect(openers.some(opener => opener.id === 'macvim')).toBe(false)
      expect(openers.some(opener => opener.id === 'notepad-plus-plus')).toBe(false)
      expect(openers.find(opener => opener.id === 'custom')).toEqual(
        expect.objectContaining({ label: 'Custom', available: false })
      )
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  test('refreshes cached Windows shortcut discovery only when requested', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    let shortcutScans = 0
    execFileMock.mockImplementation((...args: unknown[]) => {
      const file = String(args[0])
      const callback = args.at(-1)
      if (typeof callback !== 'function') return undefined
      if (file === 'powershell.exe') {
        shortcutScans += 1
        callback(null, '', '')
        return undefined
      }
      callback(new Error('Not found'), '', '')
      return undefined
    })
    try {
      await Promise.all([
        listLocalWorkspaceOpeners(undefined, undefined, {
          refreshWindowsShortcuts: true,
        }),
        listLocalWorkspaceOpeners(undefined, undefined, {
          refreshWindowsShortcuts: true,
        }),
      ])
      expect(shortcutScans).toBe(1)

      await listLocalWorkspaceOpeners()
      expect(shortcutScans).toBe(1)

      await listLocalWorkspaceOpeners(undefined, undefined, {
        refreshWindowsShortcuts: true,
      })
      expect(shortcutScans).toBe(2)
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  test('scans shortcuts on refresh even when openers resolve elsewhere', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    let shortcutScans = 0
    accessMock.mockImplementation(async () => undefined)
    execFileMock.mockImplementation((...args: unknown[]) => {
      const file = String(args[0])
      const callback = args.at(-1)
      if (typeof callback !== 'function') return undefined
      if (file === 'powershell.exe') {
        shortcutScans += 1
        callback(null, '', '')
        return undefined
      }
      callback(new Error('Not found'), '', '')
      return undefined
    })
    try {
      const fresh = await importFreshOpeners()
      await fresh.listLocalWorkspaceOpeners(undefined, undefined, {
        refreshWindowsShortcuts: true,
      })
      expect(shortcutScans).toBe(1)

      await fresh.listLocalWorkspaceOpeners()
      expect(shortcutScans).toBe(1)
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  test('keeps the last successful Windows shortcut catalog when refresh fails', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    let failRefresh = false
    let shortcutScans = 0
    execFileMock.mockImplementation((...args: unknown[]) => {
      const file = String(args[0])
      const callback = args.at(-1)
      if (typeof callback !== 'function') return undefined
      if (file === 'powershell.exe') {
        shortcutScans += 1
        if (failRefresh) {
          callback(new Error('Shortcut scan failed'), '', '')
        } else {
          callback(null, 'zed.exe\tC:\\Apps\\Zed\\zed.exe\n', '')
        }
        return undefined
      }
      callback(new Error('Not found'), '', '')
      return undefined
    })
    accessMock.mockImplementation(async candidate => {
      if (candidate === 'C:\\Apps\\Zed\\zed.exe') return
      throw new Error('Path is not installed')
    })
    try {
      await listLocalWorkspaceOpeners(undefined, undefined, {
        refreshWindowsShortcuts: true,
      })
      expect(shortcutScans).toBe(1)

      failRefresh = true
      const retained = await listLocalWorkspaceOpeners(undefined, undefined, {
        refreshWindowsShortcuts: true,
      })
      expect(shortcutScans).toBe(2)
      expect(retained.find(opener => opener.id === 'zed')).toEqual(
        expect.objectContaining({ available: true, shortcutError: 'shortcut_discovery_failed' })
      )

      const cached = await listLocalWorkspaceOpeners()
      expect(shortcutScans).toBe(2)
      expect(cached.find(opener => opener.id === 'zed')).toEqual(
        expect.objectContaining({ available: true, shortcutError: 'shortcut_discovery_failed' })
      )
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  test('resolves independent Windows openers when shortcut discovery fails', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    const previousVscodePath = process.env.WEGENT_VSCODE_PATH
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const executablePath = 'C:\\Tools\\VS Code\\Code.exe'
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    process.env.WEGENT_VSCODE_PATH = executablePath
    accessMock.mockImplementation(async candidate => {
      if (candidate === executablePath) return
      throw new Error('Path is not installed')
    })
    execFileMock.mockImplementation((...args: unknown[]) => {
      const file = String(args[0])
      const callback = args.at(-1)
      if (typeof callback !== 'function') return undefined
      if (file === 'powershell.exe') callback(new Error('Shortcut folder unavailable'), '', '')
      else callback(new Error('Not found'), '', '')
      return undefined
    })
    try {
      const fresh = await importFreshOpeners()
      const openers = await fresh.listLocalWorkspaceOpeners()
      expect(openers.find(opener => opener.id === 'vscode')).toEqual(
        expect.objectContaining({ available: true, shortcutError: 'shortcut_discovery_failed' })
      )
      expect(openers.find(opener => opener.id === 'file-manager')).toEqual(
        expect.objectContaining({ available: true })
      )
      await fresh.openLocalWorkspace('vscode', 'C:\\Workspace')
      expect(spawnMock).toHaveBeenCalledWith(executablePath, ['C:\\Workspace'], {
        detached: true,
        stdio: 'ignore',
      })
      expect(warn).toHaveBeenCalledWith(
        '[WorkspaceOpeners] Windows shortcut discovery failed',
        expect.objectContaining({ message: 'Shortcut folder unavailable' })
      )
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
      if (previousVscodePath === undefined) delete process.env.WEGENT_VSCODE_PATH
      else process.env.WEGENT_VSCODE_PATH = previousVscodePath
      warn.mockRestore()
    }
  })

  test('honors configured PowerShell and CMD executable paths', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    const previousPwshPath = process.env.WEGENT_POWERSHELL_PATH
    const previousCmdPath = process.env.WEGENT_CMD_PATH
    const pwshPath = 'C:\\Tools\\PowerShell\\pwsh.exe'
    const cmdPath = 'C:\\Tools\\CMD\\cmd.exe'
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    process.env.WEGENT_POWERSHELL_PATH = pwshPath
    process.env.WEGENT_CMD_PATH = cmdPath
    accessMock.mockImplementation(async candidate => {
      if (candidate === pwshPath || candidate === cmdPath) return
      throw new Error('Path is not installed')
    })
    try {
      const fresh = await importFreshOpeners()
      spawnMock.mockClear()
      await fresh.openLocalWorkspace('powershell', 'C:\\Workspace')
      expect(spawnMock).toHaveBeenCalledWith(
        'cmd.exe',
        [
          '/C',
          'start',
          '',
          pwshPath,
          '-NoExit',
          '-Command',
          "Set-Location -LiteralPath 'C:\\Workspace'",
        ],
        { detached: true, stdio: 'ignore' }
      )

      spawnMock.mockClear()
      await fresh.openLocalWorkspace('cmd', 'C:\\Workspace')
      expect(spawnMock).toHaveBeenCalledWith(
        'cmd.exe',
        ['/C', 'start', '', cmdPath, '/K', 'cd /d "C:\\Workspace"'],
        { detached: true, stdio: 'ignore' }
      )
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
      if (previousPwshPath === undefined) delete process.env.WEGENT_POWERSHELL_PATH
      else process.env.WEGENT_POWERSHELL_PATH = previousPwshPath
      if (previousCmdPath === undefined) delete process.env.WEGENT_CMD_PATH
      else process.env.WEGENT_CMD_PATH = previousCmdPath
    }
  })

  test('caches an ordinary shortcut scan failure until an explicit refresh succeeds', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    let shortcutScans = 0
    execFileMock.mockImplementation((...args: unknown[]) => {
      const file = String(args[0])
      const callback = args.at(-1)
      if (typeof callback !== 'function') return undefined
      if (file === 'powershell.exe') {
        shortcutScans += 1
        callback(new Error('Shortcut folder unavailable'), '', '')
      } else {
        callback(new Error('Not found'), '', '')
      }
      return undefined
    })
    try {
      const fresh = await importFreshOpeners()
      const first = await fresh.listLocalWorkspaceOpeners()
      const second = await fresh.listLocalWorkspaceOpeners()
      expect(shortcutScans).toBe(1)
      expect(first.find(opener => opener.id === 'file-manager')).toEqual(
        expect.objectContaining({ available: true })
      )
      expect(second.find(opener => opener.id === 'file-manager')).toEqual(
        expect.objectContaining({ available: true })
      )
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  test('does not let an older scan overwrite a newer explicit refresh', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const pendingScans: Array<(error: unknown, stdout?: string) => void> = []
    execFileMock.mockImplementation((...args: unknown[]) => {
      const file = String(args[0])
      const callback = args.at(-1)
      if (typeof callback !== 'function') return undefined
      if (file === 'powershell.exe') {
        pendingScans.push((error, stdout) => callback(error, stdout, ''))
      } else {
        callback(new Error('Not found'), '', '')
      }
      return undefined
    })
    accessMock.mockImplementation(async candidate => {
      if (candidate === 'C:\\Old\\zed.exe' || candidate === 'C:\\New\\zed.exe') return
      throw new Error('Path is not installed')
    })
    try {
      const fresh = await importFreshOpeners()
      const oldList = fresh.listLocalWorkspaceOpeners()
      await vi.waitFor(() => expect(pendingScans).toHaveLength(1))
      const refreshedList = fresh.listLocalWorkspaceOpeners(undefined, undefined, {
        refreshWindowsShortcuts: true,
      })
      await vi.waitFor(() => expect(pendingScans).toHaveLength(2))

      pendingScans[1](null, 'zed.exe\tC:\\New\\zed.exe\n')
      await refreshedList
      pendingScans[0](null, 'zed.exe\tC:\\Old\\zed.exe\n')
      await oldList

      spawnMock.mockClear()
      await fresh.openLocalWorkspace('zed', 'C:\\Workspace')
      expect(spawnMock).toHaveBeenCalledWith('C:\\New\\zed.exe', ['C:\\Workspace'], {
        detached: true,
        stdio: 'ignore',
      })
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  test('keeps a newer refresh failure when an older scan succeeds later', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const pendingScans: Array<(error: unknown, stdout?: string) => void> = []
    execFileMock.mockImplementation((...args: unknown[]) => {
      const file = String(args[0])
      const callback = args.at(-1)
      if (typeof callback !== 'function') return undefined
      if (file === 'powershell.exe') {
        pendingScans.push((error, stdout) => callback(error, stdout, ''))
      } else {
        callback(new Error('Not found'), '', '')
      }
      return undefined
    })
    accessMock.mockImplementation(async candidate => {
      if (candidate === 'C:\\Old\\zed.exe') return
      throw new Error('Path is not installed')
    })
    try {
      const fresh = await importFreshOpeners()
      const oldList = fresh.listLocalWorkspaceOpeners()
      await vi.waitFor(() => expect(pendingScans).toHaveLength(1))
      const refreshedList = fresh.listLocalWorkspaceOpeners(undefined, undefined, {
        refreshWindowsShortcuts: true,
      })
      await vi.waitFor(() => expect(pendingScans).toHaveLength(2))

      pendingScans[1](new Error('Refresh scan failed'))
      pendingScans[0](null, 'zed.exe\tC:\\Old\\zed.exe\n')
      await oldList
      await refreshedList

      const cached = await fresh.listLocalWorkspaceOpeners()
      expect(cached.find(opener => opener.id === 'zed')).toEqual(
        expect.objectContaining({
          available: true,
          shortcutError: 'shortcut_discovery_failed',
        })
      )
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  test('replaces cached shortcuts after a successful empty scan', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    let shortcutScans = 0
    execFileMock.mockImplementation((...args: unknown[]) => {
      const file = String(args[0])
      const callback = args.at(-1)
      if (typeof callback !== 'function') return undefined
      if (file === 'powershell.exe') {
        shortcutScans += 1
        callback(null, shortcutScans === 1 ? 'zed.exe\tC:\\Apps\\Zed\\zed.exe\n' : '', '')
      } else {
        callback(new Error('Not found'), '', '')
      }
      return undefined
    })
    accessMock.mockImplementation(async candidate => {
      if (candidate === 'C:\\Apps\\Zed\\zed.exe') return
      throw new Error('Path is not installed')
    })
    try {
      const fresh = await importFreshOpeners()
      const withShortcut = await fresh.listLocalWorkspaceOpeners(undefined, undefined, {
        refreshWindowsShortcuts: true,
      })
      expect(withShortcut.find(opener => opener.id === 'zed')).toEqual(
        expect.objectContaining({ available: true })
      )

      const afterEmptyScan = await fresh.listLocalWorkspaceOpeners(undefined, undefined, {
        refreshWindowsShortcuts: true,
      })
      expect(afterEmptyScan.find(opener => opener.id === 'zed')).toEqual(
        expect.objectContaining({ available: false })
      )
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  test('requests terminating errors for PowerShell folder enumeration', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    execFileMock.mockImplementation((...args: unknown[]) => {
      const file = String(args[0])
      const callback = args.at(-1)
      if (typeof callback !== 'function') return undefined
      if (file === 'powershell.exe') callback(new Error('Shortcut folder unavailable'), '', '')
      else callback(new Error('Not found'), '', '')
      return undefined
    })
    try {
      const fresh = await importFreshOpeners()
      await fresh.listLocalWorkspaceOpeners()
      const powershellCall = execFileMock.mock.calls.find(
        call => String(call[0]) === 'powershell.exe'
      )
      const script = String(powershellCall?.[1]?.[3])
      expect(script).toContain("$ErrorActionPreference = 'Stop'")
      expect(script).toContain('-ErrorAction Stop')
      expect(warn).toHaveBeenCalledWith(
        '[WorkspaceOpeners] Windows shortcut discovery failed',
        expect.objectContaining({ message: 'Shortcut folder unavailable' })
      )
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
      warn.mockRestore()
    }
  })

  test('persists, detects and launches a custom Windows executable', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    const dataDirectory = await mkdtemp(join(tmpdir(), 'wework-custom-opener-'))
    const executablePath = 'C:\\Tools\\Helix\\hx.exe'
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      await saveCustomWorkspaceOpener(dataDirectory, executablePath)
      await expect(
        readFile(join(dataDirectory, 'local-workspace-openers.json'), 'utf8')
      ).resolves.toContain('C:\\\\Tools\\\\Helix\\\\hx.exe')

      accessMock.mockImplementation(async candidate => {
        if (candidate === executablePath) return
        throw new Error('Path is not installed')
      })
      execFileMock.mockImplementation((...args: unknown[]) => {
        const file = String(args[0])
        const callback = args.at(-1)
        if (typeof callback !== 'function') return undefined
        if (file === 'powershell.exe') callback(null, '', '')
        else callback(new Error('Not found'), '', '')
        return undefined
      })
      const openers = await listLocalWorkspaceOpeners(dataDirectory)
      expect(openers.find(opener => opener.id === 'custom')).toEqual(
        expect.objectContaining({ label: 'hx', available: true })
      )

      await openLocalWorkspace('custom', 'C:\\Workspace', dataDirectory)
      expect(spawnMock).toHaveBeenCalledWith(executablePath, ['C:\\Workspace'], {
        detached: true,
        stdio: 'ignore',
      })
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
      await rm(dataDirectory, { recursive: true, force: true })
    }
  })
})
