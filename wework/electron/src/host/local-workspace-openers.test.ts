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
    let sessions: Array<{ session_id: string; label: string }> = []
    execFileMock.mockImplementation((...args: unknown[]) => {
      const file = String(args[0])
      const commandArgs = Array.isArray(args[1]) ? args[1].map(String) : []
      const callback = args.at(-1)
      if (typeof callback !== 'function') return undefined
      if (file === '/usr/bin/mdfind') {
        callback(new Error('Spotlight result is unavailable'), '', '')
        return undefined
      }
      if (file === rexCli && commandArgs[0] === 'ls') {
        callback(null, JSON.stringify({ sessions }), '')
        return undefined
      }
      if (file === rexCli && commandArgs[0] === 'new') {
        sessions = [{ session_id: 'session:test', label: commandArgs[1] }]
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
      if (file === rexCli && commandArgs[0] === 'client' && commandArgs[1] === 'ls') {
        callback(
          null,
          JSON.stringify({
            clients: [
              {
                client_id: 'client:lost',
                connection_state: 'lost',
                info: { kind: 'app', platform: 'macos' },
              },
              {
                client_id: 'client:app',
                connection_state: 'connected',
                info: { kind: 'app', platform: 'macos' },
              },
            ],
          }),
          ''
        )
        return undefined
      }
      if (file === rexCli && commandArgs[0] === '-C' && commandArgs[2] === 'do') {
        callback(null, '', '')
        return undefined
      }
      callback(new Error('Not found'), '', '')
      return undefined
    })

    await openLocalWorkspace('rex', '/workspace/rex/.')

    const newCallsAfterCreate = execFileMock.mock.calls.filter(
      call => String(call[0]) === rexCli && Array.isArray(call[1]) && call[1][0] === 'new'
    )
    expect(newCallsAfterCreate).toHaveLength(1)
    const createdArgs = newCallsAfterCreate[0][1] as string[]
    const pathHash = createHash('sha256').update('/workspace/rex').digest('hex').slice(0, 6)
    expect(createdArgs[1]).toBe(`[Wework]rex (${pathHash})`)

    expect(spawnMock).toHaveBeenCalledWith('/usr/bin/open', ['-a', rexApp], {
      detached: true,
      stdio: 'ignore',
    })
    expect(execFileMock).toHaveBeenCalledWith(
      rexCli,
      ['new', createdArgs[1], '--cwd', '/workspace/rex', '--json'],
      expect.objectContaining({ timeout: 10_000 }),
      expect.any(Function)
    )
    expect(execFileMock).toHaveBeenCalledWith(
      rexCli,
      ['client', 'ls', '--json'],
      expect.objectContaining({ timeout: 3_000 }),
      expect.any(Function)
    )
    expect(execFileMock).toHaveBeenCalledWith(
      rexCli,
      [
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
      call => String(call[0]) === rexCli && Array.isArray(call[1]) && call[1][0] === 'new'
    )
    expect(newCallsAfterReuse).toHaveLength(1)
    expect(execFileMock).toHaveBeenCalledWith(
      rexCli,
      ['-C', 'client:app', 'do', 'session.select', 'session_id=session:test'],
      expect.objectContaining({ timeout: 8_000 }),
      expect.any(Function)
    )
  })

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
        '/2022/Community/Common7/IDE/devenv.exe',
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
      await expect(
        listLocalWorkspaceOpeners(undefined, undefined, {
          refreshWindowsShortcuts: true,
        })
      ).rejects.toThrow('Shortcut scan failed')
      expect(shortcutScans).toBe(2)

      const retained = await listLocalWorkspaceOpeners()
      expect(shortcutScans).toBe(2)
      expect(retained.find(opener => opener.id === 'zed')).toEqual(
        expect.objectContaining({ available: true })
      )
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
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
