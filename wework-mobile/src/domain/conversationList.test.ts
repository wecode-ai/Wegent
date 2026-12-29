import { describe, expect, it } from 'vitest'

import type { RuntimeDeviceWorkspace, RuntimeWorkListResponse } from '@/types/runtime'
import { buildConversationList } from './conversationList'
import {
  buildProjectRows,
  projectRowAt,
  resizeProjectPreview,
  revealSelectedConversation,
  toggleProjectRow,
} from './conversationRows'
import { flattenConversations } from './work'

function workspace(
  deviceId: string,
  workspacePath: string,
  taskId: string
): RuntimeDeviceWorkspace {
  return {
    deviceId,
    deviceName: deviceId,
    deviceStatus: 'online',
    available: true,
    workspacePath,
    tasks: [{ taskId, title: taskId, workspacePath, runtime: 'codex' }],
  }
}

function presentation(workspaces: RuntimeDeviceWorkspace[], chats: RuntimeDeviceWorkspace[] = []) {
  const work: RuntimeWorkListResponse = {
    projects: workspaces.map(workspace => ({
      project: { key: workspace.workspacePath, name: 'Wegent', stateDeviceId: workspace.deviceId },
      deviceWorkspaces: [workspace],
    })),
    chats,
    totalTasks: [...workspaces, ...chats].reduce((total, item) => total + item.tasks.length, 0),
  }
  return buildConversationList(
    flattenConversations(work),
    work.projects.flatMap(projectWork =>
      projectWork.deviceWorkspaces.map(workspace => ({
        projectName: projectWork.project.name,
        projectWork,
        workspace,
      }))
    )
  )
}

describe('buildConversationList', () => {
  it('keeps identically named projects separate by device and parent workspace', () => {
    const first = workspace('mac', '/work/one', 'one')
    const second = workspace('mac', '/work/two', 'two')
    const third = workspace('linux', '/work/one', 'three')

    const result = presentation([first, second, third])

    expect(result.projects).toHaveLength(3)
    expect(new Set(result.projects.map(project => project.key)).size).toBe(3)
    expect(result.projects.map(project => project.workspace)).toEqual([first, second, third])
    expect(
      result.projects.map(project => project.conversations.map(item => item.address.taskId))
    ).toEqual([['one'], ['two'], ['three']])
  })

  it('groups a worktree task with its source workspace while retaining its execution address', () => {
    const source = workspace('mac', '/work/Wegent', 'worktree-task')
    source.tasks[0]!.workspacePath = '/work/worktrees/change-1'
    source.tasks[0]!.workspaceKind = 'worktree'
    const result = presentation([source])

    expect(result.projects).toHaveLength(1)
    expect(result.projects[0]!.workspace).toBe(source)
    expect(result.projects[0]!.conversations[0]!.address.workspacePath).toBe(
      '/work/worktrees/change-1'
    )
    expect(result.projects[0]!.conversations[0]!.sourceWorkspacePath).toBe('/work/Wegent')
  })

  it('uses real labels and directory names without inventing worktree identifiers', () => {
    const named = { ...workspace('mac', '/work/Wegent', 'one'), label: 'Release checkout' }
    const windows = workspace('windows', 'C:\\work\\release-branch\\', 'two')
    const ordinary = workspace('linux', '/work/Wegent/', 'three')

    expect(
      presentation([named, windows, ordinary]).projects.map(project => project.detail)
    ).toEqual(['Release checkout', 'release-branch', null])
  })

  it('projects pinned project and chat tasks once using PC pin ordering', () => {
    const project = workspace('mac', '/work/Wegent', 'project-pinned')
    Object.assign(project.tasks[0]!, { pinned: true, pinnedOrder: 2, updatedAt: 10 })
    const chat = workspace('mac', 'chat://mac', 'chat-pinned')
    Object.assign(chat.tasks[0]!, { pinned: true, pinnedOrder: 0, updatedAt: 5 })
    chat.tasks.push(
      {
        taskId: 'newer-pin',
        title: 'newer',
        runtime: 'codex',
        workspacePath: chat.workspacePath,
        pinned: true,
        pinnedOrder: 2,
        updatedAt: 20,
      },
      {
        taskId: 'unordered-pin',
        title: 'unordered',
        runtime: 'codex',
        workspacePath: chat.workspacePath,
        pinned: true,
        updatedAt: 30,
      },
      {
        taskId: 'ordinary',
        title: 'ordinary',
        runtime: 'codex',
        workspacePath: chat.workspacePath,
        updatedAt: 40,
      }
    )
    const result = presentation([project], [chat])

    expect(result.pinned.map(item => item.address.taskId)).toEqual([
      'chat-pinned',
      'newer-pin',
      'project-pinned',
      'unordered-pin',
    ])
    expect(result.projects[0]!.conversations).toEqual([])
    expect(result.standalone.map(item => item.address.taskId)).toEqual(['ordinary'])
  })

  it('retains conversations with a missing workspace without offering another project creation target', () => {
    const source = workspace('mac', '/work/missing', 'existing-task')
    source.tasks.push({ ...source.tasks[0]!, taskId: 'another-task' })
    const work = {
      projects: [{ project: { key: 'missing', name: 'Wegent' }, deviceWorkspaces: [source] }],
      chats: [],
      totalTasks: 2,
    }
    const conversations = flattenConversations(work)
    for (const items of [
      conversations,
      conversations.map(item => ({ ...item, projectKey: undefined })),
    ]) {
      const result = buildConversationList(items, [])
      expect(result.projects).toHaveLength(1)
      expect(result.projects[0]!.workspace).toBeUndefined()
      expect(result.projects[0]!.conversations).toEqual(items)
    }
  })

  it('does not mutate input task order or duplicate a workspace entry', () => {
    const source = workspace('mac', '/work/Wegent', 'first')
    const result = presentation([source, source])
    expect(result.projects).toHaveLength(1)
    expect(source.tasks[0]!.taskId).toBe('first')
  })
})

