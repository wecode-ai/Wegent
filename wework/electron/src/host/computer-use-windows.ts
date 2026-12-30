import { objectArgs } from './computer-use-delivery.js'
import type { ComputerUseDriverProcess } from './computer-use-driver-process.js'

/** A delivery_mode field alone says nothing about the modes this driver accepts. */
export function windowsDeclaresBackground(tool: unknown): boolean {
  if (!objectArgs(tool) || !objectArgs(tool.inputSchema)) return false
  const properties = tool.inputSchema.properties
  if (!objectArgs(properties)) return false
  const mode = properties.delivery_mode
  return (
    objectArgs(mode) &&
    mode.type === 'string' &&
    Array.isArray(mode.enum) &&
    mode.enum.includes('background') &&
    mode.enum.every(value => typeof value === 'string')
  )
}

/** Use the same unambiguous catalog rules for dispatch and the optional settings check. */
export function windowsBackgroundTools(tools: unknown[]): Set<string> {
  const names = new Set<string>()
  const background = new Set<string>()
  for (const tool of tools) {
    if (!objectArgs(tool) || typeof tool.name !== 'string' || !tool.name || names.has(tool.name)) {
      throw new Error('Invalid CUA tool entry')
    }
    names.add(tool.name)
    if (windowsDeclaresBackground(tool)) background.add(tool.name)
  }
  return background
}

/** Inspect the current worker and capture this workbench only. Never send test input. */
export async function verifyWindowsPreview(
  driver: Pick<ComputerUseDriverProcess, 'listToolsJson'>,
  signal: AbortSignal,
  capture: () => Promise<boolean>
): Promise<'windows-declared' | 'windows-undeclared'> {
  signal.throwIfAborted()
  const catalog: unknown = JSON.parse(await driver.listToolsJson({ signal }))
  signal.throwIfAborted()
  if (!objectArgs(catalog) || !Array.isArray(catalog.tools)) {
    throw new Error('Invalid CUA tool catalog')
  }
  const background = windowsBackgroundTools(catalog.tools)
  const declared = ['click', 'type_text', 'press_key'].every(name => background.has(name))
  const captured = await capture()
  signal.throwIfAborted()
  if (!captured) throw new Error('Workbench window preview unavailable')
  return declared ? 'windows-declared' : 'windows-undeclared'
}
