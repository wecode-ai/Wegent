import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { verifySplitFrame } from './layout-metrics.mjs'
import { until } from './plugin-regression-fixture.mjs'

export async function verifyInputLayout(control, page, titlebar) {
  const sidebar = `${page} [data-testid="interactions-sidebar-frame"]`
  const frame = `${page} [data-testid="interactions-workbench-frame"]`
  const handle = `${sidebar} [data-testid="interactions-sidebar-resize-handle"]`
  const refresh = `${sidebar} [data-testid="interactions-refresh"]`
  const bounds = async selector =>
    JSON.parse(await control.command('getElementMetrics', selector))[0]
  const width = async () =>
    Number(await control.command('getAttribute', handle, { value: 'aria-valuenow' }))
  const waitForWidth = expected =>
    until(
      () => bounds(sidebar),
      value => Math.abs(value.width - expected) <= 1,
      `The pending list must have width ${expected}px`,
      3000
    )
  const verifyAlignment = async () => {
    const side = await bounds(sidebar)
    const detail = await bounds(frame)
    await control.command('waitFor', `${refresh}:enabled`, { visible: true })
    const ids = ['interactions-current', 'interactions-history', 'interactions-refresh']
    const row = JSON.parse(
      await control.command(
        'getElementMetrics',
        ids.map(id => `${sidebar} [data-testid="${id}"]`).join(', '),
        { value: JSON.stringify({ attributeNames: ['data-testid'] }) }
      )
    )
    assert.deepEqual(
      row.map(item => item.attributes['data-testid']),
      ids,
      'Expected both queue tabs and a single refresh action'
    )
    const [current, history, refreshBounds] = row
    assert.ok(
      row.every(
        item =>
          item.hitTestVisible &&
          Math.abs(item.top + item.bottom - current.top - current.bottom) <= 2
      ) &&
        current.right <= history.left &&
        history.right <= refreshBounds.left,
      'The queue tabs and refresh must share one unobstructed row'
    )
    assert.ok(Math.abs(detail.left - side.right) <= 1, 'The detail must follow the list edge')
    assert.ok(
      refreshBounds.width > 0 && refreshBounds.right < side.right,
      'Refresh must fit inside the list'
    )
  }
  await control.command('waitFor', handle, { visible: true, timeoutMs: 3000 })
  await verifySplitFrame(control, frame)
  assert.equal(await control.command('getAttribute', handle, { value: 'role' }), 'separator')
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        `${sidebar} :is(.interaction-queue > header, [data-testid="interactions-return"])`
      )
    ),
    0,
    'The unified queue must not add a separate header or return row'
  )
  await verifyAlignment()
  const initial = await width()
  const maximum = Number(await control.command('getAttribute', handle, { value: 'aria-valuemax' }))
  const grow = initial + 16 <= maximum
  const resized = initial + (grow ? 16 : -16)
  const handleBounds = await bounds(handle)
  const startX = Math.floor(handleBounds.left + handleBounds.width / 2)
  await control.command('dragBy', handle, {
    value: JSON.stringify({ x: resized - startX, y: 0 }),
  })
  await waitForWidth(resized)
  await verifyAlignment()
  const title = `${sidebar} [data-testid="interaction-list-title"]`
  const lineHeight = parseFloat(
    await control.command('getComputedStyleValue', title, { value: 'line-height' })
  )
  const titleBounds = await bounds(title)
  assert.ok(
    titleBounds.height > 0 && titleBounds.height <= lineHeight + 1,
    'The queue title must stay on one line beside the timestamp after resizing'
  )
  await control.command('nativePress', handle, { key: grow ? 'ArrowLeft' : 'ArrowRight' })
  await waitForWidth(initial)
  await control.command('nativePress', handle, {
    key: process.platform === 'win32' ? 'Control+B' : 'Meta+B',
  })
  await waitForWidth(0)
  await control.command('clickWhenEnabled', `${titlebar} [data-testid="expand-sidebar-button"]`, {
    timeoutMs: 3000,
  })
  await waitForWidth(initial)
  await verifyAlignment()
}

