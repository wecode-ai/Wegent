import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { verifySideChatImageSubmission } from './path-attachment-flows.mjs'
import { verifyTemporaryChatCacheRecovery } from './temporary-chat-cache-recovery.mjs'
import { withProjectRenderer } from './project-create-test-utils.mjs'
import {
  waitForElementInsideScroller,
  waitForOverflowMetrics,
  waitForSnapshot,
} from './conversation-layout.mjs'
import {
  assertCloudAttachmentProjectSelection,
  assertRuntimeTaskAttachments,
  findOwnedRuntimeProject,
  findOwnedRuntimeTask,
} from './workspace-attachment-evidence.mjs'
import {
  ATTACHMENT_ONLY_FILENAME,
  CLOUD_DEVICE_ID,
  COMPOSER_READY_STABILITY_MS,
  DEFAULT_STEP_TIMEOUT_MS,
  IMAGE_ARTIFACT_BASE64,
  SIDE_CHAT_FILENAME,
  SIDE_CHAT_COMPLETION_TEXT,
  SIDE_CHAT_PROMPT,
  PASTED_ZIP_COMPLETION_TEXT,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  join,
  mkdir,
  resultDir,
  selectE2EModel,
  withTimeout,
  writeFile,
} from './shared.mjs'

export function createCloudAttachmentVerification({
  cloudEnvironment,
  composerSelector,
  control,
  projectRowSelector,
  projectUiId,
  workspacePath,
}) {
  let projectSourceKey = null
  return {
    prepareConversation: async () => {
      const { projectWork, workspace } = findOwnedRuntimeProject(
        await readBeforeDeadline(
          () => cloudEnvironment.runtimeWork(),
          Date.now() + DEFAULT_STEP_TIMEOUT_MS,
          `The owning cloud project did not respond within ${DEFAULT_STEP_TIMEOUT_MS}ms`
        ),
        CLOUD_DEVICE_ID,
        workspacePath
      )
      assert.equal(workspace.available, true, 'The owning cloud project is unavailable')
      if (projectSourceKey) {
        assert.equal(projectWork.project.key, projectSourceKey, 'The cloud project source changed')
      }
      projectSourceKey = projectWork.project.key
      await prepareCloudAttachmentConversation(control, composerSelector, projectRowSelector, {
        projectUiId,
        deviceId: CLOUD_DEVICE_ID,
        workspacePath,
      })
    },
    verifySideChatImage: async (source, verifyFilePreview) => {
      const indexPath = join(
        dirname(cloudEnvironment.remoteCodexHome),
        'runtime-work',
        'index.json'
      )
      const readTasks = async () => JSON.parse(await readFile(indexPath, 'utf8')).tasks
      const previous = new Set(Object.keys(await readTasks()))
      const selectors = await verifySideChatImageSubmission({
        control,
        taskRowTestId: `runtime-local-task-row-${source.taskId}`,
        expectedCompletionText: PASTED_ZIP_COMPLETION_TEXT,
      })
      const tasks = Object.entries(await readTasks()).filter(
        ([id, task]) =>
          !previous.has(id) && task.ephemeral && task.workspace_path === source.workspacePath
      )
      assert.equal(tasks.length, 1, 'The cloud project must own one new side conversation')
      await assertRuntimeTaskAttachments({
        root: cloudEnvironment.runtimeWorkspaceRoot,
        taskIds: [tasks[0][0]],
        filename: SIDE_CHAT_FILENAME,
        expectedBytes: Buffer.from(IMAGE_ARTIFACT_BASE64, 'base64'),
      })
      const [[sideTaskId, sideTask]] = tasks
      assert.ok(sideTask.thread_id, 'The owning cloud executor must persist the side thread ID')
      await verifyTemporaryChatCacheRecovery(control, {
        address: { ...source, taskId: sideTaskId, threadId: sideTask.thread_id },
        sourceTaskRow: `runtime-local-task-row-${source.taskId}`,
        expectedMessages: [
          { role: 'user', content: SIDE_CHAT_PROMPT },
          { role: 'assistant', content: SIDE_CHAT_COMPLETION_TEXT },
        ],
        sideChatSelector: selectors.sideChatSelector,
        mainComposerSelector:
          '[data-testid="desktop-empty-composer-frame"] [data-testid="chat-message-input"]',
        uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        resultDir,
      })
      assert.equal((await readTasks())[sideTaskId]?.thread_id, sideTask.thread_id)
      assert.equal(control.scenarioRequests.get('side_chat_attachment')?.length, 1)
      await verifyFilePreview({ sourceAddress: source, sideTaskId, ...selectors })
      await control.command('click', '[data-testid="toggle-right-workspace-panel-button"]')
    },
    verifySubmittedTask: () => readCloudProjectTask(control, cloudEnvironment, workspacePath),
    verifyTaskAttachments: async tasks => {
      const deadline = Date.now() + DEFAULT_STEP_TIMEOUT_MS
      const message = `The cloud attachment verification did not finish within ${DEFAULT_STEP_TIMEOUT_MS}ms`
      assert.equal(tasks.length, 2, 'The cloud attachment flow did not verify two task identities')
      const root = cloudEnvironment.runtimeWorkspaceRoot
      const paths = await readBeforeDeadline(
        () =>
          assertRuntimeTaskAttachments({
            root,
            taskIds: tasks.map(task => task.taskId),
            filename: ATTACHMENT_ONLY_FILENAME,
            expectedBytes: Buffer.from(IMAGE_ARTIFACT_BASE64, 'base64'),
          }),
        deadline,
        message
      )
      await readBeforeDeadline(
        () =>
          writeFile(
            join(resultDir, 'cloud-attachment-evidence.json'),
            `${JSON.stringify({ projectSourceKey, root, tasks, paths }, null, 2)}\n`
          ),
        deadline,
        message
      )
    },
  }
}

