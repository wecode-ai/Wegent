import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { describe, expect, test, vi } from 'vitest'

describe('Electron startup shell', () => {
  test('keeps loading visuals in the startup splash instead of the main window shell', async () => {
    const html = await readFile(resolve(import.meta.dirname, 'index.html'), 'utf8')

    expect(html).not.toContain('startup-workbench-shell')
    expect(html).not.toContain('task-placeholder')
    expect(html).not.toContain('composer-placeholder')
    expect(html).toContain('startup-runtime-retry')
  })

  test('renders initialization and failure states and retries the runtime', async () => {
    const elements = new Map(
      [
        '#runtime-status',
        '#details',
        '#reload-dsh',
        '#runtime-overlay',
        '.runtime-card',
        '#copy-diagnostics',
        '#open-logs',
      ].map(selector => [
        selector,
        {
          dataset: {} as Record<string, string>,
          disabled: false,
          hidden: false,
          textContent: '',
          addEventListener: vi.fn(),
        },
      ])
    )
    const state = {
      phase: 'initializing',
      ready: false,
      error: null as string | null,
    }
    const listeners: Array<() => void> = []
    const reloadDsh = vi.fn().mockResolvedValue(undefined)
    const source = await readFile(resolve(import.meta.dirname, 'shell.js'), 'utf8')
    const context = vm.createContext({
      URLSearchParams,
      navigator: { language: 'zh-CN' },
      document: {
        querySelector: (selector: string) => elements.get(selector),
      },
      window: {
        location: { search: '' },
        setTimeout,
        clearTimeout,
        weworkElectron: {
          getRuntimeState: () => Promise.resolve({ ...state }),
          onRuntimeChanged: (listener: () => void) => listeners.push(listener),
          reloadDsh,
        },
      },
    })

    vm.runInContext(source, context)
    await vi.waitFor(() => {
      expect(elements.get('#runtime-status')?.textContent).toBe('正在初始化 Core DSH…')
      expect(elements.get('#runtime-overlay')?.dataset.phase).toBe('initializing')
      expect(elements.get('#reload-dsh')?.hidden).toBe(true)
      expect(elements.get('.runtime-card')?.hidden).toBe(true)
    })

    state.phase = 'failed'
    state.error = 'dsh-core startup timed out'
    listeners[0]?.()
    await vi.waitFor(() => {
      expect(elements.get('#runtime-status')?.textContent).toBe(
        '运行时暂不可用: dsh-core startup timed out'
      )
      expect(elements.get('#reload-dsh')?.textContent).toBe('重试启动')
      expect(elements.get('#runtime-overlay')?.dataset.phase).toBe('failed')
      expect(elements.get('#details')?.hidden).toBe(false)
      expect(elements.get('#reload-dsh')?.hidden).toBe(false)
      expect(elements.get('.runtime-card')?.hidden).toBe(false)
    })

    const clickHandler = vi.mocked(elements.get('#reload-dsh')?.addEventListener).mock
      .calls[0]?.[1] as (() => Promise<void>) | undefined
    await clickHandler?.()
    expect(reloadDsh).toHaveBeenCalledOnce()
  })

  test('times out stalled recovery-window IPC and re-enables retry', async () => {
    const elements = new Map(
      [
        'h1',
        '#runtime-status',
        '#details',
        '#reload-dsh',
        '#runtime-overlay',
        '.runtime-card',
        '#copy-diagnostics',
        '#open-logs',
      ].map(selector => [
        selector,
        {
          dataset: {} as Record<string, string>,
          disabled: false,
          hidden: false,
          textContent: '',
          addEventListener: vi.fn(),
        },
      ])
    )
    const reloadDsh = vi.fn(() => new Promise<void>(() => {}))
    const source = await readFile(resolve(import.meta.dirname, 'shell.js'), 'utf8')
    const context = vm.createContext({
      URLSearchParams,
      navigator: { language: 'zh-CN' },
      document: {
        querySelector: (selector: string) => elements.get(selector),
      },
      window: {
        location: { search: '?recovery=1&ipcTimeoutMs=20' },
        setTimeout,
        clearTimeout,
        weworkElectron: {
          getRuntimeState: () =>
            Promise.resolve({ phase: 'failed', ready: false, error: 'startup stalled' }),
          onRuntimeChanged: vi.fn(),
          reloadDsh,
        },
      },
    })

    vm.runInContext(source, context)
    await vi.waitFor(() => {
      expect(elements.get('#reload-dsh')?.hidden).toBe(false)
      expect(elements.get('#reload-dsh')?.disabled).toBe(false)
    })
    const clickHandler = vi.mocked(elements.get('#reload-dsh')?.addEventListener).mock
      .calls[0]?.[1] as (() => Promise<void>) | undefined
    await Promise.all([clickHandler?.(), clickHandler?.()])

    expect(reloadDsh).toHaveBeenCalledOnce()
    expect(elements.get('#reload-dsh')?.disabled).toBe(false)
    expect(elements.get('#runtime-status')?.textContent).toBe('重试启动超时，请稍后再试')
  })
})
