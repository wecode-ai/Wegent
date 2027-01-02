import {
  verifyCapacityBlockedQueueActions,
  verifyQueuedWorktreeStartsWhenSlotOpens,
  verifyRuntimeQueuePriority,
  verifyQueueStaysBlockedAtCapacity,
} from './runtime-queue-controls.mjs'
import { assertProjectRunningStatus } from './workspace-flows.mjs'
import { openWorkspaceOpenerMenu } from './workbench-navigation.mjs'
import { sep } from 'node:path'
import { openBottomWorkspaceTerminal } from './conversation-layout.mjs'
import { verifyWorkspaceFileDrag } from './path-attachment-flows.mjs'
import { sendPrompt } from './conversation-navigation.mjs'
import {
  verifyCloudPermanentWorktree,
  verifyCloudPermanentWorktreeFailure,
} from './cloud-permanent-worktree-flow.mjs'
import { assertMarkdownPreviewAndSource } from './markdown-file-preview.mjs'
import {
  assertIndependentConcurrencyLimits,
  independentLimits,
} from './runtime-concurrency-settings.mjs'
import { withCloudRuntimeRequest } from './cloud-runtime-request.mjs'

import {
  ACTIVE_COMPOSER_SELECTOR,
  CHECKPOINT_TASK_COMPLETION_TEXT,
  CHECKPOINT_TASK_PROMPT,
  CLOUD_DEVICE_ID,
  COMPOSER_READY_STABILITY_MS,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  DEFAULT_STEP_TIMEOUT_MS,
  REMOTE_DOCKER_DEVICE_ID,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  commandOutput,
  dirname,
  join,
  pathExists,
  readFile,
  resultDir,
  runChecked,
  selectE2EModel,
  writeFile,
} from './shared.mjs'

const WORKTREE_CHECKPOINTS = [
  'cloud-worktree-capability',
  'cloud-worktree-create',
  'cloud-worktree-queued-cancel',
  'cloud-worktree-tools',
  'cloud-worktree-archive-restore',
]

const ACTIVE_WORKBENCH_SELECTOR =
  '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const WORKTREE_QUEUE_SCENARIO = 'worktree_queue_hold'
const WORKTREE_RESTART_SCENARIO = 'worktree_restart_hold'
const WORKTREE_SLOT_SCENARIO = 'worktree_status_hold'
const WORKTREE_QUEUE_PROMPT = 'WEWORK_DESKTOP_E2E_WORKTREE_QUEUE_HOLD'
const WORKTREE_ARCHIVE_RESTORE_PROMPT = 'WEWORK_DESKTOP_E2E_WORKTREE_ARCHIVE_RESTORE_HOLD'

function scenarioRequestCount(control, scenario) {
  return control.scenarioRequests.get(scenario)?.length ?? 0
}

async function waitForCondition(predicate, timeoutMs, message) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const result = await predicate()
    if (result) return result
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error(message)
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

async function waitForNewTaskRow(control, knownRows, message) {
  return waitForCondition(
    async () => {
      const snapshot = JSON.parse(await control.command('snapshot', 'body'))
      const row = snapshot.testIds.find(
        testId => testId.startsWith('runtime-local-task-row-') && !knownRows.has(testId)
      )
      return row || null
    },
    WORKBENCH_READY_TIMEOUT_MS,
    message
  )
}

async function waitForCurrentTask(control, taskId, message) {
  return waitForCondition(
    async () => {
      const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      const task = snapshot.workbench?.currentRuntimeTask
      return task?.taskId === taskId && task.workspacePath ? task : null
    },
    WORKBENCH_READY_TIMEOUT_MS,
    message
  )
}

async function waitForPathState(path, exists, message) {
  await waitForCondition(
    async () => (await pathExists(path)) === exists,
    WORKBENCH_READY_TIMEOUT_MS,
    message
  )
}