async function prepareCloudAttachmentConversation(
  control,
  composerSelector,
  projectRowSelector,
  expectedSelection
) {
  await control.command(
    'clickWhenEnabled',
    `${projectRowSelector} [data-testid="project-new-conversation-button"]`
  )
  await control.command('waitFor', composerSelector, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await selectE2EModel(control)
  const deadline = Date.now() + DEFAULT_STEP_TIMEOUT_MS
  const message = `The attachment composer did not select its owning cloud project within ${DEFAULT_STEP_TIMEOUT_MS}ms`
  let selectionError
  while (Date.now() < deadline) {
    const snapshot = JSON.parse(
      await readBeforeDeadline(
        () => control.command('getWorkbenchDebugSnapshot', 'body'),
        deadline,
        message
      )
    )
    try {
      assertCloudAttachmentProjectSelection(snapshot.workbench, expectedSelection)
      return
    } catch (error) {
      selectionError = error
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(100, deadline - Date.now())))
  }
  throw new Error(message, {
    cause: selectionError,
  })
}

export async function readCloudProjectTask(control, cloudEnvironment, workspacePath) {
  const deadline = Date.now() + DEFAULT_STEP_TIMEOUT_MS
  const message = `The owning cloud runtime did not expose its project task within ${DEFAULT_STEP_TIMEOUT_MS}ms`
  let taskId
  while (Date.now() < deadline) {
    const snapshot = JSON.parse(
      await readBeforeDeadline(
        () => control.command('getWorkbenchDebugSnapshot', 'body'),
        deadline,
        message
      )
    )
    const address = snapshot.pane?.currentRuntimeTask ?? snapshot.workbench?.currentRuntimeTask
    assert.equal(address?.deviceId, CLOUD_DEVICE_ID, 'The project task used the wrong device')
    assert.ok(address.taskId, 'The project task did not expose its actual task ID')
    taskId ??= address.taskId
    assert.equal(address.taskId, taskId, 'The UI project task changed during workspace resolution')
    const evidence = findOwnedRuntimeTask(
      await readBeforeDeadline(() => cloudEnvironment.runtimeWork(), deadline, message),
      CLOUD_DEVICE_ID,
      address.taskId
    )
    if (evidence) {
      assert.ok(evidence.task.workspacePath, 'The owning cloud task did not expose its workspace')
    }
    if (evidence && address.workspacePath) {
      assert.equal(
        evidence.task.workspacePath,
        address.workspacePath,
        'The UI project task workspace differs from its owning cloud runtime'
      )
      assert.equal(
        evidence.task.workspacePath,
        workspacePath,
        'The project task did not execute in the selected cloud project'
      )
      return {
        deviceId: evidence.workspace.deviceId,
        taskId: evidence.task.taskId,
        workspacePath: evidence.task.workspacePath,
      }
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(100, deadline - Date.now())))
  }
  throw new Error(`${message}: ${taskId}`)
}

