import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { openRuntimeProjectEditor } from './cloud-checkpoint-flows.mjs'
import { waitForSingleProjectByTitle } from './project-identity-flows.mjs'
import { testId } from './plugin-regression-fixture.mjs'
import { DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'

const PROJECT_KEY = 'legacy-multi-root-project'
const IMPORTED_NAME = 'Migrated project from pending rename'
const SAVED_NAME = 'Project renamed without Codex'
const NAME_INPUT = testId('local-project-name-input')

export function createProjectStateMigration(executorHome, resultDir) {
  const roots = [join(resultDir, 'migration-primary'), join(resultDir, 'migration-secondary')]
  const codexState = join(executorHome, 'codex', '.codex-global-state.json')
  const oldLog = join(executorHome, 'runtime-work', '.codex-global-state.oplog.jsonl')
  const statePath = join(executorHome, 'runtime-work', 'project-state.json')
  const legacyBytes = JSON.stringify({
    'local-projects': { [PROJECT_KEY]: { id: PROJECT_KEY, name: 'Legacy project name' } },
    'project-writable-roots': { [PROJECT_KEY]: roots.map(path => ({ path })) },
    'project-order': [PROJECT_KEY],
    'pinned-project-ids': [PROJECT_KEY],
  })
  const pendingBytes =
    JSON.stringify({
      version: 1,
      kind: 'rename',
      projectKey: PROJECT_KEY,
      workspacePath: roots[0],
      label: IMPORTED_NAME,
    }) + '\n'

  async function assertInventory(name) {
    const state = JSON.parse(await readFile(statePath, 'utf8'))
    assert.equal(state['local-projects'][PROJECT_KEY].name, name)
    assert.deepEqual(
      state['project-writable-roots'][PROJECT_KEY].map(root => root.path),
      roots,
      'Migration and project edits must preserve both workspace roots'
    )
    assert.ok(state['project-order'].includes(PROJECT_KEY))
    assert.ok(state['pinned-project-ids'].includes(PROJECT_KEY))
    assert.equal(await readFile(codexState, 'utf8'), legacyBytes)
    assert.equal(await readFile(oldLog, 'utf8'), pendingBytes)
  }

  return {
    async prepare() {
      await Promise.all(
        [...roots, dirname(codexState), dirname(oldLog)].map(path =>
          mkdir(path, { recursive: true })
        )
      )
      await writeFile(codexState, legacyBytes, { flag: 'wx' })
      await writeFile(oldLog, pendingBytes, { flag: 'wx' })
    },

    async rename(control, capture) {
      const { projectId } = await waitForSingleProjectByTitle(
        control,
        IMPORTED_NAME,
        'The migrated project must include its pending rename',
        DEFAULT_STEP_TIMEOUT_MS
      )
      await assertInventory(IMPORTED_NAME)
      await openRuntimeProjectEditor(control, projectId)
      assert.equal(await control.command('getValue', NAME_INPUT), IMPORTED_NAME)
      await capture('project-state-01-imported-edit.png')
      await control.command('fill', NAME_INPUT, { value: SAVED_NAME })
      await control.command('clickWhenEnabled', testId('save-local-project-button'))
      await control.command('waitFor', testId('local-project-edit-dialog'), { visible: false })
      await control.command('waitFor', testId(`project-title-${projectId}`), { text: SAVED_NAME })
      await assertInventory(SAVED_NAME)
      await capture('project-state-02-saved.png')
      return projectId
    },

    async verifyRestart(control, projectId, capture) {
      await control.command('waitFor', testId(`project-title-${projectId}`), { text: SAVED_NAME })
      await assertInventory(SAVED_NAME)
      await capture('project-state-03-restarted.png')
    },
  }
}
