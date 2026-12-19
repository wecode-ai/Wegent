import { expect, test, vi } from 'vitest'
import { importDshUiModule, retryUnloadedDshUiModule } from './dshUiModules'

test('an explicit retry reloads a failed plugin entry and preserves a successful load', async () => {
  const module = 'plugins/assistant-test.js'
  const entry = { default: () => null }
  const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(entry)
  const modules = window.__WEWORK_DSH_UI_MODULES__!
  modules[module] = load
  try {
    await expect(importDshUiModule(module)).rejects.toThrow('offline')
    retryUnloadedDshUiModule(module)
    await expect(importDshUiModule(module)).resolves.toBe(entry)
    retryUnloadedDshUiModule(module)
    await expect(importDshUiModule(module)).resolves.toBe(entry)
    expect(load).toHaveBeenCalledTimes(2)
  } finally {
    delete modules[module]
  }
})
