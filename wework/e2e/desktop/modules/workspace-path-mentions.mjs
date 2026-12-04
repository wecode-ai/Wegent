import { DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'

export async function insertWorkspacePathMention(control, composerSelector, { query, name, chip }) {
  await control.command('fill', composerSelector, { value: `@${query}` })
  await control.command('clickElementWithText', '[data-testid^="workspace-mention-option-"]', {
    text: name,
  })
  const chipSelector = `[data-testid="composer-path-chip-${chip}"]`
  await control.command('waitFor', chipSelector, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  return chipSelector
}