export async function verifyNarrowLayout(
  control,
  { page, input, submit, issue, focusDiagnostics, resultDir, captureScreenshot }
) {
  const [entity] = JSON.parse(
    await control.command(
      'getElementMetrics',
      `${page} [data-testid="interaction-entity-container"]`
    )
  )
  const questionRegion = `${page} [data-testid="interaction-question-heading"]`
  assert.ok(
    (await control.command('getText', questionRegion)).trim(),
    'The selected item must have a readable detail title'
  )
  const narrowElements = {}
  if (issue) {
    // The question owns the visible submit action. Its presence moves the
    // separate discussion composer into document flow until the reader scrolls.
    const answer = `${page} [data-testid="issue-human-requests"] [data-testid="request-user-input-submit-button"]`
    await control.command('waitFor', answer, { timeoutMs: 3000 })
    await control.command('scrollIntoViewAsUser', answer)
    const discussion = `${page} .task-detail-comment-bar[data-human-request-visible="true"]`
    await control.command('waitFor', discussion, { timeoutMs: 3000 })
    assert.equal(
      await control.command('getComputedStyleValue', discussion, { value: 'position' }),
      'static'
    )
    const buttons = JSON.parse(await control.command('getElementMetrics', answer))
    assert.equal(buttons.length, 1, 'The Issue must have one question submit action')
    const [button] = buttons
    assert.ok(
      button.hitTestVisible &&
        button.visibleIntersection?.width >= button.width - 1 &&
        button.visibleIntersection?.height >= button.height - 1,
      'The question submit action must be fully visible above the discussion'
    )
    narrowElements.questionSubmit = buttons
    await captureScreenshot(control, '05b-issue-question-narrow.png')
    await control.command('scrollIntoViewAsUser', submit)
    await control.command('waitFor', submit, { visible: true, timeoutMs: 3000 })
  }
  for (const [name, selector] of Object.entries({ questionRegion, input, submit })) {
    narrowElements[name] = JSON.parse(await control.command('getElementMetrics', selector))
  }
  focusDiagnostics.narrowLayout = {
    viewport: {
      width: entity.viewportWidth,
      height: entity.viewportHeight,
      devicePixelRatio: entity.devicePixelRatio,
    },
    entity,
    questionRegionKind: 'original-notification-question',
    ...narrowElements,
  }
  await writeFile(
    join(resultDir, 'narrow-layout-metrics.json'),
    JSON.stringify(focusDiagnostics.narrowLayout, null, 2)
  )
  assert.ok(
    entity.scrollWidth <= entity.clientWidth + 1,
    'The original entity must fit its narrow container'
  )
  await captureScreenshot(control, '05b-entity-narrow.png')
  assert.equal(entity.viewportWidth, 480, 'The actual narrow content width must be 480')
  assert.equal(entity.viewportHeight, 760, 'The actual narrow content height must be 760')
  assert.equal(
    narrowElements.questionRegion.length,
    1,
    'The selected question must have one detail heading'
  )
  const [questionBounds] = narrowElements.questionRegion
  assert.ok(
    questionBounds.width > 0 &&
      questionBounds.height > 0 &&
      questionBounds.left >= 0 &&
      questionBounds.top >= 0 &&
      questionBounds.right <= entity.viewportWidth &&
      questionBounds.bottom <= entity.viewportHeight &&
      questionBounds.scrollWidth <= questionBounds.clientWidth + 1,
    'The detail title must be readable inside the narrow viewport'
  )
  assert.equal(narrowElements.submit.length, 1, 'The pending entity must have one submit')
  const [submitBounds] = narrowElements.submit
  assert.ok(
    submitBounds.hitTestVisible &&
      submitBounds.width > 0 &&
      submitBounds.height > 0 &&
      submitBounds.left >= 0 &&
      submitBounds.top >= 0 &&
      submitBounds.right <= entity.viewportWidth &&
      submitBounds.bottom <= entity.viewportHeight,
    'The narrow submit button must fit completely inside the actual content viewport'
  )
}
