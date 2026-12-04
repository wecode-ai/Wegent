import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { access, open, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  archivedCleanupModel,
  archivedDeleteButton,
  localArchivedCleanupOwner,
  removeArchivedTask,
  startArchivedCleanupTask,
} from '../modules/archived-cleanup-owner.mjs'

const ANSWER = 'ARCHIVED_WORKTREE_CLEANUP_READY'

export async function rewriteGitMarker(path, content) {
  // Git hides .git on Windows, where opening an existing hidden file with 'w' fails.
  const file = await open(path, 'r+')
  try {
    await file.truncate(0)
    await file.writeFile(content)
  } finally {
    await file.close()
  }
}

async function startWorktreeTask(options) {
  const { control, owner } = options
  const selected = await startArchivedCleanupTask({
    ...options,
    answer: ANSWER,
    async prepare() {
      await control.command('click', '[data-testid="execution-mode-button"]')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="execution-mode-git-worktree-button"]'
      )
    },
  })
  const ownedTask = await owner.readTask(selected.taskId)
  assert.equal(
    typeof ownedTask?.workspacePath,
    'string',
    'The owning executor must expose the prepared worktree path'
  )
  return {
    deviceId: selected.deviceId,
    taskId: selected.taskId,
    workspacePath: ownedTask.workspacePath,
    threadId: selected.threadId,
  }
}

export function createDesktopScenario({
  workspacePath,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  createOwner = control =>
    localArchivedCleanupOwner({
      control,
      workspacePath,
      projectName: '归档工作树清理验证',
      uiTimeoutMs,
    }),
}) {
  return {
    handleHttp: archivedCleanupModel('archive-cleanup', ANSWER),
    async verify(control) {
      const owner = createOwner(control)
      const { rpc } = owner
      await owner.open()
      const task = await startWorktreeTask({
        control,
        owner,
        uiTimeoutMs,
        modelResponseTimeoutMs,
        prompt: 'Reply ARCHIVED_WORKTREE_CLEANUP_READY.',
      })
      const path = task.workspacePath
      assert.notEqual(path, workspacePath)
      assert.equal((await rpc('runtime.tasks.archive', task)).accepted, true)
      const markerPath = join(path, '.git')
      const marker = await readFile(markerPath, 'utf8')
      try {
        // Damage only this isolated fixture's Git link to exercise a real cleanup failure.
        await rewriteGitMarker(
          markerPath,
          `gitdir: ${join(path, 'missing-git/worktrees/fixture')}\n`
        )
        await control.command('navigate', 'body', { value: '/settings/archived-conversations' })
        const button = archivedDeleteButton(task)
        await removeArchivedTask(control, button)
        await control.command('waitFor', '[data-testid="archived-operation-error"]', { text: path })
        await control.command('waitFor', button)
        await access(path)
        const listed = await rpc('runtime.worktrees.list', {})
        assert.ok(
          listed.items.some(item => item.path === path),
          'Failed cleanup lost its managed worktree'
        )
        await control.command('navigate', 'body', { value: '/settings/worktrees' })
        await owner.selectWorktreeDevice?.()
        await control.command('waitFor', '[data-testid="worktree-error"]', { text: path })
        await control.command('navigate', 'body', { value: '/settings/archived-conversations' })
        await control.command('waitFor', '[data-testid="archived-operation-error"]', { text: path })
        await rewriteGitMarker(markerPath, marker)
        await removeArchivedTask(control, button)
        const deadline = Date.now() + uiTimeoutMs
        while (Date.now() < deadline) {
          const items = await rpc('runtime.worktrees.list', {})
          if (!items.items.some(item => item.path === path)) break
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        await assert.rejects(access(path), { code: 'ENOENT' })
        assert.equal(Number(await control.command('getElementCount', button)), 0)
        assert.equal(
          Number(
            await control.command('getElementCount', '[data-testid="archived-operation-error"]')
          ),
          0
        )
      } finally {
        // Keep the fixture repairable if an assertion fails before retry.
        if (existsSync(path)) await rewriteGitMarker(markerPath, marker)
      }

      await control.command('navigate', 'body', { value: '/' })
      await owner.openAnother()
      const residualTask = await startWorktreeTask({
        control,
        owner,
        prompt: 'Reply ARCHIVED_WORKTREE_RESIDUE_READY.',
        uiTimeoutMs,
        modelResponseTimeoutMs,
      })
      assert.notEqual(
        residualTask.workspacePath,
        workspacePath,
        'The residual fixture must run in a managed worktree'
      )
      assert.equal((await rpc('runtime.tasks.archive', residualTask)).accepted, true)
      await rm(join(residualTask.workspacePath, '.git'), { force: true })
      await writeFile(
        join(residualTask.workspacePath, 'residual-unsaved.txt'),
        'keep only until archived deletion\n'
      )

      await control.command('navigate', 'body', { value: '/settings/archived-conversations' })
      const residualButton = archivedDeleteButton(residualTask)
      await removeArchivedTask(control, residualButton)

      const residualDeadline = Date.now() + uiTimeoutMs
      let residualRemoved = false
      while (Date.now() < residualDeadline) {
        try {
          await access(residualTask.workspacePath)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
          residualRemoved = true
          break
        }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.equal(
        residualRemoved,
        true,
        'Archived cleanup must remove a real Git worktree residue without .git metadata'
      )
      assert.equal(Number(await control.command('getElementCount', residualButton)), 0)
      assert.equal(
        Number(
          await control.command('getElementCount', '[data-testid="archived-operation-error"]')
        ),
        0
      )
    },
  }
}
