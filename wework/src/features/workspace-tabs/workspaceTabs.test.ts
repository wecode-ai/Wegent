// @vitest-environment node

import { describe, expect, test, vi } from 'vitest'
import {
  openWorkspacePage,
  openPrimaryWorkspaceView,
  previousWorkspaceTabId,
  workspaceDisplayTabs,
  workspaceTabAfterClose,
} from './workspaceDisplayTabs'
import {
  closeWorkspaceTab,
  createWorkspaceTab,
  moveWorkspaceTab,
  parseWorkspaceLocation,
  workspaceTabRoute,
  workspaceTabTitle,
} from './workspaceTabs'

const labels = {
  task: '任务',
  board: '协作',
  agent: '智能体',
  auxiliary: '工作区',
  auxiliaryRoutes: {
    '/plugins': '插件',
    '/sites': '站点',
    '/automations': '已安排',
    '/cloud-work': '云端工作',
  },
}

describe('workspaceTabs', () => {
  test('retains the content tab across sidebar navigation until it closes or is replaced', () => {
    const app = createWorkspaceTab('auxiliary', labels, { id: 'app', contentRoute: '/sites' })
    const inbox = createWorkspaceTab('auxiliary', labels, {
      id: 'inbox',
      contentRoute: '/pending-interactions?interaction=42',
    })
    const tabs = [app, inbox]
    const previousTabId = previousWorkspaceTabId({ activeTabId: app.id }, tabs, inbox.id)
    expect(previousTabId).toBe(app.id)
    const browsing = { activeTabId: inbox.id, previousTabId }
    expect(previousWorkspaceTabId(browsing, tabs, inbox.id)).toBe(app.id)
    expect(previousWorkspaceTabId(browsing, [inbox], inbox.id)).toBeUndefined()
    expect(previousWorkspaceTabId(browsing, tabs, app.id)).toBeUndefined()
  })

  test('keeps the main task and a separate page when returning from the assistant', () => {
    const route = '/runtime-tasks?deviceId=laptop&taskId=42'
    const task = createWorkspaceTab('task', labels, {
      id: 'primary',
      contentRoute: route,
      fixed: true,
      title: 'Review',
    })
    const assistant = { ...task, contentRoute: '/stand-in' }
    const copy = { ...task, id: 'copy', fixed: false }
    const workspace = {
      tabs: [task],
      activeTab: task,
      activeTabId: task.id,
      selectTab: vi.fn(),
      openTab: vi.fn(),
    }
    openWorkspacePage(workspace, route, task.title)
    expect(workspace.openTab).toHaveBeenCalledWith('task', { contentRoute: route, title: 'Review' })
    const current = { ...workspace, tabs: [assistant, copy], previousTaskView: task }
    openWorkspacePage(current, route + '&focusRequest=123', task.title)
    expect(workspace.selectTab).toHaveBeenLastCalledWith('copy')
    const another = { ...copy, id: 'another' }
    openWorkspacePage(
      { ...current, activeTab: copy, activeTabId: copy.id, tabs: [assistant, copy, another] },
      route,
      task.title
    )
    expect(workspace.selectTab).toHaveBeenLastCalledWith(another.id)
    expect(workspace.openTab).toHaveBeenCalledTimes(1)
    openPrimaryWorkspaceView(current, 'task')
    expect(workspace.selectTab).toHaveBeenLastCalledWith('primary', {
      contentRoute: route,
      title: 'Review',
    })
    expect(workspaceDisplayTabs(current.tabs, copy.id).tabs).toEqual([assistant, copy])
  })
  test('uses the registered route title independently of its hosting tab kind', () => {
    expect(workspaceTabTitle('task', '/plugins', labels)).toBe('插件')
    expect(workspaceTabTitle('auxiliary', '/sites?app_type=smart_app', labels)).toBe('站点')
  })

  test('uses the product name until a concrete project supplies its own title', () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001')

    expect(createWorkspaceTab('board', labels)).toMatchObject({
      kind: 'board',
      title: '协作',
      contentRoute: '/todo',
    })
    expect(
      createWorkspaceTab('board', labels, {
        title: '产品规划',
        contentRoute: '/todo?projectId=project-1',
      })
    ).toMatchObject({
      title: '产品规划',
      contentRoute: '/todo?projectId=project-1',
    })
  })

  test('round-trips tab identity and title without leaking them into content state', () => {
    const tab = createWorkspaceTab('board', labels, {
      id: 'board-1',
      title: '产品规划',
      contentRoute: '/todo?projectId=project-1',
    })
    const route = workspaceTabRoute(tab)

    expect(route).toBe(
      '/todo?projectId=project-1&workspaceTab=board-1&workspaceTabTitle=%E4%BA%A7%E5%93%81%E8%A7%84%E5%88%92'
    )
    expect(parseWorkspaceLocation('/todo', route.slice(route.indexOf('?')))).toEqual({
      contentRoute: '/todo?projectId=project-1',
      tabId: 'board-1',
      tabTitle: '产品规划',
    })
  })

  test('keeps a rail destination when another tab opens, and replaces it after detach', () => {
    const task = createWorkspaceTab('task', labels, { id: 'task', fixed: true })
    const board = createWorkspaceTab('board', labels, { id: 'board', fixed: true })
    const agent = createWorkspaceTab('agent', labels, { id: 'fixed-agent', fixed: true })
    const pinned = createWorkspaceTab('task', labels, { id: 'pinned', fixed: true })
    const app = createWorkspaceTab('auxiliary', labels, { id: 'app', contentRoute: '/sites' })
    const tabs = [task, board, agent, pinned, app]
    expect(workspaceDisplayTabs(tabs, app.id, board.id).tabs).toEqual([board, pinned, app])
    expect(workspaceDisplayTabs([task, agent, pinned, app], app.id, board.id).tabs).toEqual([
      task,
      pinned,
      app,
    ])
    expect(workspaceDisplayTabs(tabs, agent.id, board.id).tabs).toContain(agent)
  })

  test('closing pending detail restores its origin even across unrelated tabs', () => {
    const origin = createWorkspaceTab('board', labels, { id: 'board-1' })
    const other = createWorkspaceTab('auxiliary', labels, { id: 'other', contentRoute: '/sites' })
    const detail = createWorkspaceTab('auxiliary', labels, {
      id: 'detail',
      contentRoute: '/pending-interactions?returnTo=board-1&interaction=42&detail=1',
    })
    expect(workspaceTabAfterClose([origin, other, detail], detail)).toBe(origin.id)
    expect(workspaceTabAfterClose([other, detail], detail)).toBe(other.id)
  })

  test('moves tabs and selects the nearest survivor when closing the active tab', () => {
    const tabs = [
      createWorkspaceTab('task', labels, { id: 'task-1' }),
      createWorkspaceTab('board', labels, { id: 'board-1' }),
      createWorkspaceTab('agent', labels, { id: 'agent-1' }),
    ]

    expect(moveWorkspaceTab(tabs, 'agent-1', 'task-1').map(tab => tab.id)).toEqual([
      'agent-1',
      'task-1',
      'board-1',
    ])
    expect(
      closeWorkspaceTab(
        tabs,
        'board-1',
        'board-1',
        createWorkspaceTab('task', labels, { id: 'fallback' })
      )
    ).toMatchObject({
      activeTabId: 'agent-1',
      tabs: [{ id: 'task-1' }, { id: 'agent-1' }],
    })
  })
})
