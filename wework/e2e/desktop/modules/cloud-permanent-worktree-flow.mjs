import { mkdir, readFile, realpath, rename, rmdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  assert,
  CLOUD_DEVICE_ID,
  commandOutput,
  DEFAULT_STEP_TIMEOUT_MS,
  fetchJson,
  pathExists,
} from './shared.mjs'
import { waitForSingleProjectByTitle } from './project-identity-flows.mjs'
import { waitForValue } from './wait.mjs'
import { waitForWorkbenchDebugState } from './workspace-flows.mjs'
import { waitForSnapshot } from './conversation-layout.mjs'

const activeWorkbench = '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const registrationError = 'failed to open Codex state oplog'

async function openPermanentWorktreeDialog(control, projectUiId, title) {
  await control.command('clickWhenEnabled', `[data-testid="project-menu-${projectUiId}"]`, {
    visible: true,
  })
  await control.command(
    'clickWhenEnabled',
    `[data-testid="create-permanent-worktree-${projectUiId}"]`,
    { visible: true }
  )
  const nameInput = `[data-testid="permanent-worktree-name-${projectUiId}"]`
  await control.command('waitFor', nameInput, { visible: true })
  await control.command('fill', nameInput, { value: title })
}

async function withBlockedProjectRegistration(directory, operation) {
  const oplog = join(directory, '.codex-global-state.oplog.jsonl')
  const backup = `${oplog}.e2e-backup`
  const hadOplog = await rename(oplog, backup).then(
    () => true,
    error => {
      if (error.code !== 'ENOENT') throw error
      return false
    }
  )
  try {
    // The isolated Executor can still prepare worktrees, but opening its oplog for append fails.
    await mkdir(oplog)
    try {
      await operation()
    } finally {
      await rmdir(oplog)
    }
  } finally {
    if (hadOplog) await rename(backup, oplog)
  }
}

async function submitBlockedPermanentWorktree(control, projectUiId, directory, label) {
  const field = `permanent-worktree-name-${projectUiId}`
  const confirm = `[data-testid="confirm-create-permanent-worktree-${projectUiId}"]`

  await openPermanentWorktreeDialog(control, projectUiId, label)
  await withBlockedProjectRegistration(directory, async () => {
    await control.command('clickWhenEnabled', confirm, { visible: true })
    await control.command('waitFor', `[data-testid="${field}-overlay"]`, {
      text: registrationError,
    })
  })

  assert.equal(await control.command('getValue', `[data-testid="${field}"]`), label)
  await control.command('waitFor', confirm, { enabled: true, visible: true })
  await control.command('clickWhenEnabled', `[data-testid="${field}-cancel-button"]`)
}

async function verifyPermanentWorktreeRollback({
  control,
  projectUiId,
  runtimeWorkDirectory,
  sourcePath,
  label,
  beforeRollbackCheck,
}) {
  const gitWorktrees = () =>
    commandOutput('git', ['worktree', 'list', '--porcelain'], { cwd: sourcePath })
  const initialGitWorktrees = gitWorktrees()
  await submitBlockedPermanentWorktree(control, projectUiId, runtimeWorkDirectory, label)
  await beforeRollbackCheck?.()
  assert.equal(gitWorktrees(), initialGitWorktrees, 'Registration failure left a Git worktree')
}

async function verifyPermanentWorktreeRegistration({
  control,
  projectUiId,
  title,
  sourcePath,
  readCheckout,
  verifyOwnerRecord,
}) {
  await openPermanentWorktreeDialog(control, projectUiId, title)
  await control.command(
    'clickWhenEnabled',
    `[data-testid="confirm-create-permanent-worktree-${projectUiId}"]`,
    { visible: true }
  )
  const checkout = await readCheckout()
  verifyOwnerRecord?.(checkout)
  assert.equal(checkout?.permanent, true, 'The Worktree record was not marked permanent')
  const source = await realpath(sourcePath)
  assert.equal(
    await realpath(checkout.sourcePath),
    source,
    'The Worktree used the wrong source repository'
  )
  assert.notEqual(await realpath(checkout.path), source, 'Registration reused the source directory')
  assert.equal(
    commandOutput('git', ['rev-parse', 'HEAD'], { cwd: checkout.path }),
    commandOutput('git', ['rev-parse', 'HEAD'], { cwd: sourcePath }),
    'The executor did not create a Git checkout from the source HEAD'
  )
  return checkout
}

