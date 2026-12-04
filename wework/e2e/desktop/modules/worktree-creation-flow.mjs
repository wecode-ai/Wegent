import {
  assert,
  commandOutput,
  DEFAULT_STEP_TIMEOUT_MS,
  join,
  pathExists,
  runChecked,
  writeFile,
} from './shared.mjs'

export async function selectExecutionMode(control, mode, ref = null, activate = 'click') {
  await control.command('click', '[data-testid="execution-mode-button"]')
  await control.command(
    activate,
    mode === 'git_worktree'
      ? '[data-testid="execution-mode-git-worktree-button"]'
      : '[data-testid="execution-mode-current-workspace-button"]'
  )
  await control.command('waitFor', '[data-testid="execution-mode-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  if (mode !== 'git_worktree') return

  assert.match(
    await control.command('getText', '[data-testid="execution-mode-button"]'),
    /新工作树|New worktree/,
    'The composer did not switch to worktree execution mode'
  )
  if (!ref) return

  await control.command('waitFor', '[data-testid="project-worktree-branch-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="project-worktree-branch-button"]')
  await control.command('waitFor', '[data-testid="project-worktree-branch-menu"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('fill', '[data-testid="project-worktree-branch-search-input"]', {
    value: ref,
  })
  await control.command('waitFor', '[data-testid="project-worktree-branch-option"]', {
    text: ref,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const anchor = `worktree-branch-${ref.replace(/[^a-zA-Z0-9_-]/g, '-')}`
  await control.command('markElementWithText', '[data-testid="project-worktree-branch-option"]', {
    text: ref,
    value: anchor,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', `[data-e2e-anchor-id="${anchor}"]`)
  await control.command('waitFor', '[data-testid="project-worktree-branch-button"]', {
    text: ref,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

async function createStartingRef(workspacePath) {
  const originalBranch = commandOutput('git', ['branch', '--show-current'], {
    cwd: workspacePath,
  })
  const branch = `e2e-worktree-ref-${process.pid}`
  await runChecked('git', ['checkout', '-b', branch], { cwd: workspacePath })
  await writeFile(join(workspacePath, 'worktree-ref-marker.txt'), `selected ref ${branch}\n`)
  await runChecked('git', ['add', 'worktree-ref-marker.txt'], { cwd: workspacePath })
  await runChecked('git', ['commit', '-m', 'test: add worktree starting ref marker'], {
    cwd: workspacePath,
  })
  const commit = commandOutput('git', ['rev-parse', 'HEAD'], { cwd: workspacePath })
  await runChecked('git', ['checkout', originalBranch], { cwd: workspacePath })
  return { branch, commit }
}

export async function assertWorktreeCreated(task, sourcePath) {
  assert.notEqual(task.workspacePath, sourcePath, 'The task fell back to the base workspace')
  assert.equal(
    await pathExists(task.workspacePath),
    true,
    'The executor did not create the managed Worktree'
  )
}

export async function verifyWorktreeCreationBatch({
  workspacePath,
  cases,
  launch,
  beforeLaunch,
  verifyCheckout,
}) {
  const startingRef = await createStartingRef(workspacePath)
  beforeLaunch?.()
  const tasks = []
  for (const [index, fixture] of cases.entries()) {
    const task = await launch(fixture, startingRef, index)
    await assertWorktreeCreated(task, workspacePath)
    assert.ok(
      !tasks.some(previous => previous.workspacePath === task.workspacePath),
      'Multiple Worktree tasks shared the same final path'
    )
    assert.equal(
      commandOutput('git', ['rev-parse', 'HEAD'], { cwd: task.workspacePath }),
      startingRef.commit,
      `Task ${task.taskId} did not start from the selected Worktree ref`
    )
    await verifyCheckout?.(task, fixture, index)
    tasks.push(task)
  }
  return tasks
}
