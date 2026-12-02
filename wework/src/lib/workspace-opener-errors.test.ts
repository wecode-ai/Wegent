import { describe, expect, test } from 'vitest'
import {
  workspaceOpenerErrorMessage,
  workspaceOpenerShortcutErrorMessage,
} from './workspace-opener-errors'

const translate = (key: string) => key

describe('workspace opener error messages', () => {
  test('reports a stale local installation without exposing the raw host error', () => {
    expect(
      workspaceOpenerErrorMessage(
        new Error('Workspace opener zed is not installed'),
        'Zed',
        translate
      )
    ).toBe('workbench.workspace_opener_unavailable')
  })

  test('uses a general launch failure for other host errors', () => {
    expect(workspaceOpenerErrorMessage(new Error('spawn EACCES'), 'Neovide', translate)).toBe(
      'workbench.workspace_opener_launch_failed'
    )
  })

  test('reports a missing workspace target separately from an unavailable opener', () => {
    expect(
      workspaceOpenerErrorMessage(
        new Error('Workspace target not found: /workspace/deleted.md'),
        'Zed',
        translate
      )
    ).toBe('workbench.workspace_opener_target_missing')
  })

  test('keeps target-missing guidance when the target path matches Rex wording', () => {
    expect(
      workspaceOpenerErrorMessage(
        new Error('Workspace target not found: /workspace/Remote Control/readme.md'),
        'Rex',
        translate
      )
    ).toBe('workbench.workspace_opener_target_missing')
  })

  test('keeps target-missing guidance when the path matches Rex CLI wording', () => {
    expect(
      workspaceOpenerErrorMessage(
        new Error('Workspace target not found: /work/rex cli was not found/readme.md'),
        'VS Code',
        translate
      )
    ).toBe('workbench.workspace_opener_target_missing')
  })

  test('localizes the shortcut discovery status without exposing host detail', () => {
    expect(workspaceOpenerShortcutErrorMessage('shortcut_discovery_failed', translate)).toBe(
      'workbench.workspace_openers_shortcut_discovery_failed'
    )
    expect(workspaceOpenerShortcutErrorMessage(undefined, translate)).toBeUndefined()
    expect(workspaceOpenerShortcutErrorMessage('raw host error', translate)).toBe('raw host error')
  })

  test('explains when Rex cannot identify the target app client', () => {
    expect(
      workspaceOpenerErrorMessage(
        new Error('Rex app client is ambiguous: multiple Rex app clients are connected'),
        'Rex',
        translate
      )
    ).toBe('workbench.workspace_opener_rex_client_ambiguous')
  })

  test('explains how to recover when Rex cannot activate its new session', () => {
    expect(
      workspaceOpenerErrorMessage(
        new Error('Rex session activation failed: Rex.app is not accepting actions'),
        'Rex',
        translate
      )
    ).toBe('workbench.workspace_opener_rex_activation_failed')
  })

  test('explains how to recover when Rex server discovery fails', () => {
    expect(
      workspaceOpenerErrorMessage(
        new Error('Rex server is not available: whoami failed'),
        'Rex',
        translate
      )
    ).toBe('workbench.workspace_opener_rex_server_unavailable')
  })
})
