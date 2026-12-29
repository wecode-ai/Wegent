import assert from 'node:assert/strict'
import { withProjectRenderer } from './project-create-test-utils.mjs'
import { waitForWorkbenchDebugState } from './workspace-flows.mjs'

export async function verifyStandaloneTaskPreview(control, taskId) {
  const task = part => `[data-testid="runtime-local-task-${part}-${taskId}"]`
  const { workbench } = await waitForWorkbenchDebugState(
    control,
    ({ workbench }) =>
      workbench?.activeTask?.taskId === taskId &&
      workbench.activeTask.workspacePath &&
      workbench.currentRuntimeTask?.deviceId,
    'The standalone task did not expose its workspace and device'
  )
  const { title, workspacePath } = workbench.activeTask
  const preview = task('hover-content')
  const tabTo = async (part, key = 'Tab') => {
    await control.command('nativePress', ':focus', { key })
    await control.command('waitFor', `${task(part)}:focus`)
  }
  const tabToAndCopy = async (field, expected) => {
    const part = `copy-${field}`
    await tabTo(part)
    await control.command('nativePress', ':focus', { key: 'Enter' })
    await control.command(
      'waitFor',
      `${task(part)}:is([aria-label="已复制"],[aria-label="Copied"])`
    )
    assert.equal(await control.command('getClipboardText', ''), expected, `Full ${field} copy`)
  }

  // Enter the task by keyboard and let the preview open before traversing the row.
  await control.command('waitFor', task('mark'), { enabled: true })
  await control.command('nativePress', task('rename'), { key: 'Shift+Tab' })
  await control.command('waitFor', `${task('open')}:focus`)
  await control.command('waitFor', preview, { text: title, visible: true })
  assert.equal(await control.command('getElementCount', task('copy-project')), '0')
  for (const action of ['rename', 'mark', 'archive', 'copy-title']) await tabTo(action)
  await tabTo('archive', 'Shift+Tab')
  await tabToAndCopy('title', title)
  await tabToAndCopy('path', workspacePath)
  await tabTo('copy-device')
  await tabToAndCopy('device_id', workbench.currentRuntimeTask.deviceId)
  await control.command('nativePress', ':focus', { key: 'Tab' })
  await control.command('waitFor', preview, { visible: false })
}

export async function verifyProjectMenuPointerInput(control, projectId, timeoutMs) {
  const row = `[data-testid="project-row-${projectId}"]`
  const item = `[data-testid="edit-project-${projectId}"]`
  const dialog = '[data-testid="local-project-edit-dialog"]'

  await control.command('contextMenu', row)
  await control.command('waitFor', item, { timeoutMs })

  const point = await withProjectRenderer(async (client, target) => {
    const command = (method, params) => client({ action: 'command', target, method, params })
    const movePointer = (x, y) => command('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await movePointer(1, 1)
    const {
      result: {
        value: { x, y, hit, pointerEvents },
      },
    } = await command('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const option = document.querySelector(${JSON.stringify(item)})
        const bounds = option.getBoundingClientRect()
        const x = Math.floor(bounds.left + bounds.width / 2)
        const y = Math.floor(bounds.top + bounds.height / 2)
        return { x, y, hit: option.contains(document.elementFromPoint(x, y)),
          pointerEvents: getComputedStyle(option).pointerEvents }
      })()`,
    })
    assert.ok(
      hit,
      `Project menu item must receive pointer input outside the row (${pointerEvents})`
    )
    await movePointer(x, y)
    await control.command('waitFor', `${item}[data-highlighted]`, { timeoutMs })
    return { x, y }
  })

  await control.command('clickAt', 'body', { value: JSON.stringify(point) })
  await control.command('waitFor', dialog, { visible: true, timeoutMs })
  await control.command('click', '[data-testid="close-local-project-edit-dialog"]')
  await control.command('waitFor', dialog, { visible: false, timeoutMs })
}

export async function verifySidebarHoverLifecycle(control, projectId, uiTimeoutMs) {
  const row = `[data-testid="project-row-${projectId}"]`
  const card = `[data-testid="project-hover-card-${projectId}"]`
  const pin = `[data-testid="project-hover-pin-${projectId}"]`
  const outside = '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'

  await control.command('hover', row)
  await control.command('waitFor', card, { timeoutMs: uiTimeoutMs })
  console.info('[sidebar-hover] project details visible; handing pointer from row to popup')
  await control.command('pointerLeave', row, { target: card })
  await control.command('waitFor', card, { stableMs: 240, timeoutMs: uiTimeoutMs })
  console.info('[sidebar-hover] pointer handoff preserved popup; focusing popup action')

  // Retain action focus without activating pinning or the native window.
  // Native activation allows an unrelated window blur to hide the defect.
  await control.command('focus', pin)
  assert.equal(
    await control.command('getActiveElementTestId', 'body'),
    `project-hover-pin-${projectId}`
  )
  console.info('[sidebar-hover] popup action retains focus; moving outside')
  await control.command('pointerLeave', card, { target: outside })
  await control.command('waitFor', card, { visible: false, timeoutMs: uiTimeoutMs })
  console.info('[sidebar-hover] focused action did not retain the popup after pointer exit')

  // Reopening and explicit dismissal must still work after hover dismissal.
  await control.command('hover', row)
  await control.command('waitFor', card, { timeoutMs: uiTimeoutMs })
  await control.command('press', pin, { key: 'Escape' })
  await control.command('waitFor', card, { visible: false, timeoutMs: uiTimeoutMs })
  await control.command('hover', row)
  await control.command('waitFor', card, { timeoutMs: uiTimeoutMs })
  await control.command('pointerLeave', row, { target: outside })
  await control.command('waitFor', card, { visible: false, timeoutMs: uiTimeoutMs })
}