async function readBeforeDeadline(read, deadline, message) {
  const remainingMs = deadline - Date.now()
  if (remainingMs <= 0) throw new Error(message)
  const result = await withTimeout(read(), remainingMs, message)
  if (Date.now() >= deadline) throw new Error(message)
  return result
}

export async function verifyCloudWorkspacePathMentions(
  { composerSelector, control, workspacePath },
  prepareConversation
) {
  const folderName = 'cloud-context-folder'
  const folderPath = join(workspacePath, folderName)
  await mkdir(folderPath, { recursive: true })
  await writeFile(join(folderPath, 'nested.txt'), 'cloud workspace path context\n')

  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, { timeoutMs: WORKBENCH_READY_TIMEOUT_MS })
  await prepareConversation?.()
  await control.command('fill', composerSelector, { value: `@${folderName}` })
  await control.command('clickElementWithText', '[data-testid^="workspace-mention-option-"]', {
    text: folderName,
  })
  const folderChipSelector = `[data-testid="composer-path-chip-${folderName}"]`
  await control.command('waitFor', folderChipSelector, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await control.command('getAttribute', folderChipSelector, {
      value: 'data-composer-path-kind',
    }),
    'folder',
    'The cloud workspace folder mention was not rendered as a folder reference'
  )

  await control.command('fill', composerSelector, { value: '@auth' })
  await control.command('clickElementWithText', '[data-testid^="workspace-mention-option-"]', {
    text: 'auth.ts',
  })
  const fileChipSelector = '[data-testid="composer-path-chip-auth-ts"]'
  await control.command('waitFor', fileChipSelector, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await control.command('getAttribute', fileChipSelector, {
      value: 'data-composer-path-kind',
    }),
    'file',
    'The cloud workspace file mention was not rendered as a file reference'
  )

  await verifyOverflowingWorkspaceMentions({ composerSelector, control, workspacePath })
}

