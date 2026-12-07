import assert from 'node:assert/strict'

export async function openIssueDisclosure(control, trigger, timeoutMs) {
  await control.command('waitFor', trigger, { visible: true, timeoutMs })
  if ((await control.command('getAttribute', trigger, { value: 'aria-expanded' })) !== 'true') {
    await control.command('clickWhenEnabled', trigger, { timeoutMs })
  }
  await control.command('waitFor', `${trigger}[aria-expanded="true"]`, { visible: true, timeoutMs })
}

export async function verifyIssueCreator(control, scope, expectedName, timeoutMs) {
  await openIssueDisclosure(control, scope('[data-testid="issue-more-properties"]'), timeoutMs)
  const creator = scope(
    '[data-testid="issue-primary-metadata"] [data-testid="cloud-todo-detail-creator"]'
  )
  await control.command('waitFor', creator, { visible: true, text: expectedName, timeoutMs })
  assert.equal(await control.command('getText', `${creator} .task-detail-rail-key`), '创建人')
  assert.equal(
    await control.command('getText', `${creator} .task-detail-rail-value-content`),
    expectedName
  )
}

export async function verifyIssueDetailPropertyUi(control, scope, timeoutMs) {
  const summary = scope('[data-testid="cloud-todo-state-summary"]')
  await control.command('waitFor', summary, { visible: true, timeoutMs })
  const { text: summaryText } = JSON.parse(await control.command('snapshot', summary))
  const propertyGrid = `${summary} [data-testid="issue-property-grid"]`
  const propertyLabels = `${propertyGrid} dt`
  const expectedLabels = ['状态', '负责人', '优先级', '时间范围']
  assert.equal(
    Number(await control.command('getElementCount', propertyLabels)),
    expectedLabels.length,
    'The Issue property grid must contain exactly the primary property labels'
  )
  assert.equal(
    await control.command('getText', propertyLabels),
    expectedLabels.join('\n'),
    'Each Issue property must have exactly one label in the property grid'
  )
  const priority = `${propertyGrid} [data-testid="cloud-todo-detail-priority"]`
  await control.command('waitFor', priority, { visible: true, timeoutMs })
  assert.equal(
    await control.command('getAttribute', priority, { value: 'aria-label' }),
    '优先级',
    'The priority control must be accessible without expanding secondary properties'
  )
  const metadata = scope('[data-testid="issue-primary-metadata"]')
  await control.command('waitFor', metadata, { visible: true, timeoutMs })
  const tag = `${metadata} [data-testid="issue-tags-trigger"]`
  await control.command('waitFor', tag, { visible: true, timeoutMs })
  assert.match(await control.command('getAttribute', tag, { value: 'aria-label' }), /^标签/)
  assert.equal(
    await control.command('getComputedStyleValue', tag, { value: 'min-height' }),
    await control.command('getComputedStyleValue', priority, { value: 'min-height' }),
    'Status and tag actions use the same compact property height'
  )
  await control.command('waitFor', `${metadata} [data-testid="issue-more-properties"]`, {
    visible: true,
    timeoutMs,
  })
  assert.doesNotMatch(
    summaryText,
    /可见范围/,
    'The secondary visibility control must not repeat its property label'
  )
  assert.equal(
    await control.command('getAttribute', scope('[data-testid="cloud-todo-detail-assignee"]'), {
      value: 'aria-label',
    }),
    '负责人',
    'The assignee icon control must remain accessible'
  )
  assert.equal(
    await control.command('getAttribute', scope('[data-testid="cloud-issue-security-level"]'), {
      value: 'aria-label',
    }),
    '任务可见范围',
    'The visibility icon control must remain accessible'
  )

  const status = scope('[data-testid="cloud-todo-detail-status"]')
  await control.command('hover', status, { visible: true })
  await control.command('waitFor', '[role="tooltip"]', {
    text: '表示 Issue 当前所处的处理阶段',
    timeoutMs,
  })
}

export async function verifyNewDiscussionComposerUi(control, scope, timeoutMs) {
  const placeholder = scope('[data-testid="task-comment-form"] .composer-prosemirror-placeholder')
  await control.command('waitFor', placeholder, {
    text: '发起新讨论…',
    timeoutMs,
  })
}

export async function verifyReplyComposerUi(control, scope, timeoutMs) {
  const reply = scope('[data-testid="issue-reply-composer"]')
  await control.command('waitFor', reply, {
    text: '继续此讨论',
    timeoutMs,
  })
  assert.doesNotMatch(
    await control.command('getText', reply),
    /将继续原执行任务/,
    'A plain discussion without an execution binding must not promise to resume a task'
  )
  const placeholder = `${reply} [data-testid="task-comment-form"] .composer-prosemirror-placeholder`
  await control.command('waitFor', placeholder, {
    text: '回复此讨论…',
    timeoutMs,
  })
}
