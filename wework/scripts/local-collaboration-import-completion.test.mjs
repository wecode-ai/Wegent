// @vitest-environment node

import assert from 'node:assert/strict'
import { test, vi } from 'vitest'

vi.mock('node:fs/promises', async importOriginal => ({
  ...(await importOriginal()),
  mkdir: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../e2e/desktop/modules/shared.mjs', async importOriginal => ({
  ...(await importOriginal()),
  runChecked: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../e2e/desktop/modules/executor-rpc.mjs', () => ({ requestExecutor: vi.fn() }))

import { requestExecutor } from '../e2e/desktop/modules/executor-rpc.mjs'
import { createLocalCollaborationProject } from '../e2e/desktop/modules/workspace-flows.mjs'
import { DEFAULT_STEP_TIMEOUT_MS } from '../e2e/desktop/modules/shared.mjs'

test('legacy project setup waits for native import and stops before reload if it fails', async () => {
  const control = { command: vi.fn() }
  const failure = new Error('The native project import did not complete')
  let rejectImport
  const pending = new Promise((_, reject) => {
    rejectImport = reject
  })
  requestExecutor.mockResolvedValueOnce({}).mockReturnValueOnce(pending)
  const setup = createLocalCollaborationProject(control, 'main', 'Clipboard images')
  const rejected = assert.rejects(setup, error => error === failure)

  await vi.waitFor(() => {
    const [, method, , timeout] = requestExecutor.mock.calls.at(-1) ?? []
    assert.equal(method, 'projects.import_code_project')
    assert.equal(timeout, DEFAULT_STEP_TIMEOUT_MS)
  })
  assert.equal(control.command.mock.calls.length, 0)
  rejectImport(failure)
  await rejected
  assert.equal(control.command.mock.calls.length, 0)
})
