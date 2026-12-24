import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { delimiter, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Page, Request } from '@playwright/test'

import { ADMIN_USER } from '../../config/test-users'
import { expect, test } from '../../fixtures/test-fixtures'
import { createApiClient, type ApiClient } from '../../utils/api-client'
import { deleteDedicatedBotModel } from '../../utils/cleanup-dedicated-bot-model'

type DeletionScope = { task_ids: string[]; count: number }
type BatchResult = { busy_task_ids: string[]; deleted_task_ids: string[] }

async function holdTaskLock(projectId: number, ownerId: number, taskId: string) {
  const child = spawn('uv', ['run', 'python', '-m', 'e2e.e2e_hold_project_task_lock'], {
    env: { ...process.env, PYTHONPATH: ['.', '..', '../backend-rs/tests'].join(delimiter) },
    cwd: resolve(process.cwd(), '../backend'),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr += chunk
  })
  const lines = createInterface({ input: child.stdout })
  const closed = once(child, 'close')
  const release = async () => {
    child.stdin.end()
    const [code] = await closed
    expect(code, stderr).toBe(0)
  }
  try {
    const ready = once(lines, 'line', { signal: AbortSignal.timeout(10_000) })
    child.stdin.write(
      JSON.stringify({ project_id: projectId, owner_id: ownerId, task_id: taskId }) + '\n'
    )
    const line = await Promise.race([
      ready.then(([line]) => line),
      closed.then(() => {
        throw new Error(`Lock fixture exited before acquiring the task row: ${stderr}`)
      }),
    ])
    expect(line).toBe('locked')
  } catch (error) {
    child.kill()
    await closed.catch(() => undefined)
    throw error
  } finally {
    lines.close()
  }
  return release
}

function isProjectBatch(request: Request, projectId: number) {
  return (
    request.method() === 'DELETE' &&
    new URL(request.url()).pathname === '/api/tasks/bulk' &&
    request.postDataJSON()?.project_id === projectId
  )
}

async function openDeletion(page: Page, projectId: number) {
  await page.goto('/resource-library?type=skill&tab=mine&source=group', {
    waitUntil: 'commit',
  })
  await page.getByTestId(`project-actions-menu-btn-${projectId}`).click({ timeout: 25_000 })
  await page.getByRole('menuitem', { name: /^(删除|Delete)$/i }).click()
  await page.getByTestId('project-delete-include-tasks').click()
  await expect(page.getByTestId('project-delete-confirm'), 'Deletion scope preview').toBeEnabled({
    timeout: 10_000,
  })
}