async function readWorktreeRecords(runtimeWorkDirectory) {
  return (
    JSON.parse(await readFile(join(runtimeWorkDirectory, 'worktrees.json'), 'utf8')).records ?? {}
  )
}

function findNewActiveWorktree(records, existingRecords) {
  return Object.entries(records).find(
    ([key, record]) => !existingRecords[key] && record.state === 'active'
  )?.[1]
}

export async function verifyLocalPermanentWorktree({
  control,
  projectUiId,
  runtimeWorkDirectory,
  sourcePath,
}) {
  await verifyPermanentWorktreeRollback({
    control,
    projectUiId,
    runtimeWorkDirectory,
    sourcePath,
    label: 'Local Worktree Registration Failure',
  })
  const title = 'Permanent E2E'
  const statePath = join(runtimeWorkDirectory, 'worktrees.json')
  const existingRecords = (await pathExists(statePath))
    ? await readWorktreeRecords(runtimeWorkDirectory)
    : {}
  await verifyPermanentWorktreeRegistration({
    control,
    projectUiId,
    title,
    sourcePath,
    async readCheckout() {
      await waitForSnapshot(
        control,
        snapshot => snapshot.text.includes(title),
        'The permanent worktree was not added to the project list'
      )
      return findNewActiveWorktree(await readWorktreeRecords(runtimeWorkDirectory), existingRecords)
    },
  })
}

export async function verifyCloudPermanentWorktreeFailure({
  control,
  cloudEnvironment,
  projectUiId,
  sourcePath,
  runtimeWorkDirectory,
}) {
  const logPath = cloudEnvironment.remoteExecutorRuntimeLogPath
  const preflight = await cloudEnvironment.worktreePreflight(sourcePath)
  assert.equal(preflight.deviceId, CLOUD_DEVICE_ID)
  assert.equal(preflight.supported, true)
  const label = 'Cloud Worktree Registration Failure'
  const logOffset = (await readFile(logPath, 'utf8')).length
  await verifyPermanentWorktreeRollback({
    control,
    projectUiId,
    runtimeWorkDirectory,
    sourcePath,
    label,
    async beforeRollbackCheck() {
      const stages = await waitForValue(
        async () =>
          (await readFile(logPath, 'utf8'))
            .slice(logOffset)
            .split('\n')
            .filter(line =>
              /finished task_id=permanent-.* stage=(persist_active|delete_remove_git_worktree) /.test(
                line
              )
            ),
        lines => lines.length >= 2,
        'The cloud Executor did not record permanent worktree creation and rollback',
        DEFAULT_STEP_TIMEOUT_MS
      )
      assert.equal(stages.length, 2)
      const prepared = stages[0].match(
        /task_id=(permanent-[\da-f-]+) stage=persist_active .* ok=true$/
      )
      assert.ok(prepared, `The cloud Executor never finished preparing the worktree: ${stages[0]}`)
      const worktreeId = prepared[1]
      assert.ok(
        stages[1].includes(`task_id=${worktreeId} stage=delete_remove_git_worktree `) &&
          stages[1].endsWith(' ok=true'),
        `The cloud Executor did not remove the worktree it prepared: ${stages[1]}`
      )
      const path = join(preflight.resolvedWorktreeRoot, worktreeId, basename(preflight.repoRoot))
      const records = await readWorktreeRecords(runtimeWorkDirectory)
      assert.ok(
        !Object.values(records).some(record => record.worktreeId === worktreeId),
        'Registration failure left a worktree record on the cloud Executor'
      )
      assert.equal(await pathExists(path), false, 'Registration failure left the checkout on disk')
    },
  })
  const work = await cloudEnvironment.runtimeWork()
  assert.ok(
    !work.projects.some(project => project.project.name === label),
    'Failed registration appeared in the cloud project inventory'
  )
  await control.command('waitFor', '[data-testid="cloud-work-page"]')
}

