import { readFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ModuleKind, transpileModule } from 'typescript'
import { describe, expect, test, vi, type Mock } from 'vitest'

async function loadPreload(invoke: Mock<(...args: unknown[]) => Promise<unknown>>) {
  const sourcePath = resolve(
    process.cwd(),
    basename(process.cwd()) === 'electron'
      ? 'src/startup-splash-preload.cts'
      : 'electron/src/startup-splash-preload.cts'
  )
  const exposeInMainWorld = vi.fn()
  const compiled = transpileModule(await readFile(sourcePath, 'utf8'), {
    compilerOptions: { module: ModuleKind.CommonJS },
  }).outputText
  runInNewContext(compiled, {
    exports: {},
    require: () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer: { invoke } }),
  })
  const exposure = exposeInMainWorld.mock.calls.find(([name]) => name === 'weworkStartupRecovery')
  expect(exposure).toBeDefined()
  const api = exposure?.[1] as Record<string, (...args: unknown[]) => Promise<unknown>>
  return { api, invoke }
}

describe('startup splash preload', () => {
  test('forwards recovery actions and structured host errors across IPC', async () => {
    const timeoutResult = {
      ok: false,
      code: 'OPERATION_TIMEOUT',
      message: 'Startup recovery timed out',
    }
    const invoke = vi.fn(async () => timeoutResult)
    const { api } = await loadPreload(invoke)

    await expect(api.recoverWorkbench()).resolves.toEqual(timeoutResult)
    expect(invoke).toHaveBeenCalledWith('startup-recovery:recover-workbench')
  })

  test('keeps action names and arguments when invoking the recovery IPC', async () => {
    const invoke = vi.fn(async () => ({ ok: true }))
    const { api } = await loadPreload(invoke)

    await api.retry()
    await api.recoverWorkbench()
    await api.resetAppState()
    await api.disablePlugin('plugin-name')

    expect(invoke.mock.calls).toEqual([
      ['startup-recovery:retry'],
      ['startup-recovery:recover-workbench'],
      ['startup-recovery:reset-app-state'],
      ['startup-recovery:disable-plugin', 'plugin-name'],
    ])
  })

  test('accepts legacy void results from the host', async () => {
    const { api } = await loadPreload(vi.fn(async () => undefined))

    await expect(api.retry()).resolves.toBeUndefined()
  })
})