test.describe('Resource library project task deletion', () => {
  let api: ApiClient
  let projectId: number
  let ownerId: number
  let projectPath: string
  let teamId: number | undefined
  let botId: number | undefined
  let fixtureName: string
  let taskIds: string[]

  test.beforeEach(async ({ request, testPrefix }) => {
    api = createApiClient(request)
    fixtureName = `${testPrefix}-project-delete`
    projectId = 0
    projectPath = ''
    teamId = undefined
    botId = undefined
    taskIds = []
    expect((await api.login(ADMIN_USER.username, ADMIN_USER.password)).status).toBe(200)
    const bot = await api.post<{ id: number }>('/api/bots', {
      name: fixtureName,
      shell_name: 'Chat',
      agent_config: {},
      system_prompt: 'Project deletion test fixture.',
      namespace: 'default',
      is_active: true,
    })
    expect(bot.status, JSON.stringify(bot.data)).toBe(201)
    botId = bot.data!.id
    const team = await api.post<{ id: number }>('/api/teams', {
      name: fixtureName,
      bots: [{ bot_id: botId, role: 'leader' }],
      bind_mode: ['code'],
      namespace: 'default',
      requires_workspace: false,
      workflow: { mode: 'solo' },
    })
    expect(team.status, JSON.stringify(team.data)).toBe(201)
    teamId = team.data!.id
    const project = await api.post<{ id: number; user_id: number }>('/api/projects', {
      name: fixtureName,
      client_origin: 'frontend',
    })
    expect(project.status).toBe(201)
    projectId = project.data!.id
    ownerId = project.data!.user_id
    projectPath = `/api/projects/${projectId}`
  })

  test.afterEach(async () => {
    for (const taskId of taskIds) await api.deleteTask(taskId)
    if (projectPath) await api.delete(projectPath)
    if (teamId !== undefined) {
      await api.delete(
        `/api/teams/${teamId}?force=true&confirm_name=${encodeURIComponent(fixtureName)}`
      )
    }
    if (botId !== undefined) {
      await api.delete(`/api/bots/${botId}`)
      await deleteDedicatedBotModel(api, fixtureName)
    }
  })

  async function createTasks(count: number) {
    for (let index = 0; index < count; index++) {
      const reserved = await api.post<{ task_id: string | number }>('/api/tasks')
      expect(reserved.status).toBe(200)
      const taskId = String(reserved.data!.task_id)
      taskIds.push(taskId)
      const task = await api.post(`/api/tasks/${taskId}`, {
        prompt: `Project deletion fixture ${index + 1}`,
        team_id: teamId,
        type: 'offline',
        task_type: 'code',
        project_id: projectId,
        source: 'web',
      })
      expect(task.status, `Create project task ${index + 1}`).toBe(201)
    }
    const scope = await api.get<DeletionScope>(`${projectPath}/tasks?deletion_scope=ids`)
    expect(scope.status).toBe(200)
    expect(scope.data?.task_ids).toHaveLength(count)
    return scope.data!.task_ids
  }

  function waitForBatch(page: Page, ids: string[]) {
    return page.waitForResponse(
      response => {
        const request = response.request()
        if (!isProjectBatch(request, projectId)) return false
        const submitted: string[] = request.postDataJSON().task_ids
        return submitted.length === ids.length && ids.every((id, index) => submitted[index] === id)
      },
      { timeout: 20_000 }
    )
  }

  async function expectProjectRetained(ids: string[]) {
    const scope = await api.get<DeletionScope>(`${projectPath}/tasks?deletion_scope=ids`)
    expect(scope.status, 'The project is retained').toBe(200)
    expect(scope.data).toEqual({ task_ids: ids, count: ids.length })
  }

  test('continues later batches and automatically retries a task after its lock clears', async ({
    page,
  }) => {
    test.setTimeout(65_000)
    const ids = await createTasks(11)
    await openDeletion(page, projectId)
    const release = await holdTaskLock(projectId, ownerId, ids[0])
    try {
      const firstBatch = waitForBatch(page, ids.slice(0, 10))
      const nextBatch = waitForBatch(page, ids.slice(10))
      await page.getByTestId('project-delete-confirm').click()
      const first = await firstBatch
      expect(first.ok()).toBe(true)
      expect(((await first.json()) as BatchResult).busy_task_ids).toEqual([ids[0]])
      const later = await nextBatch
      expect(later.ok()).toBe(true)
      expect(((await later.json()) as BatchResult).deleted_task_ids).toEqual(ids.slice(10))
    } finally {
      await release()
    }
    await expect(page.getByRole('alertdialog'), 'Automatic retry completes deletion').toBeHidden({
      timeout: 20_000,
    })
    expect((await api.get(projectPath)).status, 'Empty project is removed').toBe(404)
  })

  test('stops before retrying a busy task and retains the project', async ({ page }) => {
    const ids = await createTasks(1)
    await openDeletion(page, projectId)
    const release = await holdTaskLock(projectId, ownerId, ids[0])
    const batches: Request[] = []
    page.on('request', request => {
      if (isProjectBatch(request, projectId)) batches.push(request)
    })
    try {
      const firstBatch = waitForBatch(page, ids)
      await page.getByTestId('project-delete-confirm').click()
      expect(((await (await firstBatch).json()) as BatchResult).busy_task_ids).toEqual(ids)
      await page.getByTestId('project-delete-stop').click()
      await expect(page.getByRole('alertdialog')).toContainText(/删除已停止|Deletion stopped/, {
        timeout: 5_000,
      })
      expect(batches).toHaveLength(1)
      await expectProjectRetained(ids)
    } finally {
      await release()
    }
  })

  test('stops after three rounds and retains the project with unfinished tasks', async ({
    page,
  }) => {
    test.setTimeout(55_000)
    const ids = await createTasks(1)
    await openDeletion(page, projectId)
    const release = await holdTaskLock(projectId, ownerId, ids[0])
    const batches: Request[] = []
    page.on('request', request => {
      if (isProjectBatch(request, projectId)) batches.push(request)
    })
    try {
      await page.getByTestId('project-delete-confirm').click()
      await expect(page.getByRole('alertdialog')).toContainText(
        /已完成 3 轮删除|Deletion stopped after 3 rounds/,
        { timeout: 35_000 }
      )
      expect(batches).toHaveLength(3)
      await expectProjectRetained(ids)
    } finally {
      await release()
    }
  })
})