async function verifyOverflowingWorkspaceMentions({ composerSelector, control, workspacePath }) {
  const directory = await mkdtemp(join(workspacePath, 'entries-'))
  const names = Array.from({ length: 12 }, (_, index) => `picker-item-${index}.txt`)
  const menuSelector = '[data-testid="local-skill-autocomplete"]'
  const popupSelector = '[data-testid="composer-autocomplete-popup"]'
  const optionSelector = '[data-testid^="workspace-mention-option-"]'
  try {
    await Promise.all(names.map(name => writeFile(join(directory, name), '')))
    await control.command('fill', composerSelector, { value: '@picker-item-' })
    await control.command('waitFor', menuSelector)
    await waitForSnapshot(
      control,
      snapshot =>
        snapshot.testIds.filter(id => id.startsWith('workspace-mention-option-')).length ===
        names.length,
      'The workspace mention search must return all fixture files',
      DEFAULT_STEP_TIMEOUT_MS,
      menuSelector
    )
    await control.command('scrollToRatioAsUser', popupSelector, { value: '0' })
    const popup = await waitForOverflowMetrics(
      control,
      popupSelector,
      'The mention popup must overflow'
    )
    const options = JSON.parse(
      await control.command('getElementMetrics', optionSelector, { value: 'includeText' })
    )
    const last = options.at(-1)
    const name = names.find(candidate => last?.text?.startsWith(candidate))
    assert.ok(name && last.testId, 'The last mention candidate must be a fixture file')
    assert.ok(
      last.bottom > popup.bottom,
      'The last mention candidate must start outside the popup viewport'
    )
    const target = `[data-testid="${last.testId}"]`
    const readGeometry = () =>
      control.command('getElementMetrics', `${popupSelector}, ${menuSelector}, ${target}`)
    const beforeScroll = await readGeometry()
    assert.ok(popup.hitTestVisible, 'The mention popup must receive wheel input')
    await withProjectRenderer((client, renderer) =>
      client({
        action: 'command',
        target: renderer,
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseWheel',
          x: (popup.left + popup.right) / 2,
          y: (popup.top + popup.bottom) / 2,
          deltaX: 0,
          deltaY: popup.scrollHeight,
        },
      })
    )
    const afterScroll = await readGeometry()
    const { scroller } = await waitForElementInsideScroller(
      control,
      target,
      popupSelector,
      'Scrolling must reveal the off-screen mention candidate',
      DEFAULT_STEP_TIMEOUT_MS,
      { clipToViewport: true }
    ).catch(async error => {
      console.error('[mention-scroll-diagnostics]', { beforeScroll, afterScroll })
      await logMentionScrollLimits(popupSelector, target).catch(diagnosticError => {
        console.error('[mention-scroll-limits] Unable to inspect popup', diagnosticError)
      })
      throw error
    })
    assert.ok(scroller.scrollTop > 0, 'The mention popup did not scroll')
    await control.command('click', target)
    const chip = `[data-testid="composer-path-chip-${name.replace('.', '-')}"]`
    await control.command('waitFor', chip)
    assert.equal(
      await control.command('getAttribute', chip, { value: 'data-composer-path-kind' }),
      'file'
    )
    await control.command('fill', composerSelector, { value: '' })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function logMentionScrollLimits(popupSelector, targetSelector) {
  const response = await withProjectRenderer((client, renderer) =>
    client({
      action: 'command',
      target: renderer,
      method: 'Runtime.evaluate',
      params: {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const popup = document.querySelector(${JSON.stringify(popupSelector)})
          const target = document.querySelector(${JSON.stringify(targetSelector)})
          const describe = element => {
            const style = getComputedStyle(element)
            return {
              tag: element.tagName, testId: element.dataset.testid, className: element.className,
              rect: element.getBoundingClientRect().toJSON(),
              scrollTop: element.scrollTop, scrollHeight: element.scrollHeight,
              clientHeight: element.clientHeight, offsetHeight: element.offsetHeight,
              overflowX: style.overflowX, overflowY: style.overflowY,
              height: style.height, maxHeight: style.maxHeight, padding: style.padding,
              position: style.position, transform: style.transform, zoom: style.zoom,
              scrollSnapType: style.scrollSnapType, scrollPadding: style.scrollPadding,
            }
          }
          const ancestry = []
          for (let element = target; element && ancestry.length < 8; element = element.parentElement) {
            ancestry.push(describe(element))
          }
          const sample = () => ({
            scrollTop: popup.scrollTop, rowBottom: target.getBoundingClientRect().bottom,
          })
          const initial = sample()
          popup.scrollTo({ top: popup.scrollHeight, behavior: 'instant' })
          const immediate = sample()
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          return { ancestry, initial, immediate, afterPaint: sample(), scale: visualViewport.scale }
        })()`,
      },
    })
  )
  console.error(
    '[mention-scroll-limits]',
    JSON.stringify(response.result?.value ?? response.exceptionDetails)
  )
}
