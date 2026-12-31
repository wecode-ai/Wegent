import type {
  GetWindowStateInput,
  ListWindowsInput,
  ListWindowsOutput,
  ToolResult,
  WindowStateOutput,
} from '@trycua/cua-driver'
import type { PreviewFrame } from './computer-use-preview.js'
import { exactWindow, objectArgs, type DesktopWindow } from './computer-use-delivery.js'
import type { ApprovalRisk } from './computer-use-targets.js'

export const APP_ACCESS_DECLINED = 'App access declined by user'

export type DriverRequest =
  | { id: number; method: 'start' }
  | { id: number; method: 'listTools' }
  | { id: number; method: 'listWindows'; input: ListWindowsInput }
  | { id: number; method: 'getWindowState'; input: GetWindowStateInput }
  | { id: number; method: 'shutdown' }
  | {
      id: number
      method: 'callTool'
      name: string
      argumentsJson: string
      approvalScope?: string
      backgroundOnly?: boolean
      preview?: boolean
    }
  | { id: number; method: 'preview'; target: DesktopWindow }
  | { id: number; method: 'decision'; sequence: number; allowed: boolean; error?: string }
  | { id: number; method: 'abort' }

export type DriverResponse =
  | {
      id: number
      event: 'authorize'
      sequence: number
      tool: string
      pids: number[]
      risk?: ApprovalRisk
    }
  | { id: number; event: 'target'; target?: DesktopWindow }
  | {
      id: number
      ok: true
      result?: string | ToolResult | ListWindowsOutput | WindowStateOutput | PreviewFrame
    }
  | { id: number; ok: false; error: string }

/** Ignore unrelated Node IPC frames before they can enter the native dispatcher. */
export function isDriverRequest(value: unknown): value is DriverRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const request = value as Record<string, unknown>
  if (typeof request.id !== 'number' || !Number.isSafeInteger(request.id) || request.id <= 0)
    return false
  switch (request.method) {
    case 'decision':
      return (
        typeof request.sequence === 'number' &&
        Number.isSafeInteger(request.sequence) &&
        request.sequence > 0 &&
        typeof request.allowed === 'boolean' &&
        (request.error === undefined || typeof request.error === 'string')
      )
    case 'start':
    case 'listTools':
    case 'shutdown':
    case 'abort':
      return true
    case 'listWindows':
    case 'getWindowState':
      return (
        Boolean(request.input) && typeof request.input === 'object' && !Array.isArray(request.input)
      )
    case 'preview':
      return (
        objectArgs(request.target) &&
        Boolean(exactWindow(request.target)) &&
        !('target' in request.target)
      )
    case 'callTool':
      return (
        typeof request.name === 'string' &&
        typeof request.argumentsJson === 'string' &&
        (request.approvalScope === undefined || typeof request.approvalScope === 'string') &&
        (request.backgroundOnly === undefined || typeof request.backgroundOnly === 'boolean') &&
        (request.preview === undefined || typeof request.preview === 'boolean')
      )
    default:
      return false
  }
}
