import assert from 'node:assert/strict'

export async function readSnapshot(control) {
  return JSON.parse(await control.command('getProcessExplorerWindowSnapshot', 'body'))
}

export async function waitForSnapshot(control, predicate, message, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let latest = null
  while (Date.now() < deadline) {
    latest = await readSnapshot(control)
    if (predicate(latest)) return latest
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(`${message}: ${JSON.stringify(latest)}`)
}
