import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { expect, test, vi } from 'vitest'

const selectors = [
  '#splash-root',
  '#splash-title',
  '#splash-percentage',
  '#splash-step-count',
  '#splash-elapsed',
  '#splash-progress',
  '.startup-progress-svg',
  '#splash-progress-track',
  '#splash-progress-fill',
  '#startup-progress-gradient',
  '#splash-activity',
  '#startup-slow',
  '#startup-slow-title',
  '#startup-slow-detail',
  '#startup-timeout',
  '#startup-timeout-title',
  '#startup-timeout-detail',
  '#startup-failure',
  '#startup-failure-title',
  '#startup-failure-detail',
  '#startup-recovery',
  '#startup-timeout-actions',
  '#startup-disable-plugin',
  '#startup-retry',
  '#startup-recover',
  '#startup-reset-open',
  '#startup-copy-diagnostics',
  '#startup-open-logs',
  '#startup-timeout-copy',
  '#startup-timeout-open-logs',
  '#startup-action-error',
  '#startup-toast',
  '#startup-confirmation',
  '#startup-confirmation-title',
  '#startup-confirmation-description',
  '#startup-confirmation-cancel',
  '#startup-confirmation-submit',
  '#startup-brand-canvas',
  '#startup-status',
]

async function loadSplash(
  recovery:
    | ((...args: unknown[]) => Promise<unknown>)
    | Record<string, (...args: unknown[]) => Promise<unknown>>,
  options: { actionTimeoutMs?: number } = {}
) {
  const listeners = new Map<string, (event?: unknown) => unknown>()
  const elements = new Map(
    selectors.map(selector => {
      const element = {
        disabled: false,
        hidden: false,
        textContent: '',
        title: '',
        clientWidth: 320,
        dataset: {} as Record<string, string>,
        attributes: new Map<string, string>(),
        classList: { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() },
        setAttribute(name: string, value: string) {
          this.attributes.set(name, value)
        },
        getAttribute(name: string) {
          return this.attributes.get(name) ?? null
        },
        addEventListener: vi.fn((_name: string, listener: (event?: unknown) => unknown) => {
          listeners.set(selector, listener)
        }),
        focus: vi.fn(),
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 320, height: 120 }),
        checkVisibility: () => true,
      }
      return [selector, element]
    })
  )
  const windowListeners = new Map<string, (event?: unknown) => unknown>()
  const brandAnimation = {
    setPaused: vi.fn(),
    complete: vi.fn(async () => undefined),
    refresh: vi.fn(),
    destroy: vi.fn(),
  }
  const sandbox = {
    URLSearchParams,
    HTMLElement: class {},
    navigator: { language: 'zh-CN' },
    performance: { now: () => Date.now() },
    requestAnimationFrame: (callback: (timestamp: number) => void) => {
      callback(0)
      return 0
    },
    cancelAnimationFrame: vi.fn(),
    ResizeObserver: class {
      observe = vi.fn()
      disconnect = vi.fn()
    },
    console,
    document: {
      documentElement: { lang: '', dataset: {} as Record<string, string> },
      querySelector: (selector: string) => elements.get(selector),
    },
    window: {
      location: { search: `?actionTimeoutMs=${options.actionTimeoutMs ?? 20}` },
      matchMedia: () => ({ matches: true }),
      createStartupBrandAnimation: () => brandAnimation,
      setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay),
      clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
      setInterval: vi.fn(() => 0),
      clearInterval: vi.fn(),
      requestAnimationFrame: (callback: (timestamp: number) => void) => {
        callback(0)
        return 0
      },
      cancelAnimationFrame: vi.fn(),
      addEventListener: vi.fn((name: string, listener: (event?: unknown) => unknown) => {
        windowListeners.set(name, listener)
      }),
      weworkStartupRecovery: typeof recovery === 'function' ? { retry: recovery } : recovery,
    },
  }
  const source = await readFile(resolve(import.meta.dirname, 'splash.js'), 'utf8')
  vm.runInContext(source, vm.createContext(sandbox))
  return {
    elements,
    brandAnimation,
    windowListeners,
    click: (selector: string) => listeners.get(selector) as (() => unknown) | undefined,
    dispose: () => windowListeners.get('pagehide')?.(),
  }
}

