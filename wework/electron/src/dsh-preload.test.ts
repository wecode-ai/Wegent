import { readFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ModuleKind, transpileModule } from 'typescript'
import { describe, expect, test, vi } from 'vitest'

async function preloadSource() {
  return readFile(
    resolve(
      process.cwd(),
      basename(process.cwd()) === 'electron'
        ? 'src/dsh-preload.cts'
        : 'electron/src/dsh-preload.cts'
    ),
    'utf8'
  )
}

describe('DSH preload', () => {
  test('routes candidate lifecycle and expected owner through the credential IPC boundary', async () => {
    const exposeInMainWorld = vi.fn()
    const invoke = vi.fn()
    const compiled = transpileModule(await preloadSource(), {
      compilerOptions: { module: ModuleKind.CommonJS },
    }).outputText
    runInNewContext(compiled, {
      exports: {},
      process: { env: {} },
      location: { protocol: 'http:' },
      require: () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer: { invoke } }),
    })
    const credentials = exposeInMainWorld.mock.calls.find(
      ([name]) => name === 'weworkElectronCloudCredentials'
    )![1]
    expect(credentials.getDevicePublicKey).toBeUndefined()
    credentials.prepareAuthorization('https://cloud.example/api')
    credentials.claimAuthorization({
      authorizationId: 'candidate',
      sessionId: 'session',
      pollToken: 'poll',
    })
    credentials.commitAuthorization('candidate', 7)
    credentials.discardAuthorization('candidate')
    credentials.refreshAccessToken('https://cloud.example/api', 7)
    expect(invoke.mock.calls).toEqual([
      ['cloud-credentials:prepare-authorization', 'https://cloud.example/api'],
      [
        'cloud-credentials:claim-authorization',
        { authorizationId: 'candidate', sessionId: 'session', pollToken: 'poll' },
      ],
      ['cloud-credentials:commit-authorization', 'candidate', 7],
      ['cloud-credentials:discard-authorization', 'candidate'],
      ['cloud-credentials:refresh-access-token', 'https://cloud.example/api', 7],
    ])
    invoke.mockClear()
    const history = exposeInMainWorld.mock.calls.find(
      ([name]) => name === 'weworkElectronPortableHistory'
    )![1]
    const account = { apiBaseUrl: 'https://cloud.example/api', userId: 7 }
    const turn = { ...account, transcriptId: 'task-1', sequence: 1 }
    history.list(account)
    history.read(turn)
    expect(invoke.mock.calls).toEqual([
      ['portable-history:list', account],
      ['portable-history:read', turn],
    ])
  })
  test('writes exact clipboard text through the dedicated IPC channel', async () => {
    const exposeInMainWorld = vi.fn()
    const invoke = vi.fn().mockResolvedValue(2)
    const compiled = transpileModule(await preloadSource(), {
      compilerOptions: { module: ModuleKind.CommonJS },
    }).outputText
    runInNewContext(compiled, {
      exports: {},
      process: { env: {} },
      location: { protocol: 'http:' },
      require: () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer: { invoke } }),
    })
    const bridge = exposeInMainWorld.mock.calls.find(
      ([name]) => name === 'weworkElectronClipboard'
    )![1]
    expect(Object.keys(bridge)).toEqual(['writeText'])
    for (const text of ['  text\n', '']) {
      await expect(bridge.writeText(text)).resolves.toBe(2)
      expect(invoke).toHaveBeenLastCalledWith('clipboard:write-text', text)
    }
  })
  test.each([
    [{}, false],
    [{ VITE_WEWORK_E2E: 'true' }, false],
    [{ WEWORK_E2E_CONTROL_URL: 'http://localhost' }, false],
    [{ VITE_WEWORK_E2E: 'true', WEWORK_E2E_CONTROL_URL: 'http://localhost' }, true],
  ])(
    'exposes authenticated verification only in an isolated E2E session: %j',
    async (env, enabled) => {
      const exposeInMainWorld = vi.fn()
      const invoke = vi.fn()
      const compiled = transpileModule(await preloadSource(), {
        compilerOptions: { module: ModuleKind.CommonJS },
      }).outputText
      runInNewContext(compiled, {
        exports: {},
        process: { env },
        location: { protocol: 'http:' },
        require: () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer: { invoke } }),
      })
      const entry = exposeInMainWorld.mock.calls.find(
        ([name]) => name === 'weworkElectronVerification'
      )
      expect(Boolean(entry)).toBe(enabled)
      if (entry) {
        const command = {
          command: {
            id: 'runtime-command',
            action: 'fetchLocalRuntime',
            value: JSON.stringify({ url: 'http://127.0.0.1:3000/wework/executor/v1' }),
          },
          clientId: 'main-client',
        }
        entry[1].requestRuntime(command)
        expect(invoke).toHaveBeenCalledWith('e2e:runtime-request', command)
      }
    }
  )

  test('remains self-contained for sandboxed renderers', async () => {
    const sourcePath = resolve(
      process.cwd(),
      basename(process.cwd()) === 'electron'
        ? 'src/dsh-preload.cts'
        : 'electron/src/dsh-preload.cts'
    )
    const source = await readFile(sourcePath, 'utf8')

    expect(source).not.toMatch(/from\s+['"]\.\.?\//)
    expect(source).toContain("location.protocol === 'file:'")
    expect(source).toContain("'weworkElectronCloudCredentials'")
    expect(source).toContain("'weworkElectronNetwork'")
    expect(source).toContain("'window:focus-changed'")
  })
})
