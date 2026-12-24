import assert from 'node:assert/strict'

async function feedbackActions(control, primary) {
  const selector = ['back', primary]
    .map(action => `[data-testid="task-feedback-${action}-button"]`)
    .join(', ')
  const buttons = JSON.parse(await control.command('getElementMetrics', selector))
  assert.equal(buttons.length, 2)
  return buttons.map(({ left, top, width, height }) => [left, top, width, height])
}

export async function assertFeedbackModelSnapshot(control, identity, expectedModelName) {
  assert.equal(
    JSON.parse(
      await control.command('activateApplicationMenu', 'body', {
        value: JSON.stringify({ id: 'help.issues' }),
      })
    ),
    true,
    'The loaded feedback plugin must expose the native Help menu action'
  )
  await control.command('waitFor', '[data-testid="task-feedback-dialog-overlay"]', {
    visible: true,
  })
  await control.command('clickWhenEnabled', '[data-testid="task-feedback-close-button"]')
  await control.command('clickWhenEnabled', '[data-testid="topnav-feedback-button"]')
  try {
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-manual-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-note"]', { visible: true })
    await control.command('fill', '[data-testid="task-feedback-note"]', {
      value: `Inspect the saved and restored task model identities.\n/logs/${'a'.repeat(160)}.log`,
    })
    await control.command(
      'clickWhenEnabled',
      '[data-testid="task-feedback-group-full-task-checkbox"]'
    )
    const configureActions = await feedbackActions(control, 'export')
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-export-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-preview-list"]')
    await control.command('waitFor', '[data-testid="task-feedback-preview-category-screenshot"]', {
      timeoutMs: 2000,
    })
    await control.command(
      'waitFor',
      '[data-testid="task-feedback-destination"], [data-testid="task-feedback-channel-unavailable"]',
      { visible: true, timeoutMs: 12000 }
    )
    await control.command('waitFor', '[data-testid="task-feedback-confirm-button"]', {
      visible: true,
      timeoutMs: 2000,
    })
    const primary = Number(
      await control.command('getElementCount', '[data-testid="task-feedback-submit-button"]')
    )
      ? 'submit'
      : 'confirm'
    assert.equal(
      Number(await control.command('getElementCount', '[data-testid="task-feedback-destination"]')),
      primary === 'submit' ? 1 : 0,
      'Only a reviewed destination may offer online submission'
    )
    assert.deepEqual(
      await feedbackActions(control, primary),
      configureActions,
      'Back and the primary action must stay in place when preview opens'
    )
    await control.command(
      'clickWhenEnabled',
      '[data-testid="task-feedback-preview-category-report"]'
    )
    await control.command(
      'clickWhenEnabled',
      '[data-testid="task-feedback-preview-entry-report.md"]'
    )
    await control.command('waitFor', '[data-testid="task-feedback-preview-content"]', {
      visible: true,
      timeoutMs: 2000,
    })
    for (const id of ['task-feedback-preview-scroll', 'task-feedback-preview-content']) {
      const [box] = JSON.parse(await control.command('getElementMetrics', `[data-testid="${id}"]`))
      assert.ok(
        box.scrollWidth <= box.clientWidth + 1,
        `${id} must wrap long paths without scrolling sideways`
      )
    }
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-preview-category-task"]')
    await control.command(
      'clickWhenEnabled',
      '[data-testid="task-feedback-preview-entry-context/task.json"]'
    )
    await control.command('waitFor', '[data-testid="task-feedback-preview-content"]')
    assert.deepEqual(
      await feedbackActions(control, primary),
      configureActions,
      'Expanding the task context must not move the feedback actions'
    )
    const context = JSON.parse(
      await control.command('getText', '[data-testid="task-feedback-preview-content"]')
    )
    assert.equal(context.task.taskId, identity.taskId)
    assert.equal(typeof context.modelSelection?.scopeFingerprint, 'number')
    for (const source of ['configured', 'effective', 'selected']) {
      assert.equal(
        context.modelSelection[source]?.modelName,
        expectedModelName,
        `The feedback preview omitted the ${source} task model identity`
      )
      assert.equal(Object.hasOwn(context.modelSelection[source], 'options'), false)
    }
  } finally {
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-close-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-dialog-overlay"]', {
      visible: false,
    })
  }
}
