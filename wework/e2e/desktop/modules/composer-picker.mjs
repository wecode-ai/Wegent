export const TASK_PICKER =
  ':is([data-testid="model-selector-button"], [data-testid="workbench-harness-model-selector"])'

export async function chooseTaskHarness(control, pane, harnessId, timeoutMs, captureMenu) {
  const option = `[data-testid="workbench-harness-option-${harnessId}"]`
  await control.command('clickWhenEnabled', `${pane} ${TASK_PICKER}`, { visible: true, timeoutMs })
  await control.command('waitFor', option, { visible: true, timeoutMs })
  await captureMenu?.()
  await control.command('clickWhenEnabled', option, { timeoutMs })
  await control.command('waitFor', `${option}[aria-pressed="true"]`, { visible: true, timeoutMs })
}
