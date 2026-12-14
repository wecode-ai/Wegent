import { randomUUID } from 'node:crypto'
import { DEFAULT_STEP_TIMEOUT_MS, fetchJson } from './shared.mjs'

// Use the same picker as Site access, with the real cloud directory and two
// identically named departments in the checkpoint's isolated Backend.
export async function verifyDepartmentSelection(control, cloudEnvironment) {
  const displayName = 'team-' + randomUUID().slice(0, 8)
  const createDepartment = suffix =>
    fetchJson(cloudEnvironment.backendUrl + '/api/groups', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + cloudEnvironment.authToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: displayName + suffix, display_name: displayName }),
      signal: AbortSignal.timeout(DEFAULT_STEP_TIMEOUT_MS),
    })
  const first = await createDepartment('-a')
  const second = await createDepartment('-b')
  const step = { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  await control.command('fill', '[data-testid="plugin-share-search"]', { value: displayName })
  for (const group of [first, second]) {
    await control.command('waitFor', `[data-testid="plugin-share-namespace-${group.id}"]`, {
      ...step,
      text: group.name,
      visible: true,
    })
  }
  await control.command(
    'clickWhenEnabled',
    `[data-testid="plugin-share-namespace-${second.id}"]`,
    step
  )
  const remove = `[data-testid="plugin-share-target-remove-namespace-${second.id}"]`
  await control.command('waitFor', remove, { ...step, visible: true })
  await control.command('clickWhenEnabled', remove, step)
  await control.command('waitFor', remove, { ...step, visible: false })
}