it('presents a multi-root project once and orders pinned projects before ordinary ones', () => {
  const first = workspace('computer', '/first', 'one')
  const second = workspace('computer', '/second', 'two')
  const ordinary = {
    project: { key: 'ordinary', name: 'Ordinary', stateDeviceId: 'computer' },
    deviceWorkspaces: [workspace('computer', '/ordinary', 'three')],
  }
  const pinned = {
    project: { key: 'multi-root', name: 'Pinned', stateDeviceId: 'computer', pinned: true },
    deviceWorkspaces: [first, second],
  }
  const work = { projects: [ordinary, pinned], chats: [], totalTasks: 3 }
  const result = buildConversationList(
    flattenConversations(work),
    work.projects.flatMap(projectWork =>
      projectWork.deviceWorkspaces.map(workspace => ({
        projectWork,
        projectName: projectWork.project.name,
        workspace,
      }))
    )
  )
  expect(result.projects.map(group => group.name)).toEqual(['Ordinary'])
  expect(result.pinnedProjects.map(group => group.name)).toEqual(['Pinned'])
  expect(result.pinnedProjects[0]!.conversations.map(item => item.address.taskId)).toEqual([
    'one',
    'two',
  ])
  expect(result.pinnedProjects[0]!.projectWork).toBe(pinned)
  expect(result.pinnedProjects[0]!.hasTasks).toBe(true)
})

it('keeps two projects sharing a directory and name distinct by project identity', () => {
  const projects = ['first', 'second'].map(key => ({
    project: { key, name: 'Same name', stateDeviceId: 'computer' },
    deviceWorkspaces: [workspace('computer', '/shared', key)],
  }))
  const result = buildConversationList(
    flattenConversations({ projects, chats: [], totalTasks: 2 }),
    projects.map(projectWork => ({
      projectName: projectWork.project.name,
      projectWork,
      workspace: projectWork.deviceWorkspaces[0]!,
    }))
  )
  expect(
    result.projects.map(group => group.conversations.map(item => item.address.taskId))
  ).toEqual([['first'], ['second']])
})

