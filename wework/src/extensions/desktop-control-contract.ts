export interface DesktopControlCommand {
  id: string
  action: string
  selector: string
  value?: string
  target?: string
  waitForSelector?: string
  text?: string
  exactText?: { selector: string; oneOf: string[] }
  timeoutMs?: number
  enabled?: boolean
  visible?: boolean
  stableMs?: number
  key?: string
  clickModifier?: 'Meta' | 'Control'
  by?: 'label' | 'value'
  includeOptionsOnError?: boolean
  filename?: string
  fileSize?: number
  mimeType?: string
}

export type DesktopControlExtensionResult = { handled: false } | { handled: true; value: string }

export interface DesktopControlExtension {
  execute: (command: DesktopControlCommand) => Promise<DesktopControlExtensionResult>
}
