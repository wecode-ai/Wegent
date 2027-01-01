import assert from 'node:assert/strict'

const TAB =
  '[data-workspace-tab-content][aria-hidden="false"] [data-testid="workspace-tab-select-pending-interactions"]'

export async function verifyPendingInteractionsTab(
  control,
  expectedQuestionCount,
  {
    openFromMenu = false,
    requireProjectCountKnown = false,
    expectedProjectCount,
    expectedUnreadCount,
    timeoutMs,
  } = {}
) {
  assert.ok(Number.isInteger(expectedQuestionCount) && expectedQuestionCount >= 0)
  const questions = `${TAB}[data-pending-question-count="${expectedQuestionCount}"]`
  let readyTab = `${questions}:not([data-project-count-state="loading"])`
  if (expectedProjectCount !== undefined) {
    assert.ok(Number.isInteger(expectedProjectCount) && expectedProjectCount >= 0)
    readyTab = `${questions}[data-project-count-state="known"][data-project-pending-count="${expectedProjectCount}"]`
  } else if (requireProjectCountKnown) readyTab = `${questions}[data-project-count-state="known"]`
  const counter = '[data-testid="workspace-tab-pending-count-pending-interactions"]'
  const metrics = JSON.parse(
    await control.command('getElementMetrics', `${readyTab}, ${readyTab} ${counter}`, {
      text: '待办',
      timeoutMs,
      value: JSON.stringify({
        includeText: true,
        waitForMatch: true,
        attributeNames: [
          'data-tooltip-label',
          'data-pending-question-count',
          'data-project-pending-count',
          'data-project-count-state',
        ],
      }),
    })
  )
  const tabs = metrics.filter(item => item.testId === 'workspace-tab-select-pending-interactions')
  assert.equal(tabs.length, 1)
  const tab = tabs[0]
  const state = tab.attributes['data-project-count-state']
  assert.ok(['unknown', 'known', 'unsupported'].includes(state))
  assert.equal(tab.attributes['data-pending-question-count'], String(expectedQuestionCount))
  if (expectedProjectCount !== undefined) {
    assert.equal(state, 'known')
    assert.equal(tab.attributes['data-project-pending-count'], String(expectedProjectCount))
  }
  let total = null
  if (state === 'known' || state === 'unsupported') {
    const projectCount = tab.attributes['data-project-pending-count']
    assert.match(projectCount, /^\d+$/)
    assert.ok(Number.isSafeInteger(Number(projectCount)))
    if (state === 'unsupported') assert.equal(Number(projectCount), 0)
    total = expectedQuestionCount + Number(projectCount)
  }
  const unread = expectedUnreadCount ?? total
  const title = unread ? `待你处理（${unread}）` : '待你处理'
  const counters = metrics.filter(
    item => item.testId === 'workspace-tab-pending-count-pending-interactions'
  )
  if (unread === null || unread === 0) {
    assert.equal(counters.length, 0)
    assert.equal(tab.text, '待办')
  } else {
    assert.equal(counters.length, 1)
    const counterMetrics = counters[0]
    assert.equal(counterMetrics.visible, true)
    assert.equal(counterMetrics.text, String(unread))
    assert.ok(
      counterMetrics.width > 0 && counterMetrics.scrollWidth <= counterMetrics.clientWidth + 1,
      'The pending count must be visible without truncation'
    )
    assert.ok(
      counterMetrics.left >= tab.left && counterMetrics.right <= tab.right,
      'The pending count must fit inside its tab'
    )
  }
  assert.equal(tab.attributes['data-tooltip-label'], title)
  assert.equal(Number(await control.command('getElementCount', TAB)), 1)
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        '[data-testid="workspace-tab-close-pending-interactions"]'
      )
    ),
    0,
    'The default pending-interactions tab must remain fixed'
  )
  if (openFromMenu) await openInteractionInbox(control)
}

// History checks start a fresh visit after the original workspace has settled.
export async function reopenClearedInbox(control) {
  await control.command(
    'waitFor',
    TAB + '[aria-selected="false"][data-pending-question-count="0"]',
    {
      visible: true,
      timeoutMs: 10000,
    }
  )
  await openInteractionInbox(control, { showPending: true })
}
export async function openInteractionInbox(control, { showPending = false } = {}) {
  await control.command('click', '[data-testid="workspace-tab-add"]')
  await control.command('waitFor', '[data-testid="workspace-tab-add-pending-interactions"]', {
    text: '待你处理',
  })
  await control.command('click', '[data-testid="workspace-tab-add-pending-interactions"]')
  await control.command('waitFor', TAB + '[aria-selected="true"]', { visible: true })
  if (showPending) {
    // The last section can be retained or reset by a deep link. Choose by label.
    await control.command(
      'clickElementWithText',
      '[data-workspace-tab-content][aria-hidden="false"] :is([data-testid="interactions-current"], [data-testid="interactions-history"])',
      { text: '待处理', visible: true }
    )
  }
  assert.equal(await control.command('getAttribute', TAB, { value: 'aria-selected' }), 'true')
  assert.equal(Number(await control.command('getElementCount', TAB)), 1)
  assert.equal(
    Number(await control.command('getElementCount', '[data-testid="workspace-tab-add-menu"]')),
    0
  )
}

export async function readPendingProjectCount(control) {
  const count = `${TAB}[data-project-pending-count]`
  await control.command('waitFor', count, { visible: true })
  const value = await control.command('getAttribute', count, {
    value: 'data-project-pending-count',
  })
  assert.match(value, /^\d+$/)
  const projectCount = Number(value)
  assert.ok(Number.isSafeInteger(projectCount))
  return projectCount
}

export async function verifyNoPendingQuestionsOnPage(control, projectCount) {
  await verifyPendingInteractionsTab(control, 0)
  await control.command('clickWhenEnabled', TAB)
  const page = '[data-testid="runtime-interactions-page"]'
  const count = `${page} [data-testid="interactions-pending-count"]`
  const expected = String(projectCount)
  await control.command('waitFor', count, { text: expected, visible: true })
  assert.equal(await control.command('getText', count), expected)
  for (const selector of [
    '[data-testid="interaction-list-item"]:not([data-project-issue="true"])',
    '[data-testid="request-user-input-card"]',
  ]) {
    assert.equal(
      Number(await control.command('getElementCount', `${page} ${selector}`)),
      0,
      'Reopening pending work must not restore an answered question'
    )
  }
}