test('times out stalled recovery IPC, re-enables actions, and ignores duplicate clicks', async () => {
  const retry = vi.fn(() => new Promise<void>(() => {}))
  const splash = await loadSplash(retry)
  try {
    const click = splash.click('#startup-retry')!
    void click()
    void click()
    await Promise.resolve()

    expect(retry).toHaveBeenCalledOnce()
    expect(splash.elements.get('#startup-retry')?.disabled).toBe(true)
    expect(splash.elements.get('#startup-action-error')?.hidden).toBe(true)

    await new Promise(resolve => setTimeout(resolve, 35))

    expect(retry).toHaveBeenCalledOnce()
    expect(splash.elements.get('#startup-retry')?.disabled).toBe(false)
    expect(splash.elements.get('#startup-action-error')?.hidden).toBe(false)
    expect(splash.elements.get('#startup-action-error')?.textContent).toContain('操作超时')
    expect(splash.elements.get('#startup-action-error')?.textContent).toContain('重试')
  } finally {
    splash.dispose()
  }
})

test('allows a retry after the recovery IPC timeout is shown', async () => {
  const retry = vi
    .fn<() => Promise<void>>()
    .mockImplementationOnce(() => new Promise<void>(() => {}))
    .mockResolvedValueOnce(undefined)
  const splash = await loadSplash(retry)
  try {
    const click = splash.click('#startup-retry')!
    void click()
    await new Promise(resolve => setTimeout(resolve, 35))
    expect(splash.elements.get('#startup-action-error')?.hidden).toBe(false)

    void click()
    await vi.waitFor(() => expect(retry).toHaveBeenCalledTimes(2))
    expect(splash.elements.get('#startup-action-error')?.hidden).toBe(true)
  } finally {
    splash.dispose()
  }
})

test('shows timeout guidance when the host deadline rejects before the renderer deadline', async () => {
  const retry = vi.fn(async () => {
    const error = new Error('Startup recovery timed out before completion')
    error.name = 'TimeoutError'
    throw error
  })
  const splash = await loadSplash(retry, { actionTimeoutMs: 60_000 })
  try {
    const click = splash.click('#startup-retry')!
    void click()

    await vi.waitFor(() => {
      expect(splash.elements.get('#startup-action-error')?.hidden).toBe(false)
    })
    expect(splash.elements.get('#startup-action-error')?.textContent).toContain('操作超时')
    expect(splash.elements.get('#startup-action-error')?.textContent).toContain('重试')
    expect(splash.elements.get('#startup-retry')?.disabled).toBe(false)
    expect(retry).toHaveBeenCalledOnce()
  } finally {
    splash.dispose()
  }
})

test('uses file-repair timeout guidance when the host returns OPERATION_TIMEOUT', async () => {
  const recoverWorkbench = vi.fn(async () => {
    const error = Object.assign(new Error('Startup recovery timed out'), {
      code: 'OPERATION_TIMEOUT',
    })
    throw error
  })
  const splash = await loadSplash({ recoverWorkbench }, { actionTimeoutMs: 60_000 })
  try {
    splash.windowListeners.get('wework-startup-error')?.({
      detail: { dataFile: 'renderer-local-storage.json', canRepairData: true },
    })
    void splash.click('#startup-recover')!()
    void splash.click('#startup-confirmation-submit')!()

    await vi.waitFor(() => {
      expect(splash.elements.get('#startup-action-error')?.hidden).toBe(false)
    })
    expect(splash.elements.get('#startup-action-error')?.textContent).toContain('文件修复超时')
    expect(splash.elements.get('#startup-recover')?.disabled).toBe(false)
    expect(recoverWorkbench).toHaveBeenCalledOnce()
  } finally {
    splash.dispose()
  }
})

test('shows timeout guidance for a structured host timeout result', async () => {
  const retry = vi.fn(async () => ({
    ok: false,
    code: 'OPERATION_TIMEOUT',
    message: 'Startup recovery timed out',
  }))
  const splash = await loadSplash(retry, { actionTimeoutMs: 60_000 })
  try {
    void splash.click('#startup-retry')!()

    await vi.waitFor(() => {
      expect(splash.elements.get('#startup-action-error')?.hidden).toBe(false)
    })
    expect(splash.elements.get('#startup-action-error')?.textContent).toContain('操作超时')
    expect(splash.elements.get('#startup-retry')?.disabled).toBe(false)
    expect(retry).toHaveBeenCalledOnce()
  } finally {
    splash.dispose()
  }
})
