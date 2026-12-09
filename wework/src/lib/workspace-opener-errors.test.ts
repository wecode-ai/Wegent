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

  test('keeps target-missing guidance when the target path matches app wording', () => {
    expect(
      workspaceOpenerErrorMessage(
        new Error('Workspace target not found: /workspace/Remote Control/readme.md'),
        'Rex',
        translate
      )
    ).toBe('workbench.workspace_opener_target_missing')
  })

  test('keeps target-missing guidance when the path matches launcher wording', () => {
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
})