async function openProjectComposer(context) {
  if (context.initialComposerAvailable) {
    context.initialComposerAvailable = false
  } else {
    await context.control.command('navigate', 'body', { value: '/' })
    await context.control.command('waitFor', context.projectRowSelector, {
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    await context.control.command(
      'clickWhenEnabled',
      `${context.projectRowSelector} [data-testid="project-new-conversation-button"]`
    )
  }
  await context.control.command('waitFor', context.composerSelector, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(context.control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
}

async function selectExecutionMode(control, mode, ref = null) {
  await control.command('click', '[data-testid="execution-mode-button"]')
  await control.command(
    'clickWhenEnabled',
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
    'The cloud composer did not switch to Worktree launch mode'
  )
  if (!ref) return

  await control.command('waitFor', '[data-testid="project-worktree-branch-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="project-worktree-branch-button"]')
  await control.command('waitFor', '[data-testid="project-worktree-branch-menu"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="project-worktree-branch-option"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const [triggerMetrics] = JSON.parse(
    await control.command('getElementMetrics', '[data-testid="project-worktree-branch-button"]')
  )
  const [menuMetrics] = JSON.parse(
    await control.command('getElementMetrics', '[data-testid="project-worktree-branch-menu"]', {
      value: JSON.stringify({ attributeNames: ['data-side'] }),
    })
  )
  assert.equal(
    menuMetrics?.attributes?.['data-side'],
    'top',
    `Expected worktree branch menu to open above the composer, got ${JSON.stringify(menuMetrics)}`
  )
  assert.ok(
    menuMetrics.bottom <= triggerMetrics.top,
    `Expected worktree branch menu bottom (${menuMetrics.bottom}) to stay above trigger top (${triggerMetrics.top})`
  )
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

async function launchTask(
  context,
  {
    mode = 'git_worktree',
    prompt = CHECKPOINT_TASK_PROMPT,
    ref = null,
    scenario = 'checkpoint_task',
    waitForModel = true,
    waitForCompletion = true,
  } = {}
) {
  await openProjectComposer(context)
  await selectExecutionMode(context.control, mode, ref)
  const before = JSON.parse(await context.control.command('snapshot', 'body'))
  const knownRows = new Set(
    before.testIds.filter(testId => testId.startsWith('runtime-local-task-row-'))
  )
  const requestCount = scenarioRequestCount(context.control, scenario)
  context.control.setScenario(scenario)
  await sendPrompt(context.control, context.composerSelector, prompt)
  // Submission progress is transient, and queued tasks defer worktree creation.
  await context.control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`,
    {
      text: prompt,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  const rowTestId = await waitForNewTaskRow(
    context.control,
    knownRows,
    `The ${mode} cloud task was not added to the runtime task list`
  )
  const taskId = rowTestId.replace('runtime-local-task-row-', '')
  if (waitForModel) {
    await context.control.awaitScenarioRequestCount(
      scenario,
      requestCount + 1,
      WORKBENCH_READY_TIMEOUT_MS
    )
  }
  if (waitForCompletion) {
    const completion =
      scenario === 'checkpoint_task'
        ? CHECKPOINT_TASK_COMPLETION_TEXT
        : `${scenario.toUpperCase()}_COMPLETE`
    await context.control.command('waitFor', '[data-testid="message-assistant"]', {
      text: completion,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
  }
  const task = await waitForCurrentTask(
    context.control,
    taskId,
    'The active workbench did not expose the newly created cloud task'
  )
  assert.equal(task.deviceId, context.deviceId, 'The Worktree task used the wrong device')
  assert.ok(task.workspacePath, 'The Worktree task did not expose a workspace path')
  return { ...task, rowTestId }
}

async function assertWorktreeCreated(task, sourcePath) {
  assert.notEqual(task.workspacePath, sourcePath, 'The task fell back to the base workspace')
  assert.equal(
    await pathExists(task.workspacePath),
    true,
    'The cloud Executor did not create the managed Worktree'
  )
}

async function archiveTask(control, task, { expectWorktreeRemoval = true } = {}) {
  const rowSelector = `[data-testid="${task.rowTestId}"]`
  await control.command('hover', rowSelector)
  await control.command('click', `[data-testid="runtime-local-task-archive-${task.taskId}"]`)
  await control.command(
    'waitFor',
    `[data-testid="runtime-local-task-archive-toast-${task.taskId}"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  if (!expectWorktreeRemoval) return
  await waitForPathState(
    task.workspacePath,
    false,
    `Archiving ${task.taskId} left its managed Worktree directory`
  )
  await waitForPathState(
    dirname(task.workspacePath),
    false,
    `Archiving ${task.taskId} left its managed Worktree container`
  )
}

async function deleteWorktreeFromSettings(control, task) {
  await control.command('navigate', 'body', { value: '/settings/worktrees' })
  await control.command('waitFor', '[data-testid="worktrees-settings-page"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const deviceSelect = '[data-testid="worktrees-device-select"]'
  if (Number(await control.command('getElementCount', deviceSelect)) > 0) {
    await control.command('select', deviceSelect, { value: task.deviceId })
  }
  const deleteSelector = `[data-testid="delete-worktree-button-${task.taskId}"]`
  await control.command('waitFor', deleteSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', deleteSelector)
  await control.command('clickWhenEnabled', '[data-testid="confirm-recycle-worktree-button"]')
  await waitForCondition(
    async () =>
      Number(await control.command('getElementCount', deleteSelector).catch(() => '0')) === 0,
    WORKBENCH_READY_TIMEOUT_MS,
    `Deleting ${task.taskId} did not remove it from Worktree settings`
  )
  await waitForPathState(
    task.workspacePath,
    false,
    `Deleting ${task.taskId} left its Worktree path`
  )
}

async function cleanupCompletedWorktree(control, task) {
  await deleteWorktreeFromSettings(control, task)
}

async function setRuntimeConcurrency(context, value) {
  const settings = await context.cloudEnvironment.updateRuntimeSettings({
    max_concurrent_tasks: value,
  })
  assert.equal(
    settings.max_concurrent_tasks,
    value,
    `The cloud Runtime concurrency setting did not update to ${value}`
  )
}

async function verifyCapability(context) {
  const { cloudEnvironment, workspacePath } = context
  for (const env of [
    cloudEnvironment.remoteExecutorEnv,
    cloudEnvironment.remoteDockerExecutorEnv,
  ]) {
    assert.equal(env.WEGENT_WORKTREE_PERSISTENT_STORAGE_VERIFIED, undefined)
  }
  const initialWorktreeRoot = join(
    cloudEnvironment.remoteExecutorEnv.LOCAL_WORKSPACE_ROOT,
    'worktrees'
  )
  const rootExistedBeforeProbe = await pathExists(initialWorktreeRoot)
  const ref = commandOutput('git', ['branch', '--show-current'], { cwd: workspacePath })
  const capabilities = await cloudEnvironment.worktreeCapabilities()
  assert.equal(capabilities.success, true, 'The capability RPC did not succeed')
  assert.equal(capabilities.deviceId, CLOUD_DEVICE_ID, 'Capability RPC reached the wrong device')
  assert.deepEqual(
    capabilities.runtimeWorktrees,
    {
      version: 1,
      managed: true,
      deferredPrepare: true,
      snapshots: true,
      restore: true,
      preflight: true,
      reconcile: true,
      persistentStorageVerified: true,
    },
    'The cloud Executor Worktree capability contract drifted'
  )

  const preflight = await cloudEnvironment.worktreePreflight(workspacePath, ref)
  assert.equal(preflight.success, true, 'The Worktree preflight RPC did not succeed')
  assert.equal(preflight.deviceId, CLOUD_DEVICE_ID, 'Preflight RPC reached the wrong device')
  assert.equal(preflight.sourcePath, workspacePath, 'Preflight changed the source path')
  assert.equal(preflight.supported, true, 'Preflight reported Worktree unsupported')
  assert.equal(preflight.gitRepository, true, 'Preflight did not identify the Git repository')
  assert.equal(preflight.gitCommonDirValid, true, 'Preflight rejected the Git common directory')
  assert.equal(
    preflight.gitCommonDirWritable,
    true,
    'Preflight reported a read-only Git common directory'
  )
  assert.equal(preflight.refValid, true, 'Preflight rejected the selected Git ref')
  assert.equal(preflight.writable, true, 'Preflight reported an unwritable Worktree root')
  assert.equal(preflight.errorCode, null, 'Preflight returned an unexpected error code')
  assert.equal(preflight.repoRoot, workspacePath, 'Preflight resolved the wrong repository root')
  assert.match(
    preflight.repoRootFingerprint,
    /^sha256:/,
    'Preflight omitted the repository identity fingerprint'
  )
  assert.equal(
    preflight.resolvedWorktreeRoot,
    initialWorktreeRoot,
    'Preflight did not use the configured persistent workspace root'
  )
  if (!rootExistedBeforeProbe) {
    assert.equal(
      await pathExists(initialWorktreeRoot),
      false,
      'Capability/preflight probing created the managed Worktree root'
    )
  }

  const remoteCapabilities = await cloudEnvironment.worktreeCapabilities(REMOTE_DOCKER_DEVICE_ID)
  assert.equal(
    remoteCapabilities.runtimeWorktrees?.managed,
    true,
    'The Remote Docker route did not expose managed Worktree capability'
  )
  assert.equal(
    remoteCapabilities.runtimeWorktrees?.persistentStorageVerified,
    true,
    'The Remote Docker route did not verify persistent Worktree storage'
  )
  const remotePreflight = await cloudEnvironment.worktreePreflight(
    workspacePath,
    ref,
    REMOTE_DOCKER_DEVICE_ID
  )
  assert.equal(
    remotePreflight.refValid,
    true,
    'The Remote Docker route did not complete a real ref preflight'
  )

  const log = await readFile(cloudEnvironment.remoteExecutorLogPath, 'utf8')
  assert.match(
    log,
    /runtime:rpc received [^\n]*method=runtime\.worktrees\.capabilities/,
    'The capability assertion did not cross the real Backend-to-Executor RPC route'
  )
  assert.match(
    log,
    /runtime:rpc received [^\n]*method=runtime\.worktrees\.preflight/,
    'The preflight assertion did not cross the real Backend-to-Executor RPC route'
  )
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

async function verifyCreate(context) {
  const startingRef = await createStartingRef(context.workspacePath)
  const first = await launchTask(context, {
    prompt: `${CHECKPOINT_TASK_PROMPT} create-isolation-a`,
    ref: startingRef.branch,
  })
  await assertWorktreeCreated(first, context.workspacePath)
  assert.equal(
    commandOutput('git', ['rev-parse', 'HEAD'], { cwd: first.workspacePath }),
    startingRef.commit,
    'The first Worktree did not start from the selected ref'
  )
  assert.equal(
    await pathExists(join(first.workspacePath, 'worktree-ref-marker.txt')),
    true,
    'The selected ref marker was missing from the first Worktree'
  )

  const second = await launchTask(context, {
    prompt: `${CHECKPOINT_TASK_PROMPT} create-isolation-b`,
    ref: startingRef.branch,
  })
  await assertWorktreeCreated(second, context.workspacePath)
  assert.notEqual(
    first.workspacePath,
    second.workspacePath,
    'Two cloud Worktree tasks shared the same final path'
  )
  assert.equal(
    commandOutput('git', ['rev-parse', 'HEAD'], { cwd: second.workspacePath }),
    startingRef.commit,
    'The second Worktree did not start from the selected ref'
  )

  await writeFile(join(first.workspacePath, 'isolation-a.txt'), 'first worktree only\n')
  await writeFile(join(second.workspacePath, 'isolation-b.txt'), 'second worktree only\n')
  assert.equal(
    await pathExists(join(first.workspacePath, 'isolation-b.txt')),
    false,
    'The second Worktree content leaked into the first Worktree'
  )
  assert.equal(
    await pathExists(join(second.workspacePath, 'isolation-a.txt')),
    false,
    'The first Worktree content leaked into the second Worktree'
  )

  const runtimeLog = await readFile(context.cloudEnvironment.remoteExecutorRuntimeLogPath, 'utf8')
  for (const task of [first, second]) {
    assert.ok(
      runtimeLog.includes(`cwd=${task.workspacePath}`),
      `The runtime did not start from the final Worktree path for ${task.taskId}`
    )
  }

  await deleteWorktreeFromSettings(context.control, first)
  await deleteWorktreeFromSettings(context.control, second)
}

export async function verifyQueuedWorktreeCancellation({
  control,
  workspacePath,
  queued,
  readArchived,
  readModelCount,
  requestsBefore,
}) {
  await control.command('waitFor', `[data-testid="runtime-local-task-queued-${queued.taskId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.notEqual(
    queued.workspacePath,
    workspacePath,
    'The queued Worktree task planned the base workspace path'
  )
  assert.equal(
    await pathExists(queued.workspacePath),
    false,
    'The queued task created its Worktree before a runtime slot was available'
  )
  assert.equal(
    await pathExists(dirname(queued.workspacePath)),
    false,
    'The queued task created its Worktree container before a runtime slot was available'
  )
  assert.equal(
    readModelCount(),
    requestsBefore,
    'The queued Worktree reached the model before acquiring a runtime slot'
  )

  await archiveTask(control, queued, { expectWorktreeRemoval: false })
  await waitForCondition(
    async () => (await readArchived(queued.taskId)) === true,
    WORKBENCH_READY_TIMEOUT_MS,
    'The queued Worktree task was not archived after cancellation'
  )
  assert.equal(
    await pathExists(queued.workspacePath),
    false,
    'Cancelling the queued task created its planned Worktree path'
  )
  assert.equal(
    await pathExists(dirname(queued.workspacePath)),
    false,
    'Cancelling the queued task left a Worktree container'
  )
  assert.equal(readModelCount(), requestsBefore, 'The cancelled queued Worktree reached the model')
}

async function verifyCapacityBlockedFollowUps(context, task) {
  const { control, composerSelector } = context
  const scenario = WORKTREE_RESTART_SCENARIO
  control.setScenario(scenario)
  const count = scenarioRequestCount(control, scenario)
  const cancelPrompt = 'Cancel this cloud follow-up while the device is full'
  const forcePrompt = 'Run this follow-up on the occupied cloud device'
  try {
    await verifyCapacityBlockedQueueActions({
      control,
      cancelPrompt,
      forcePrompt,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      submit: prompt => sendPrompt(control, composerSelector, prompt),
      async verifyCancelled(queue) {
        await control.command('waitFor', queue, {
          visible: false,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        assert.equal(
          scenarioRequestCount(control, scenario),
          count,
          'The cancelled follow-up reached the model'
        )
      },
      beforeForce: () => control.holdScenarioResponse(scenario),
      async verifyStarted(queue) {
        await control.awaitScenarioRequestCount(scenario, count + 1, WORKBENCH_READY_TIMEOUT_MS)
        await control.command('waitFor', queue, {
          visible: false,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        await control.command('waitFor', '[data-testid="message-user"]', {
          text: forcePrompt,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        const active = await waitForCurrentTask(
          control,
          task.taskId,
          'Forced follow-up switched cloud tasks'
        )
        assert.equal(active.deviceId, context.deviceId)
      },
    })
  } finally {
    control.releaseScenarioResponse(scenario)
  }
  await control.command('waitFor', '[data-testid="pause-response-button"]', {
    visible: false,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
}

async function verifyCloudQueuePriority(
  context,
  waitingTask,
  runningTask,
  { waitingPrompt, expectedModelCount }
) {
  const { control } = context
  const readModelCount = () => scenarioRequestCount(control, WORKTREE_SLOT_SCENARIO)
  const priorityRequestsBefore = scenarioRequestCount(control, WORKTREE_RESTART_SCENARIO)
  const verifyBlocked = remainingTaskId =>
    withCloudRuntimeRequest(context.cloudEnvironment, request =>
      verifyQueueStaysBlockedAtCapacity({
        readCapacity: async () =>
          (await request('runtime.capacity.get', {}, CLOUD_DEVICE_ID)).categories.personal,
        readModelCount,
        expectedModelCount,
        remainingTaskId,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
    )
  control.holdScenarioResponse(WORKTREE_RESTART_SCENARIO)
  try {
    await verifyBlocked(runningTask.taskId)
    const priority = await launchTask(context, {
      mode: 'current_workspace',
      prompt: 'Run this cloud task ahead of the queued Worktree',
      scenario: WORKTREE_RESTART_SCENARIO,
      waitForModel: false,
      waitForCompletion: false,
    })
    await verifyRuntimeQueuePriority({
      control,
      waiting: waitingTask,
      priority,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      positionTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      observeForceStart: () =>
        control.awaitScenarioRequestCount(
          WORKTREE_RESTART_SCENARIO,
          priorityRequestsBefore + 1,
          WORKBENCH_READY_TIMEOUT_MS
        ),
    })
    await control.command(
      'waitFor',
      `[data-testid="runtime-local-task-queue-position-${waitingTask.taskId}"]`,
      { text: '1', timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
    )
    await assertProjectRunningStatus(control, context.projectUiId, {
      expanded: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })

    control.releaseScenarioResponse(WORKTREE_QUEUE_SCENARIO)
    await verifyBlocked(priority.taskId)
    assert.equal(
      scenarioRequestCount(control, WORKTREE_RESTART_SCENARIO),
      priorityRequestsBefore + 1,
      'The queued Worktree reached the model before the forced task released capacity'
    )
    control.setScenario(WORKTREE_SLOT_SCENARIO)
    await verifyQueuedWorktreeStartsWhenSlotOpens({
      releaseRunningTask: () => control.releaseScenarioResponse(WORKTREE_RESTART_SCENARIO),
      async waitForQueuedModelRequest() {
        await control.awaitScenarioRequestCount(
          WORKTREE_SLOT_SCENARIO,
          expectedModelCount + 1,
          WORKBENCH_READY_TIMEOUT_MS
        )
        const requests = control.scenarioRequests.get(WORKTREE_SLOT_SCENARIO)
        assert.ok(
          JSON.stringify(requests[expectedModelCount].body).includes(waitingPrompt),
          'The next model request did not belong to the reordered cloud Worktree'
        )
        await control.command(
          'waitFor',
          `[data-testid="runtime-local-task-running-${waitingTask.taskId}"]`,
          { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
        )
      },
      worktreeExists: () => pathExists(waitingTask.workspacePath),
    })
    await control.command('waitFor', '[data-testid="message-assistant"]', {
      text: `${WORKTREE_RESTART_SCENARIO.toUpperCase()}_COMPLETE`,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    await control.command('waitFor', '[data-testid="pause-response-button"]', {
      visible: false,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    return priority
  } finally {
    control.releaseScenarioResponse(WORKTREE_RESTART_SCENARIO)
  }
}

async function verifyQueuedCancel(context) {
  const { cloudEnvironment } = context
  const { max_concurrent_tasks, max_concurrent_stand_in_tasks, max_concurrent_agent_tasks } =
    await cloudEnvironment.runtimeSettings()
  try {
    const updated = await cloudEnvironment.updateRuntimeSettings({
      max_concurrent_tasks: independentLimits.maxConcurrentTasks,
      max_concurrent_stand_in_tasks: independentLimits.maxConcurrentStandInTasks,
      max_concurrent_agent_tasks: independentLimits.maxConcurrentAgentTasks,
    })
    assert.equal(
      updated.max_concurrent_tasks,
      independentLimits.maxConcurrentTasks,
      'The cloud Runtime concurrency setting did not update to the requested limit'
    )
    await withCloudRuntimeRequest(cloudEnvironment, async request => {
      const settings = await request('runtime.settings.get', {}, CLOUD_DEVICE_ID)
      const capacity = await request('runtime.capacity.get', {}, CLOUD_DEVICE_ID)
      assertIndependentConcurrencyLimits(settings, capacity)
    })
    context.control.holdScenarioResponse(WORKTREE_QUEUE_SCENARIO)
    const first = await launchTask(context, {
      mode: 'current_workspace',
      prompt: WORKTREE_QUEUE_PROMPT,
      scenario: WORKTREE_QUEUE_SCENARIO,
      waitForCompletion: false,
    })
    await context.control.command(
      'waitFor',
      `[data-testid="runtime-local-task-running-${first.taskId}"]`,
      { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
    )

    const projectButton = context.projectRowSelector + ' [data-testid="project-item-button"]'
    for (const expanded of [true, false]) {
      await assertProjectRunningStatus(context.control, context.projectUiId, {
        expanded,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await context.control.command('click', projectButton)
    }
    await assertProjectRunningStatus(context.control, context.projectUiId, {
      expanded: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })

    const queuedModelRequestsBefore = scenarioRequestCount(context.control, 'checkpoint_task')
    const queued = await launchTask(context, {
      prompt: `${CHECKPOINT_TASK_PROMPT} queued-worktree-cancel`,
      waitForModel: false,
      waitForCompletion: false,
    })
    await verifyQueuedWorktreeCancellation({
      control: context.control,
      workspacePath: context.workspacePath,
      queued,
      async readArchived(taskId) {
        const index = await readJson(join(context.runtimeWorkDirectory, 'index.json'))
        return index.tasks?.[taskId]?.archived
      },
      requestsBefore: queuedModelRequestsBefore,
      readModelCount: () => scenarioRequestCount(context.control, 'checkpoint_task'),
    })

    const slotReleasePrompt = `${CHECKPOINT_TASK_PROMPT} drain after cloud task completion`
    const expectedModelCount = scenarioRequestCount(context.control, WORKTREE_SLOT_SCENARIO)
    context.control.holdScenarioResponse(WORKTREE_SLOT_SCENARIO)
    const waitingForSlot = await launchTask(context, {
      prompt: slotReleasePrompt,
      scenario: WORKTREE_SLOT_SCENARIO,
      waitForModel: false,
      waitForCompletion: false,
    })
    assert.equal(await pathExists(waitingForSlot.workspacePath), false)
    const priority = await verifyCloudQueuePriority(context, waitingForSlot, first, {
      waitingPrompt: slotReleasePrompt,
      expectedModelCount,
    })
    const activePriority = await waitForCurrentTask(
      context.control,
      priority.taskId,
      'Forced cloud Worktree scheduling switched away from the priority conversation'
    )
    assert.equal(activePriority.deviceId, context.deviceId)
    await verifyCapacityBlockedFollowUps(context, priority)

    const drainPrompt = `${CHECKPOINT_TASK_PROMPT} drain on cloud capacity increase`
    const pending = await launchTask(context, {
      prompt: drainPrompt,
      waitForModel: false,
      waitForCompletion: false,
    })
    await context.control.command(
      'waitFor',
      `[data-testid="runtime-local-task-queued-${pending.taskId}"]`,
      {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )
    assert.equal(await pathExists(pending.workspacePath), false)
    await setRuntimeConcurrency(context, 2)
    await context.control.awaitScenarioRequestCount(
      'checkpoint_task',
      queuedModelRequestsBefore + 1,
      WORKBENCH_READY_TIMEOUT_MS
    )
    await context.control.command('waitFor', '[data-testid="message-assistant"]', {
      text: CHECKPOINT_TASK_COMPLETION_TEXT,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    await assertWorktreeCreated(pending, context.workspacePath)

    await setRuntimeConcurrency(context, 1)
    context.control.releaseScenarioResponse(WORKTREE_SLOT_SCENARIO)
    await context.control.command('click', `[data-testid="${waitingForSlot.rowTestId}"]`)
    await context.control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
      {
        text: `${WORKTREE_SLOT_SCENARIO.toUpperCase()}_COMPLETE`,
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      }
    )
    await context.control.command('click', `[data-testid="${first.rowTestId}"]`)
    await context.control.command('waitFor', '[data-testid="message-assistant"]', {
      text: `${WORKTREE_QUEUE_SCENARIO.toUpperCase()}_COMPLETE`,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    await archiveTask(context.control, first, { expectWorktreeRemoval: false })
    await waitForCondition(
      async () => {
        const index = await readJson(join(context.runtimeWorkDirectory, 'index.json'))
        return index.tasks?.[first.taskId]?.archived === true
      },
      WORKBENCH_READY_TIMEOUT_MS,
      'The queue blocker task did not finish archiving'
    )
  } finally {
    context.control.releaseScenarioResponse(WORKTREE_QUEUE_SCENARIO)
    context.control.releaseScenarioResponse(WORKTREE_SLOT_SCENARIO)
    const restored = await cloudEnvironment.updateRuntimeSettings({
      max_concurrent_tasks,
      max_concurrent_stand_in_tasks,
      max_concurrent_agent_tasks,
    })
    assert.equal(restored.max_concurrent_tasks, max_concurrent_tasks)
    assert.equal(restored.max_concurrent_stand_in_tasks, max_concurrent_stand_in_tasks)
    assert.equal(restored.max_concurrent_agent_tasks, max_concurrent_agent_tasks)
  }
}

async function verifyFilePanel(control, task, markerName, markerText) {
  await control.command('click', '[data-testid="toggle-right-workspace-panel-button"]')
  const launcherSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  if (launcherSnapshot.testIds.includes('right-workspace-new-tab-button')) {
    await control.command('click', '[data-testid="right-workspace-new-tab-button"]')
  }
  await control.command('waitFor', '[data-testid="right-workspace-file-option"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="right-workspace-file-option"]')
  await control.command('waitFor', '[data-testid="workspace-file-tree"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await verifyWorkspaceFileDrag(control, ACTIVE_COMPOSER_SELECTOR, markerName)
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '' })
  await control.command('fill', '[data-testid="workspace-file-search-input"]', {
    value: markerName,
  })
  const fileSelector = `button[data-type="item"][aria-label="${markerName}"]`
  await control.command('waitFor', fileSelector, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', fileSelector)
  await control.command('waitFor', '[data-testid="workspace-file-path"]', {
    text: join(task.workspacePath, markerName).replaceAll('\\', '/'),
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await assertMarkdownPreviewAndSource(control, markerText, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

async function verifyFileSidebarNavigation(control, firstName, firstText, secondName, secondText) {
  const tabs = '[data-testid="right-workspace-tabs-viewport"] [role="tab"]'
  const filesTab = '[data-testid="right-workspace-file-tab"]'
  const activeFilesTab = `${filesTab}[aria-selected="true"]`
  const activeFileTab =
    '[data-testid^="right-workspace-file-tab-"][role="tab"][aria-selected="true"]'
  const preview = '[data-testid="workspace-markdown-preview"]'
  const selectFile = async (name, options = {}) => {
    await control.command('fill', '[data-testid="workspace-file-search-input"]', { value: name })
    const row = `[data-testid="workspace-file-tree"] button[data-type="item"][aria-label="${name}"]`
    await control.command('waitFor', row, { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
    await control.command('click', row, options)
  }
  const tabCount = Number(await control.command('getElementCount', tabs))
  await selectFile(secondName)
  await control.command('waitFor', activeFilesTab, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await control.command('waitFor', preview, {
    text: secondText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    Number(await control.command('getElementCount', tabs)),
    tabCount,
    'Single-clicking another file must reuse the current Files tab'
  )

  await selectFile(secondName, {
    clickModifier: process.platform === 'darwin' ? 'Meta' : 'Control',
  })
  await control.command('waitFor', activeFileTab, {
    text: secondName,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', preview, {
    text: secondText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(Number(await control.command('getElementCount', tabs)), tabCount + 1)
  await selectFile(firstName)
  await control.command('waitFor', activeFileTab, {
    text: firstName,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', preview, { text: firstText, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  assert.equal(
    Number(await control.command('getElementCount', tabs)),
    tabCount + 1,
    'Browsing from a document tab must update that tab without opening another one'
  )
  await control.command('click', filesTab)
  await control.command('waitFor', preview, {
    text: secondText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await selectFile(firstName, {
    clickModifier: process.platform === 'darwin' ? 'Meta' : 'Control',
  })
  await control.command('waitFor', activeFileTab, {
    text: firstName,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', preview, { text: firstText, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  assert.equal(Number(await control.command('getElementCount', tabs)), tabCount + 1)
  const openedTabId = await control.command('getAttribute', activeFileTab, { value: 'data-testid' })
  await control.command('click', `[data-testid="${openedTabId}-close-button"]`)
  await control.command('waitFor', activeFilesTab, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await control.command('waitFor', preview, {
    text: secondText,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(Number(await control.command('getElementCount', tabs)), tabCount)
}

async function verifyGitPanel(control, markerName) {
  await control.command('click', '[data-testid="right-workspace-new-tab-button"]')
  await control.command('click', '[data-testid="right-workspace-review-option"]')
  await control.command('waitFor', '[data-testid="review-view-switcher-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="file-changes-review-file-tree"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="file-changes-review-file-diff-toggle"]', {
    text: markerName,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.match(
    await control.command('getText', '[data-testid="file-changes-review-toolbar"]'),
    /\+\d+/,
    'The Git review panel did not expose the Worktree-only addition'
  )
}

async function verifyTools(context) {
  const task = await launchTask(context, {
    prompt: `${CHECKPOINT_TASK_PROMPT} worktree-tools`,
  })
  await assertWorktreeCreated(task, context.workspacePath)
  const markerName = 'worktree-tools.md'
  const markerText = `worktree tools ${task.taskId}`
  await writeFile(join(task.workspacePath, markerName), `# ${markerText}\n`)
  assert.equal(
    await pathExists(join(context.workspacePath, markerName)),
    false,
    'The Worktree-only tool marker leaked into the base workspace'
  )

  const sessionsBefore = new Set(
    context.cloudEnvironment.terminalSessionRecords().map(record => record.session_id)
  )
  await openBottomWorkspaceTerminal(context.control, 'The cloud Worktree task')
  const terminalRecord = await waitForCondition(
    async () =>
      context.cloudEnvironment
        .terminalSessionRecords()
        .find(
          record =>
            !sessionsBefore.has(record.session_id) &&
            record.device_id === CLOUD_DEVICE_ID &&
            record.path === task.workspacePath
        ) ?? null,
    WORKBENCH_READY_TIMEOUT_MS,
    'The terminal session did not use the final Worktree path'
  )
  assert.equal(terminalRecord.path, task.workspacePath)

  const secondMarkerName = 'worktree-tools-second.md'
  const secondMarkerText = 'Second worktree preview'
  await writeFile(join(task.workspacePath, secondMarkerName), `# ${secondMarkerText}\n`)
  await verifyFilePanel(context.control, task, markerName, markerText)
  await verifyFileSidebarNavigation(
    context.control,
    markerName,
    markerText,
    secondMarkerName,
    secondMarkerText
  )
  await verifyGitPanel(context.control, markerName)

  await openWorkspaceOpenerMenu(context.control, 'remote')
  const ideSelector = '[data-testid="open-code-server-titlebar-button"]'
  await context.control.command('waitFor', ideSelector, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await context.control.command('getAttribute', ideSelector, {
      value: 'data-workspace-path',
    }),
    task.workspacePath,
    'The IDE action did not target the final Worktree path'
  )
  assert.notEqual(
    await context.control.command('getAttribute', ideSelector, {
      value: 'disabled',
    }),
    'true',
    'The IDE action was disabled for the cloud Worktree task'
  )
  const { backendApiLogPath } = context.cloudEnvironment
  const offset = (await readFile(backendApiLogPath, 'utf8')).length
  await context.control.command('click', ideSelector)
  await waitForCondition(
    async () => {
      const log = await readFile(backendApiLogPath, 'utf8')
      return log
        .slice(offset)
        .includes(`[API] POST /api/devices/${CLOUD_DEVICE_ID}/code-server 200 `)
    },
    WORKBENCH_READY_TIMEOUT_MS,
    'The IDE action did not open a real cloud code-server session'
  )
  assert.equal(
    Number(
      await context.control.command('getElementCount', '[data-testid="code-server-error-dialog"]')
    ),
    0,
    'The IDE action failed after targeting the Worktree task'
  )

  const runtimeLog = await readFile(context.cloudEnvironment.remoteExecutorRuntimeLogPath, 'utf8')
  assert.ok(
    runtimeLog.includes(`cwd=${task.workspacePath}`),
    'The runtime task did not use the final Worktree path'
  )
  await cleanupCompletedWorktree(context.control, task)
}

async function verifyArchiveRestore(context) {
  context.control.holdScenarioResponse(WORKTREE_RESTART_SCENARIO)
  let task
  const markerName = 'worktree-archive-marker.txt'
  let markerText
  let rowSelector
  try {
    task = await launchTask(context, {
      prompt: WORKTREE_ARCHIVE_RESTORE_PROMPT,
      scenario: WORKTREE_RESTART_SCENARIO,
      waitForCompletion: false,
    })
    await assertWorktreeCreated(task, context.workspacePath)
    await context.control.command(
      'waitFor',
      `[data-testid="runtime-local-task-running-${task.taskId}"]`,
      { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
    )
    markerText = `restore ${task.taskId}\n`
    await writeFile(join(task.workspacePath, markerName), markerText)

    rowSelector = `[data-testid="${task.rowTestId}"]`
    await context.control.command('hover', rowSelector)
    await context.control.command(
      'click',
      `[data-testid="runtime-local-task-archive-${task.taskId}"]`
    )
    const archiveToastSelector = `[data-testid="runtime-local-task-archive-toast-${task.taskId}"]`
    await context.control.command('waitFor', archiveToastSelector, {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    assert.match(
      await context.control.command('getAttribute', archiveToastSelector, { value: 'class' }),
      /electron-titlebar-interactive-region/,
      'The archive undo notice remained inside the native titlebar drag region'
    )
    await context.control.command(
      'clickWhenEnabled',
      `[data-testid="runtime-local-task-archive-undo-${task.taskId}"]`
    )
    await context.control.command('waitFor', rowSelector, {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    assert.equal(
      await pathExists(task.workspacePath),
      true,
      'Undoing the pending archive still removed the managed Worktree'
    )

    await archiveTask(context.control, task)
  } finally {
    context.control.releaseScenarioResponse(WORKTREE_RESTART_SCENARIO)
  }

  // The executor stores worktree records under slash-separated path keys.
  const recordKey = task.workspacePath.split(sep).join('/').replace(/\/+$/, '')
  const archivedRecord = await waitForCondition(
    async () => {
      const archivedState = await readJson(join(context.runtimeWorkDirectory, 'worktrees.json'))
      const record = archivedState.records?.[recordKey]
      return record?.state === 'restorable' ? record : null
    },
    DEFAULT_STEP_TIMEOUT_MS,
    'Archiving did not persist restorable state'
  )
  assert.match(
    archivedRecord?.snapshotRef ?? '',
    /^refs\/wegent\/worktree-snapshots\//,
    'Archiving did not persist a Worktree snapshot ref'
  )
  assert.match(
    archivedRecord?.snapshotCommit ?? '',
    /^[0-9a-f]{40}$/i,
    'Archiving did not persist a Worktree snapshot commit'
  )

  await context.control.command('navigate', 'body', {
    value: '/settings/archived-conversations',
  })
  await context.control.command('waitFor', '[data-testid="archived-conversations-settings-page"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const suffix = `${task.deviceId}-${task.taskId}`.replace(/[^a-zA-Z0-9_-]/g, '-')
  const unarchiveSelector = `[data-testid="archived-unarchive-button-${suffix}"]`
  await context.control.command('waitFor', unarchiveSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await context.control.command('clickWhenEnabled', unarchiveSelector)
  await context.control.command('waitFor', '[data-testid="archived-unarchive-success"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForPathState(
    task.workspacePath,
    true,
    'Unarchiving did not restore the managed Worktree path'
  )
  assert.equal(
    await readFile(join(task.workspacePath, markerName), 'utf8'),
    markerText,
    'The restored Worktree lost its archived file content'
  )
  const restoredState = await readJson(join(context.runtimeWorkDirectory, 'worktrees.json'))
  assert.equal(
    restoredState.records?.[recordKey]?.state,
    'active',
    'Restoring did not return the Worktree record to active state'
  )
  await context.control.command('click', '[data-testid="settings-back-button"]')
  await context.control.command('waitFor', rowSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await context.control.command('click', rowSelector)
  await context.control.command('waitFor', '[data-testid="user-message-content"]', {
    text: WORKTREE_ARCHIVE_RESTORE_PROMPT,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await deleteWorktreeFromSettings(context.control, task)
}

async function verifyCloudWorktreeCheckpoint({
  checkpoint,
  cloudEnvironment,
  composerSelector,
  control,
  projectRowSelector,
  projectUiId,
  setPhase,
  workspacePath,
}) {
  const context = {
    deviceId: CLOUD_DEVICE_ID,
    runtimeWorkDirectory: join(resultDir, 'cloud-executor-home', 'runtime-work'),
    cloudEnvironment,
    composerSelector: composerSelector ?? ACTIVE_COMPOSER_SELECTOR,
    control,
    initialComposerAvailable: true,
    projectRowSelector,
    projectUiId,
    workspacePath,
  }
  const checkpoints = checkpoint === 'cloud-git-worktree' ? WORKTREE_CHECKPOINTS : [checkpoint]
  for (const selected of checkpoints) {
    assert.ok(
      WORKTREE_CHECKPOINTS.includes(selected),
      `Unknown cloud Worktree checkpoint: ${selected}`
    )
    setPhase(selected)
    switch (selected) {
      case 'cloud-worktree-capability':
        await verifyCapability(context)
        break
      case 'cloud-worktree-create':
        await verifyCreate(context)
        await control.command('navigate', 'body', { value: '/cloud-work' })
        await control.command('waitFor', '[data-testid="cloud-work-page"]', { visible: true })
        setPhase('cloud-permanent-worktree-registration-failure')
        await verifyCloudPermanentWorktreeFailure({
          control,
          cloudEnvironment,
          projectUiId,
          sourcePath: workspacePath,
        })
        setPhase('cloud-permanent-worktree-registration')
        await verifyCloudPermanentWorktree({
          control,
          cloudEnvironment,
          projectUiId,
          sourcePath: workspacePath,
        })
        break
      case 'cloud-worktree-queued-cancel':
        await verifyQueuedCancel(context)
        break
      case 'cloud-worktree-tools':
        await verifyTools(context)
        break
      case 'cloud-worktree-archive-restore':
        await verifyArchiveRestore(context)
        break
    }
  }
}

export {
  WORKTREE_CHECKPOINTS,
  createStartingRef,
  selectExecutionMode,
  verifyArchiveRestore,
  verifyCloudWorktreeCheckpoint,
  verifyFilePanel,
  verifyGitPanel,
}