export async function verifyCloudPermanentWorktree({
  control,
  cloudEnvironment,
  projectUiId,
  sourcePath,
  runtimeWorkDirectory,
}) {
  const title = 'Cloud Work permanent checkout'
  const existingRecords = await readWorktreeRecords(runtimeWorkDirectory)
  const checkout = await verifyPermanentWorktreeRegistration({
    control,
    projectUiId,
    title,
    sourcePath,
    readCheckout: () =>
      waitForValue(
        async () =>
          findNewActiveWorktree(await readWorktreeRecords(runtimeWorkDirectory), existingRecords),
        Boolean,
        'Cloud Work did not persist a new active Worktree on the cloud Executor',
        DEFAULT_STEP_TIMEOUT_MS
      ),
    verifyOwnerRecord(record) {
      assert.equal(
        record.deviceId,
        CLOUD_DEVICE_ID,
        'The Worktree was persisted on the wrong device'
      )
      assert.equal(record.sourcePath, sourcePath, 'The Worktree used the wrong source repository')
    },
  })

  await control.command('waitFor', activeWorkbench, { visible: true })
  assert.equal(
    await control.command('getRoute', 'body'),
    '/',
    'Registration did not navigate to the workbench'
  )
  await waitForWorkbenchDebugState(
    control,
    ({ workbench }) =>
      workbench?.standaloneDeviceId === CLOUD_DEVICE_ID &&
      workbench.standaloneWorkspacePath === checkout.path &&
      workbench.currentProject?.name === title,
    'The workbench did not select the registered cloud Worktree project'
  )
  const { projectId } = await waitForSingleProjectByTitle(
    control,
    title,
    'The registered Worktree was missing from the sidebar',
    DEFAULT_STEP_TIMEOUT_MS
  )
  const registeredOnCloudDevice = async () => {
    const work = await cloudEnvironment.runtimeWork()
    return work.projects.some(
      ({ project, deviceWorkspaces }) =>
        project.name === title &&
        deviceWorkspaces.some(
          workspace =>
            workspace.deviceId === CLOUD_DEVICE_ID && workspace.workspacePath === checkout.path
        )
    )
  }
  await waitForValue(
    registeredOnCloudDevice,
    Boolean,
    'The real Backend did not list the named Worktree project on its cloud device',
    DEFAULT_STEP_TIMEOUT_MS
  )

  // Registration can navigate before the submit handler releases the modal layer.
  await control.command(
    'waitFor',
    `[data-testid="permanent-worktree-name-${projectUiId}-overlay"]`,
    {
      visible: false,
    }
  )
  await removeCloudPermanentWorktree({ control, cloudEnvironment, projectId, path: checkout.path })
  await waitForValue(
    registeredOnCloudDevice,
    registered => !registered,
    'Cleanup left a registered Worktree project in the cloud inventory',
    DEFAULT_STEP_TIMEOUT_MS
  )
}

async function removeCloudPermanentWorktree({ control, cloudEnvironment, projectId, path }) {
  await control.command('clickWhenEnabled', `[data-testid="project-menu-${projectId}"]`, {
    visible: true,
  })
  await control.command('clickWhenEnabled', `[data-testid="remove-project-${projectId}"]`, {
    visible: true,
  })
  await control.command(
    'clickWhenEnabled',
    `[data-testid="remove-project-dialog-${projectId}-confirm-button"]`
  )
  await control.command('waitFor', `[data-testid="project-row-${projectId}"]`, { visible: false })
  const deletion = await fetchJson(
    `${cloudEnvironment.backendUrl}/api/runtime-work/worktrees/delete`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cloudEnvironment.authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ deviceId: CLOUD_DEVICE_ID, path, preserveSnapshot: false }),
    }
  )
  assert.equal(deletion.success, true, 'Cleanup could not delete the permanent cloud Worktree')
  assert.equal(await pathExists(path), false, 'Cleanup left the permanent Git checkout behind')
}
