import { expect, test, vi } from 'vitest'
import { prepareDesktopCall } from './computer-use-delivery.js'
import { verifyWindowsPreview, windowsBackgroundTools } from './computer-use-windows.js'

function tool(name: string, modes: unknown = ['background', 'foreground']) {
  const delivery = { type: 'string', enum: modes }
  return { name, inputSchema: { properties: { delivery_mode: delivery } } }
}

function driver(...tools: unknown[]) {
  return { listToolsJson: async () => JSON.stringify({ tools }) }
}

test('Windows distinguishes advertised modes from a real workbench capture', async () => {
  const signal = new AbortController().signal
  const capture = async () => true
  const catalog = driver(tool('click'), tool('type_text'), tool('press_key'))
  await expect(verifyWindowsPreview(catalog, signal, capture)).resolves.toBe('windows-declared')
  await expect(verifyWindowsPreview(catalog, signal, async () => false)).rejects.toThrow(
    'preview unavailable'
  )
  for (const modes of [['foreground'], ['background', false], 'background']) {
    const input = tool('type_text', modes)
    const limited = driver(tool('click'), input, tool('press_key'))
    await expect(verifyWindowsPreview(limited, signal, capture)).resolves.toBe('windows-undeclared')
  }
})

test('Windows background mode refuses undeclared input even inside an advertised batch', () => {
  const modes = windowsBackgroundTools([
    tool('click'),
    tool('type_text', ['foreground']),
    tool('run_steps'),
  ])
  const target = { pid: 12, window_id: 34 }
  const prepare = (name: string, args = {}) =>
    prepareDesktopCall(name, { ...target, ...args }, true, modes, 'win32')
  expect(prepare('click').args.delivery_mode).toBe('background')
  expect(() => prepare('type_text')).toThrow('background-only')
  expect(() => prepare('press_key')).toThrow('background-only')
  expect(() => prepare('run_steps', { steps: [{ click: {} }, { type_text: {} }] })).toThrow(
    'background-only'
  )
  expect(prepare('run_steps', { steps: [{ click: {} }] }).args.foreground_fallback).toBe(false)
})

test('Windows refuses ambiguous catalogs and drops a check interrupted before or during capture', async () => {
  const controller = new AbortController()
  const { signal } = controller
  const capture = vi.fn(async () => true)
  await expect(
    verifyWindowsPreview(driver(tool('click'), tool('click', ['foreground'])), signal, capture)
  ).rejects.toThrow('Invalid CUA')
  const check = verifyWindowsPreview(driver(), signal, capture)
  controller.abort()
  await expect(check).rejects.toThrow('aborted')
  expect(capture).not.toHaveBeenCalled()
  const active = new AbortController()
  await expect(
    verifyWindowsPreview(driver(), active.signal, async () => {
      active.abort()
      return true
    })
  ).rejects.toThrow('aborted')
})
