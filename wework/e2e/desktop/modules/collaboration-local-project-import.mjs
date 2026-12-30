import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runChecked } from './shared.mjs'
import {
  createLocalCollaborationProject,
  inCollaborationSidebar,
  reloadMainWindow,
  expandCollaborationSpaces,
  revealCollaborationSidebarElement,
  importLegacyCollaborationProject,
  openDirectProjectCreation,
} from './workspace-flows.mjs'

export async function verifyCollaborationLocalProjectImport(
  control,
  { cloudProjectId, cloudWorkspaceId, executorHome, scoped, workbenchReadyTimeoutMs }
) {
  const key = 'issue-home-local-project-e2e'
  const path = join(executorHome, 'issue-home-project')
  const repositoryUrl = 'https://github.com/wecode-ai/issue-home-project.git'
  await mkdir(path, { recursive: true })
  await runChecked('git', ['init', '-b', 'main'], { cwd: path })
  await writeFile(join(path, 'README.md'), '# Issue home project\n')
  await runChecked('git', ['config', 'user.name', 'Wework E2E'], { cwd: path })
  await runChecked('git', ['config', 'user.email', 'wework-e2e@example.com'], { cwd: path })
  await runChecked('git', ['add', 'README.md'], { cwd: path })
  await runChecked('git', ['commit', '-m', 'Initial commit'], { cwd: path })
  await runChecked('git', ['remote', 'add', 'origin', repositoryUrl], { cwd: path })
  const projectId = `local-code-${createHash('sha256').update(key).digest('hex')}`
  const projectName = '已有本地协作项目'
  const importedProjectName = '另一个已有本地协作项目'
  await control.command('seedLocalProject', 'body', {
    value: JSON.stringify({ projectKey: key, name: projectName, path }),
  })
  assert.equal(
    JSON.parse(await control.command('readLocalProject', 'body', { value: projectId })),
    null,
    'Listing collaboration projects must not import a new code project'
  )
  const localProject = await importLegacyCollaborationProject(control, key, projectName, path)
  assert.equal(localProject.id, projectId)
  assert.deepEqual(
    localProject.metadata.execution_environment,
    {
      repositories: [
        {
          name: 'issue-home-project',
          path: 'issue-home-project',
          primary: true,
          ref: 'main',
          url: repositoryUrl,
        },
      ],
      setup_steps: [],
    },
    'The generated collaboration Project did not inherit the current Git repository'
  )
  const worktreePreflight = JSON.parse(
    await control.command('preflightLocalWorktree', 'body', {
      value: JSON.stringify({ sourcePath: path, ref: 'main' }),
    })
  )
  assert.equal(worktreePreflight.supported, true, 'The executor does not support worktrees')
  assert.equal(worktreePreflight.gitRepository, true, 'The imported project is not Git-backed')
  assert.equal(worktreePreflight.refValid, true, 'The imported project branch is not usable')
  assert.equal(
    worktreePreflight.gitCommonDirWritable,
    true,
    'The imported project cannot create worktrees'
  )
  await control.command('archiveLocalProject', 'body', {
    value: JSON.stringify({ projectKey: key }),
  })
  const row = inCollaborationSidebar(`[data-testid="collaboration-workspace-project-${projectId}"]`)
  const pinnedProjects = '[data-testid="collaboration-pinned-projects"]'
  const projectTree = '[data-testid="collaboration-project-tree"]'
  const pinProject = async (id, pinned) => {
    const rowSelector = inCollaborationSidebar(
      `${pinned ? projectTree : pinnedProjects} [data-testid="collaboration-workspace-project-${id}"]`
    )
    await revealCollaborationSidebarElement(control, rowSelector)
    await control.command('hover', rowSelector)
    await control.command(
      'clickWhenEnabled',
      inCollaborationSidebar(`[data-testid="collaboration-project-menu-${id}"]`)
    )
    await control.command('clickWhenEnabled', `[data-testid="collaboration-project-pin-${id}"]`)
    const destination = inCollaborationSidebar(
      `${pinned ? pinnedProjects : projectTree} [data-testid="collaboration-workspace-project-${id}"]`
    )
    await control.command('waitFor', destination)
    assert.equal(
      Number(await control.command('getElementCount', rowSelector)),
      0,
      `Project ${id} must appear only in its new sidebar section`
    )
  }
  for (let pass = 0; pass < 2; pass += 1) {
    await reloadMainWindow(control, 'The imported local project renderer did not reconnect')
    await control.command('waitFor', '[data-testid="workspace-tab-select-fixed-board"]', {
      timeoutMs: workbenchReadyTimeoutMs,
    })
    await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
    const personalGroup = inCollaborationSidebar('.collaboration-workspace-group:first-of-type')
    const personalActions = personalGroup + ' .collaboration-workspace-action-trigger'
    const cloudWorkspace = inCollaborationSidebar(
      `[data-testid="collaboration-workspace-${cloudWorkspaceId}"]`
    )
    const cloudProject = inCollaborationSidebar(
      `[data-testid="collaboration-workspace-project-${cloudProjectId}"]`
    )
    await expandCollaborationSpaces(control, scoped('').trim())
    await revealCollaborationSidebarElement(control, personalActions)
    await revealCollaborationSidebarElement(control, cloudWorkspace)
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          scoped(
            '[data-testid="collaboration-domain-local"], [data-testid="collaboration-domain-cloud"]'
          )
        )
      ),
      0,
      'The unified board still exposed local/cloud mode selectors'
    )
    assert.ok(
      await control.command('getAttribute', personalActions, { value: 'aria-label' }),
      'The personal group management action must remain available on the unified board'
    )

    assert.ok(
      (await control.command('getText', cloudWorkspace)).trim(),
      'The cloud Workspace name must remain visible on the unified board'
    )
    await control.command('waitFor', cloudProject)

    const [sidebarMetrics] = JSON.parse(
      await control.command(
        'getElementMetrics',
        scoped('[data-testid="collaboration-platform-sidebar"]')
      )
    )
    assert.ok(
      sidebarMetrics.scrollWidth <= sidebarMetrics.clientWidth + 1,
      `The Collaboration sidebar overflowed horizontally: ${sidebarMetrics.scrollWidth}px > ${sidebarMetrics.clientWidth}px`
    )
    if (pass === 0) {
      assert.equal(
        Number(await control.command('getElementCount', row)),
        0,
        'An archived Task project must remain absent before explicit import'
      )
      await control.command('click', personalGroup + ' .collaboration-workspace-identity')
      await openDirectProjectCreation(control, scoped('').trim())
      await control.command('waitFor', '[data-testid="collaboration-project-workspace-select"]', {
        visible: true,
        timeoutMs: 5000,
      })
      for (const id of [
        'collaboration-workspace-project-open-existing',
        'collaboration-workspace-project-import-folder',
      ]) {
        assert.equal(
          Number(await control.command('getElementCount', '[data-testid="' + id + '"]')),
          0
        )
      }
      await control.command('click', '[data-testid="collaboration-project-create-close"]')
      const restored = await importLegacyCollaborationProject(control, key, projectName, path)
      assert.equal(restored.id, projectId)
      await createLocalCollaborationProject(control, scoped('').trim(), importedProjectName)
      await control.command('waitFor', row, {
        text: projectName,
        timeoutMs: workbenchReadyTimeoutMs,
      })
    } else {
      await control.command('waitFor', row, { text: projectName })
    }
    assert.equal(
      Number(await control.command('getElementCount', row)),
      1,
      'Reload must not duplicate imported Task projects'
    )
    assert.equal(
      Number(await control.command('getElementCount', `${row} svg:not(.stand-in-icon)`)),
      0
    )
    const projectRows = inCollaborationSidebar('[data-testid^="collaboration-workspace-project-"]')
    await control.command('waitFor', projectRows, {
      text: importedProjectName,
      timeoutMs: workbenchReadyTimeoutMs,
    })
    await control.command('clickWhenEnabled', row)
    await control.command('waitFor', scoped('[data-testid="cloud-project-header-title"]'), {
      text: projectName,
    })
    await control.command('clickWhenEnabled', scoped('[data-testid="project-space-chat-open"]'))
    await control.command('waitFor', scoped('[data-testid="project-space-chat-sidebar"]'), {
      text: projectName,
    })
    assert.equal(
      Number(await control.command('getElementCount', scoped('.collaboration-loading'))),
      0,
      'Opening the local project conversation must not restart global Collaboration loading'
    )
    assert.equal(
      Number(await control.command('getElementCount', scoped('[role="alert"]'))),
      0,
      'Opening the local project conversation must not report a cloud member or Issue loading error'
    )
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          scoped('[data-testid="collaboration-issue-project-trigger"]')
        )
      ),
      0,
      'The project conversation action must not open the Issue creation form'
    )
    await control.command('waitFor', cloudWorkspace)
    await control.command('waitFor', cloudProject)
    if (pass === 0) {
      await pinProject(cloudProjectId, true)
      await pinProject(projectId, true)
    } else {
      await pinProject(projectId, false)
      await pinProject(cloudProjectId, false)
      assert.equal(
        Number(await control.command('getElementCount', inCollaborationSidebar(pinnedProjects))),
        0,
        'Removing the final pin must hide the pinned section'
      )
    }
  }
  await verifyPersonalWorkspaceGroup(control, projectId)
}

