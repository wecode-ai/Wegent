import assert from 'node:assert/strict'

export async function saveStandInPrompt(control, prompt, readSettings) {
  const editor = '[data-testid="stand-in-prompt"]'
  await control.command('waitFor', editor)
  await control.command('fill', editor, { value: prompt })
  await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
  await control.command('waitFor', '[data-testid="stand-in-settings"]', { visible: false })
  const settings = await readSettings()
  assert.equal(settings.enabled, true)
  return settings
}

/** Register the same fixed runtime agent through the project's owning store. */
export function createStandInProjectAgent(
  create,
  { name, prompt, environmentId, model, modelSource }
) {
  return create({
    name,
    runtime: 'codex',
    system_prompt: prompt,
    execution_policy: { mode: 'fixed', environment_id: environmentId },
    model_policy: {
      mode: 'fixed',
      model: {
        runtime: model.runtime,
        provider: model.provider,
        model_id: model.model_id,
        ...(modelSource ? { source: modelSource } : {}),
      },
    },
  })
}