it('indexes project boundaries across collapse, search and moving a project to pinned', () => {
  const groups = presentation(['a', 'b', 'c', 'd', 'e'].map(id => workspace('mac', '/' + id, id)))
  const closed = buildProjectRows(groups)
  expect(closed.projects!.count).toBe(5)
  const initial = groups.projects.reduce((rows, group) => toggleProjectRow(rows, group.key), closed)
  const [a, b, c, d, e] = groups.projects
  const changed = toggleProjectRow(toggleProjectRow(initial, a!.key), d!.key)
  expect(initial.projects!.count).toBe(10)
  expect(changed.projects!.count).toBe(8)
  const keys = Array.from({ length: changed.projects!.count }, (_, i) => {
    const row = projectRowAt(changed.projects!, i)
    return row.type === 'conversation' ? row.conversation.address.taskId : row.group.key
  })
  expect(keys).toEqual([a!.key, b!.key, 'b', c!.key, 'c', d!.key, e!.key, 'e'])
  const search = buildProjectRows({ ...groups, projects: [b!] }, changed)
  const moved = buildProjectRows({ ...groups, projects: [b!], pinnedProjects: [d!] }, search)
  expect(moved.pinned!.count).toBe(1)
  const expanded = toggleProjectRow(moved, d!.key)
  expect(expanded.projects!.count).toBe(2)
  expect(projectRowAt(expanded.pinned!, 1)).toEqual({
    type: 'conversation',
    conversation: d!.conversations[0],
    projectKey: d!.key,
    childIndex: 0,
  })
})

it('merges queued, running and selected conversations in order across preview boundaries', () => {
  const project = workspace('mac', '/repo', 'first')
  project.tasks = Array.from({ length: 18 }, (_, i) => ({
    ...project.tasks[0]!,
    taskId: String(i + 1),
    status: i === 6 ? 'queued' : undefined,
    running: i === 3 || i === 13 || i === 17,
    updatedAt: 100 - i,
  }))
  const groups = presentation([project, workspace('other', '/repo', '9')])
  const key = groups.projects[0]!.key
  const rows = groups.projects.reduce(
    (state, group) => toggleProjectRow(state, group.key),
    buildProjectRows(groups)
  )
  function visible(state: typeof rows, taskId: string) {
    const selected = { deviceId: 'mac', taskId }
    const node = revealSelectedConversation(state, selected).projects!
    return Array.from({ length: node.count }, (_, i) => {
      const row = projectRowAt(node, i)
      if (row.type === 'project') return row.group.workspace?.deviceId
      if (row.type === 'preview') return [row.nextLimit, row.less]
      return Number(row.conversation.address.taskId)
    })
  }
  expect(visible(rows, '9')).toEqual(['mac', 1, 2, 3, 4, 5, 7, 9, 14, 18, [15, false], 'other', 9])
  expect(visible(rows, '7')).toEqual(['mac', 1, 2, 3, 4, 5, 7, 14, 18, [15, false], 'other', 9])
  const more = resizeProjectPreview(rows, key, 15)
  const first15 = Array.from({ length: 15 }, (_, i) => i + 1)
  expect(visible(more, '16')).toEqual(['mac', ...first15, 16, 18, [18, true], 'other', 9])
  const all = resizeProjectPreview(more, key, 18)
  expect(visible(all, '16')).toEqual(['mac', ...first15, 16, 17, 18, [undefined, true], 'other', 9])
  expect(visible(resizeProjectPreview(all, key), '9')).toEqual(visible(rows, '9'))
})

it('skips a fully visible step when the selection closes the only gap among active rows', () => {
  const project = workspace('mac', '/repo', 'base')
  project.tasks = Array.from({ length: 30 }, (_, index) => ({
    ...project.tasks[0]!,
    taskId: String(index),
    running: index >= 5 && index < 15 && index !== 8,
  }))
  const groups = presentation([project])
  const rows = toggleProjectRow(buildProjectRows(groups), groups.projects[0]!.key)
  const withSelection = revealSelectedConversation(rows, { deviceId: 'mac', taskId: '8' })
  expect(projectRowAt(rows.projects!, 15)).toMatchObject({ type: 'preview', nextLimit: 15 })
  expect(projectRowAt(withSelection.projects!, 16)).toMatchObject({
    type: 'preview',
    nextLimit: 25,
  })
})