async function verifyPersonalWorkspaceGroup(control, id) {
  const project = '[data-testid="collaboration-workspace-project-' + id + '"]'
  const original = inCollaborationSidebar('[data-testid="collaboration-project-tree"] ' + project)
  const custom = inCollaborationSidebar('[data-testid^="workspace-section-category:"] ' + project)
  const row = inCollaborationSidebar('.collaboration-workspace-group:has(' + project + ')')
  const click = testId =>
    control.command('clickWhenEnabled', '[data-testid="' + testId + '"]', { timeoutMs: 5000 })
  const heading = row + ' .collaboration-workspace-identity'
  await revealCollaborationSidebarElement(control, heading)
  await control.command('hover', heading)
  await control.command('clickWhenEnabled', row + ' .collaboration-workspace-action-trigger')
  await click('workspace-move')
  await click('workspace-create-and-move')
  await control.command('fill', '[data-testid="workspace-group-name"]', { value: 'Personal ' + id })
  await click('workspace-group-save')
  await control.command('waitFor', custom, { timeoutMs: 5000 })
  assert.equal(Number(await control.command('getElementCount', original)), 0)
  const menu = inCollaborationSidebar('[data-testid^="workspace-group-menu-category:"]')
  await revealCollaborationSidebarElement(control, menu)
  await control.command('clickWhenEnabled', menu)
  await click('workspace-group-remove')
  await click('workspace-group-delete-confirm')
  await control.command('waitFor', original, { timeoutMs: 5000 })
  assert.equal(Number(await control.command('getElementCount', inCollaborationSidebar(project))), 1)
}
