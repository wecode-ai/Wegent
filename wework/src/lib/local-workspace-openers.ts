import type { TFunction } from 'i18next'
import { fileManagerAppLabel, terminalAppLabel } from './file-manager'

export const LOCAL_WORKSPACE_OPENERS = [
  { id: 'vscode', label: 'VS Code' },
  { id: 'vscode-insiders', label: 'VS Code Insiders' },
  { id: 'vscodium', label: 'VSCodium' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'zed', label: 'Zed' },
  { id: 'neovide', label: 'Neovide' },
  { id: 'emacs', label: 'Emacs' },
  { id: 'macvim', label: 'MacVim' },
  { id: 'sublime-text', label: 'Sublime Text' },
  { id: 'windsurf', label: 'Windsurf' },
  { id: 'intellij-idea', label: 'IntelliJ IDEA' },
  { id: 'pycharm', label: 'PyCharm' },
  { id: 'webstorm', label: 'WebStorm' },
  { id: 'goland', label: 'GoLand' },
  { id: 'clion', label: 'CLion' },
  { id: 'rider', label: 'Rider' },
  { id: 'phpstorm', label: 'PhpStorm' },
  { id: 'android-studio', label: 'Android Studio' },
  { id: 'visual-studio', label: 'Visual Studio 2022' },
  { id: 'editplus', label: 'EditPlus' },
  { id: 'bbedit', label: 'BBEdit' },
  { id: 'nova', label: 'Nova' },
  { id: 'file-manager', label: 'File Manager' },
  { id: 'rex', label: 'Rex' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'xcode', label: 'Xcode' },
  { id: 'iterm2', label: 'iTerm2' },
  { id: 'ghostty', label: 'Ghostty' },
  { id: 'warp', label: 'Warp' },
  { id: 'cmd', label: 'CMD' },
  { id: 'powershell', label: 'PowerShell' },
  { id: 'custom', label: 'Custom' },
] as const

export type BuiltinLocalWorkspaceOpenerId = (typeof LOCAL_WORKSPACE_OPENERS)[number]['id']
export type LocalWorkspaceOpenerId = BuiltinLocalWorkspaceOpenerId | (string & {})

export const DEFAULT_LOCAL_WORKSPACE_OPENER_ID: LocalWorkspaceOpenerId = 'vscode'

export function localWorkspaceOpenerLabel(
  opener: { id: LocalWorkspaceOpenerId; label?: string },
  t: TFunction
): string {
  if (opener.id === 'file-manager') return fileManagerAppLabel(t)
  if (opener.id === 'terminal') return terminalAppLabel(t)
  return opener.label ?? opener.id
}

export function prioritizeWorkspaceOpener<T extends { id: string }>(
  openers: readonly T[],
  preferred: LocalWorkspaceOpenerId | null
): T[] {
  return [
    ...openers.filter(opener => opener.id === preferred),
    ...openers.filter(opener => opener.id !== preferred),
  ]
}
