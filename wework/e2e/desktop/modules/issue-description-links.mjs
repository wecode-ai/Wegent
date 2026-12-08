import assert from 'node:assert/strict'
import { until } from './plugin-regression-fixture.mjs'

/**
 * Verify entering edit mode on a read-first Issue with two description links
 * stays interactive, hands off hover between links without mutating ProseMirror
 * anchors, and persists edits to the second link while preserving the first.
 */
export async function verifyIssueDescriptionMultiLinkEditing(
  control,
  { request, project, originalIssue, scoped, timeoutMs }
) {
  const firstUrl = 'https://example.com/issue-link-first'
  const secondUrl = 'https://example.com/issue-link-second'
  const updatedSecondUrl = 'https://example.com/issue-link-second-updated'
  const linkIssue = await request(`/api/v1/cloud-projects/${project.id}/loop-items`, {
    method: 'POST',
    body: JSON.stringify({
      title: `多链接描述编辑验收-${process.pid}`,
      description: [
        '证据链接',
        '',
        `- [第一条证据链接](${firstUrl})`,
        `- [第二条证据链接](${secondUrl})`,
        '',
        '请核对以上两条链接',
      ].join('\n'),
      notify_assignee: false,
    }),
  })

  const openLinkIssue = async () => {
    await control.command('openWeworkScheme', 'body', {
      value: `wework://boards/${project.id}/issues/${linkIssue.id}`,
    })
    await control.command(
      'waitFor',
      scoped(`[data-testid="cloud-task-activity-${linkIssue.id}"]`),
      { visible: true, timeoutMs }
    )
  }

  const description = scoped('[data-testid="cloud-todo-detail-description"]')
  const firstLink = `${description} a[data-inline-content-type="link"][href="${firstUrl}"]`
  const secondLink = `${description} a[data-inline-content-type="link"][href="${secondUrl}"]`
  const updatedSecondLink = `${description} a[data-inline-content-type="link"][href="${updatedSecondUrl}"]`
  const mutatedAnchors = `${description} a[data-closed], ${description} a[data-open], ${description} a[style]`
  const editDescription = scoped('[data-testid="issue-description-edit"]')
  const saveButton = scoped('[data-testid="cloud-todo-save"]')
  const toolbar = scoped(
    '[data-testid="cloud-todo-detail"] [data-testid="task-description-link-toolbar"]'
  )
  const editLinkButton = `${toolbar} [data-testid="task-description-format-编辑"]`
  const urlInput = scoped('[data-testid="cloud-todo-detail"] input[name="url"]')

  try {
    await openLinkIssue()
    await control.command('waitFor', firstLink, { visible: true, timeoutMs })
    await control.command('waitFor', secondLink, { visible: true, timeoutMs })

    // Enter edit mode from read-first state; previously froze with >=2 links.
    await control.command('scrollIntoViewAsUser', editDescription)
    await control.command('click', editDescription)
    await control.command('waitFor', `${description}[contenteditable="true"]`, {
      visible: true,
      timeoutMs,
    })
    await control.command('waitFor', firstLink, { visible: true, timeoutMs })
    await control.command('waitFor', secondLink, { visible: true, timeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', mutatedAnchors)),
      0,
      'Entering edit mode must not write SDK or anchor attributes onto ProseMirror <a> nodes'
    )

    // Hover the first link, then hand off directly to the second link.
    await control.command('hover', firstLink)
    await control.command('waitFor', toolbar, { visible: true, timeoutMs })
    await control.command('pointerLeave', firstLink, { target: secondLink })
    await control.command('waitFor', editLinkButton, { visible: true, timeoutMs })
    await control.command('click', editLinkButton)
    await control.command('waitFor', urlInput, { visible: true, timeoutMs })
    assert.equal(
      await control.command('getValue', urlInput),
      secondUrl,
      'Hover handoff to the second link did not switch the link toolbar target'
    )
    assert.equal(
      Number(await control.command('getElementCount', mutatedAnchors)),
      0,
      'Hovering and handing off links must not write SDK or anchor attributes onto <a> nodes'
    )

    // Update the second link URL through the toolbar and save the Issue description.
    await control.command('fill', urlInput, { value: updatedSecondUrl })
    await control.command('press', urlInput, { key: 'Enter' })
    await control.command('waitFor', toolbar, { visible: false, timeoutMs })
    await control.command('waitFor', updatedSecondLink, { visible: true, timeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', firstLink)),
      1,
      'Updating the second link unexpectedly changed the first link'
    )
    assert.equal(
      Number(await control.command('getElementCount', secondLink)),
      0,
      'The old second link URL remained after editing'
    )

    await control.command('clickWhenEnabled', saveButton, { timeoutMs })
    await control.command('waitFor', saveButton, { visible: false, timeoutMs })
    await until(
      async () => (await request(`/api/v1/loop-items/${linkIssue.id}`)).description ?? '',
      saved =>
        saved.includes(firstUrl) &&
        saved.includes(updatedSecondUrl) &&
        !saved.includes(`(${secondUrl})`),
      'The persisted Issue description did not retain the first link and updated second link',
      timeoutMs
    )

    // Close and reopen the Issue detail to verify persisted link rendering.
    await control.command('click', scoped('[data-testid="cloud-todo-detail-close"]'))
    await control.command('waitFor', scoped('[data-testid="collaboration-issue-detail"]'), {
      visible: false,
      timeoutMs,
    })
    await openLinkIssue()
    await control.command('waitFor', firstLink, { visible: true, timeoutMs })
    await control.command('waitFor', updatedSecondLink, { visible: true, timeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', firstLink)),
      1,
      'Reopening the Issue detail lost the original first link'
    )
    assert.equal(
      Number(await control.command('getElementCount', updatedSecondLink)),
      1,
      'Reopening the Issue detail did not render the updated second link'
    )
    assert.equal(
      Number(await control.command('getElementCount', secondLink)),
      0,
      'Reopening the Issue detail restored the stale second link URL'
    )
  } finally {
    try {
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/${project.id}/issues/${originalIssue.id}`,
      })
      await control.command(
        'waitFor',
        scoped(`[data-testid="cloud-task-activity-${originalIssue.id}"]`),
        { timeoutMs }
      )
    } finally {
      const latest = await request(`/api/v1/loop-items/${linkIssue.id}`)
      await request(`/api/v1/loop-items/${linkIssue.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ version: latest.version, status: 'completed' }),
      })
      await request(`/api/v1/loop-items/${linkIssue.id}`, { method: 'DELETE' })
    }
  }
}
