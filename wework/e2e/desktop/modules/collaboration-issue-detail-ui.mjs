import assert from 'node:assert/strict'
import { openIssueSection } from './issue-linked-tasks.mjs'

export async function verifyIssueCreator(control, scope, expectedName, timeoutMs) {
  const properties = scope('[data-testid="cloud-todo-more-properties"]')
  await openIssueSection(control, properties)
  const creator = scope(
    '[data-testid="cloud-todo-current-assignment"] [data-testid="cloud-todo-detail-creator"]'
  )
  await control.command('waitFor', creator, { visible: true, text: expectedName, timeoutMs })
  assert.equal(await control.command('getText', `${creator} .task-detail-rail-key`), '创建人')
  assert.equal(
    await control.command('getText', `${creator} .task-detail-rail-value-content`),
    expectedName
  )
  await control.command('clickWhenEnabled', properties, { timeoutMs })
}

export async function verifyIssueDetailPropertyUi(control, scope, timeoutMs) {
  const summary = scope('[data-testid="cloud-todo-state-summary"]')
  await control.command('waitFor', summary, { visible: true, timeoutMs })
  const { text: summaryText } = JSON.parse(await control.command('snapshot', summary))
  const propertyGrid = `${summary} [data-testid="issue-property-grid"]`
  const propertyLabels = `${propertyGrid} dt`
  const expectedLabels = ['事项状态', '优先级', '负责人', '时间范围', '里程碑']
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
  await control.command('waitFor', metadata, { timeoutMs })
  const metadataText = await control.command('getText', metadata)
  assert.match(metadataText, /标签/)
  assert.match(metadataText, /参与者/)
  assert.equal(
    await control.command('getComputedStyleValue', `${metadata} .task-detail-rail-prop`, {
      value: 'min-height',
    }),
    (
      await control.command('getComputedStyleValue', summary, {
        value: '--issue-metadata-height',
      })
    ).trim(),
    'The participant row must use the shared metadata height'
  )
  assert.equal(
    await control.command('getComputedStyleValue', `${metadata} .task-detail-rail-key`, {
      value: 'font-weight',
    }),
    await control.command('getComputedStyleValue', propertyLabels, { value: 'font-weight' }),
    'Primary metadata labels must share the property label weight'
  )
  await control.command('waitFor', `${metadata} [data-testid="cloud-todo-collaborators"]`, {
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
    text: '修改状态',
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

function cssAlpha(value) {
  const color = String(value).trim()
  if (color === 'transparent' || color === '') return 0
  const slashAlpha = color.match(/\/\s*([\d.]+)(%?)\s*\)/)
  if (slashAlpha) {
    return slashAlpha[2] === '%' ? Number(slashAlpha[1]) / 100 : Number(slashAlpha[1])
  }
  const channels = color
    .match(/^rgba?\((.*)\)$/)?.[1]
    .split(/[,\s]+/)
    .filter(Boolean)
  if (channels?.length === 4) {
    const alpha = channels[3]
    return Number(alpha.replace('%', '')) / (alpha.endsWith('%') ? 100 : 1)
  }
  return 1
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
  const replyContext = `${reply} .task-detail-comment-reply-context`
  await control.command('waitFor', replyContext, { visible: true, timeoutMs })
  const replyBackground = await control.command('getComputedStyleValue', replyContext, {
    value: 'background-color',
  })
  assert.equal(
    cssAlpha(replyBackground),
    1,
    `The reply context must paint an opaque surface over scrolled messages: ${replyBackground}`
  )
  const commentBar = scope('.task-detail-comment-bar')
  const barBackground = await control.command('getComputedStyleValue', commentBar, {
    value: 'background-color',
  })
  assert.equal(
    cssAlpha(barBackground),
    1,
    `The sticky comment bar must paint an opaque surface over scrolled messages: ${barBackground}`
  )
  assert.equal(
    (await control.command('getComputedStyleValue', commentBar, { value: 'position' })).trim(),
    'sticky',
    'The comment bar must remain sticky so the reply context overlays scrolled messages'
  )
  assert.ok(
    Number.parseInt(
      await control.command('getComputedStyleValue', commentBar, { value: 'z-index' }),
      10
    ) > 0,
    'The sticky comment bar must stack above scrolled message content'
  )
}
