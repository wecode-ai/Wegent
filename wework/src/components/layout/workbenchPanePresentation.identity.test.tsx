import { act, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { expect, test, vi } from 'vitest'
import type { DeviceInfo } from '@/types/api'
import { SingleWorkbenchPane } from './workbenchPanePresentation'
import { getWorkbenchPaneKey, type WorkbenchPaneIdentity } from './workbenchPaneIdentity'
import { SplitWorkbenchPaneStack } from './workbenchPaneStack'
import { createDesktopPaneContextSource } from './desktopPaneContextSource'
import {
  collectWorkbenchPaneKeys,
  createWorkbenchLayout,
  focusWorkbenchPane,
  splitWorkbenchPane,
} from './workbenchSplitLayout'
import {
  activateWorkbenchPane,
  createWorkbenchSplitGroupsState,
  getActiveWorkbenchLayout,
  groupLaunchedWorkbenchTasks,
  placeActiveWorkbenchTask,
} from './workbenchSplitGroups'
import { WORKBENCH_COMPOSER_FOCUS_EVENT } from '@/lib/workbenchComposerFocus'
import { getRuntimeTaskChatScopeKey } from '@/features/workbench/workbenchProviderHelpers'
import { WORKBENCH_SPLIT_ACTIONS_PORTAL_ID } from '@/components/topnav/TitlebarActionsPortal'
import {
  RuntimeTaskLifecycleProvider,
  RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'

function Content() {
  const [open, setOpen] = useState(false)
  return <button onClick={() => setOpen(!open)}>{open ? 'Picker open' : 'Picker closed'}</button>
}
const renderPane = () => <Content />
const pane = (deviceId: string): WorkbenchPaneIdentity => ({
  currentProject: null,
  currentRuntimeTask: { deviceId, taskId: 'same-task' },
})
const devices: DeviceInfo[] = [
  {
    id: 79,
    device_id: 'electron-local',
    socket_device_id: 'app-record-79',
    name: 'Local',
    status: 'online',
    device_type: 'local',
    is_default: true,
  },
]

test('preserves the open picker when discovery replaces a device alias with its proven address', () => {
  const { rerender } = render(
    <SingleWorkbenchPane pane={pane('app-record-79')} visible renderPane={renderPane} />
  )
  fireEvent.click(screen.getByText('Picker closed'))
  rerender(
    <SingleWorkbenchPane
      pane={pane('electron-local')}
      devices={devices}
      visible
      renderPane={renderPane}
    />
  )
  expect(screen.getByText('Picker open')).toBeInTheDocument()
  // A distinct device with the same task id must get a fresh pane.
  rerender(
    <SingleWorkbenchPane
      pane={pane('unrelated-device')}
      devices={devices}
      visible
      renderPane={renderPane}
    />
  )
  expect(screen.getByText('Picker closed')).toBeInTheDocument()
})

test('does not retain a pane through an ambiguous device alias', () => {
  const other: DeviceInfo = { ...devices[0], id: 80, device_id: 'other-runtime' }
  const { rerender } = render(
    <SingleWorkbenchPane pane={pane('app-record-79')} visible renderPane={renderPane} />
  )
  fireEvent.click(screen.getByText('Picker closed'))
  rerender(
    <SingleWorkbenchPane
      pane={pane('electron-local')}
      devices={[...devices, other]}
      visible
      renderPane={renderPane}
    />
  )
  expect(screen.getByText('Picker closed')).toBeInTheDocument()
})

function Split({
  pane: current,
  devices: knownDevices = [],
  showSplit = false,
  focusCurrent = false,
}: {
  pane: WorkbenchPaneIdentity
  devices?: DeviceInfo[]
  showSplit?: boolean
  focusCurrent?: boolean
}) {
  const key = getWorkbenchPaneKey(current)
  const base = createWorkbenchLayout(key)
  const layout = showSplit ? splitWorkbenchPane(base, base.focusedPaneId, 'right') : base
  return (
    <>
      <div id={WORKBENCH_SPLIT_ACTIONS_PORTAL_ID} />
      <SplitWorkbenchPaneStack
        activePane={current}
        devices={knownDevices}
        layout={focusCurrent ? focusWorkbenchPane(layout, base.focusedPaneId) : layout}
        showWorkbenchBackground={false}
        validRuntimeKeys={[key]}
        activeTestId="active"
        workbenchVisible
        resolvePane={() => current}
        runtimeWork={null}
        onPaneFocus={() => {}}
        onLayoutFocus={() => {}}
        onLayoutClose={() => createWorkbenchLayout(key)}
        onLayoutSplit={() => {}}
        onLayoutPlace={() => {}}
        onLayoutSizesChange={() => {}}
        renderPane={renderPane}
      />
    </>
  )
}

test('pane metadata keeps its identity when a different task starts a turn', () => {
  const address = { deviceId: 'electron-local', taskId: 'current' }
  const store = new RuntimeTaskLifecycleStore('pane-metadata')
  const source = createDesktopPaneContextSource(store).observe({
    active: true,
    current: address,
    resolved: null,
    runtimeWork: null,
    openTask: async () => undefined,
  })
  const initial = source.getSnapshot()

  store.turnStarted({ ...address, taskId: 'other' }, 'other-turn')
  expect(source.getSnapshot()).toBe(initial)

  store.syncRuntimeTask(address, {
    runtime: 'codex',
    workspacePath: '/work',
    taskId: address.taskId,
    title: 'Current task',
    threadId: 'late-thread',
  })
  expect(source.getSnapshot().currentRuntimeConversationSource?.threadId).toBe('late-thread')
})

test('a split title follows an unlisted task without rebuilding its pane', () => {
  const current = pane('electron-local')
  const address = current.currentRuntimeTask!
  const store = new RuntimeTaskLifecycleStore('split-title')
  const summary = {
    runtime: 'codex' as const,
    workspacePath: '/work',
    taskId: address.taskId,
    title: 'Original title',
  }
  store.syncRuntimeTask(address, summary)
  render(
    <RuntimeTaskLifecycleProvider store={store}>
      <Split pane={current} devices={devices} showSplit />
    </RuntimeTaskLifecycleProvider>
  )

  fireEvent.click(screen.getByText('Picker closed'))
  const host = screen.getByText('Picker open').closest('[data-workbench-pane-host]')
  const title = screen.getByRole('button', { name: 'Original title' })
  title.focus()
  const modelSelection = { modelName: 'comparison-model' }
  act(() => store.syncRuntimeTask(address, { ...summary, modelSelection }))
  expect(title).toHaveFocus()
  expect(title).toHaveAccessibleName('Original title comparison-model')
  expect(title).toContainElement(screen.getByTestId('runtime-local-task-split-model-same-task'))

  act(() => store.syncRuntimeTask(address, { ...summary, modelSelection, title: 'Updated title' }))

  expect(screen.getByRole('button', { name: 'Updated title comparison-model' })).toBeInTheDocument()
  expect(screen.getByText('Picker open').closest('[data-workbench-pane-host]')).toBe(host)
})

test('preserves the real desktop split portal and host when a discovered device alias resolves', () => {
  const { rerender } = render(<Split pane={pane('app-record-79')} />)
  const host = screen.getByText('Picker closed').closest('[data-workbench-pane-host]')
  fireEvent.click(screen.getByText('Picker closed'))
  rerender(<Split pane={pane('electron-local')} devices={devices} />)
  expect(screen.getByText('Picker open')).toBeInTheDocument()
  expect(screen.getByText('Picker open').closest('[data-workbench-pane-host]')).toBe(host)
  expect(host).toHaveAttribute('data-workbench-pane-host', 'runtime:electron-local:same-task')
  rerender(<Split pane={pane('unrelated-device')} devices={devices} />)
  expect(screen.getByText('Picker closed')).toBeInTheDocument()
})

test('does not migrate a split host through an ambiguous executor alias', () => {
  const other: DeviceInfo = { ...devices[0], id: 80, device_id: 'other-runtime' }
  const { rerender } = render(<Split pane={pane('app-record-79')} />)
  fireEvent.click(screen.getByText('Picker closed'))
  rerender(<Split pane={pane('electron-local')} devices={[...devices, other]} />)
  expect(screen.getByText('Picker closed')).toBeInTheDocument()
})

test('reveals the focused split pane when its composer focus is requested', () => {
  const current = pane('electron-local')
  const store = new RuntimeTaskLifecycleStore('split-reveal')
  render(
    <RuntimeTaskLifecycleProvider store={store}>
      <Split pane={current} showSplit focusCurrent />
    </RuntimeTaskLifecycleProvider>
  )
  const focused = screen
    .getByTestId('workbench-split-layout')
    .querySelector('section[data-focused="true"]')
  expect(focused).not.toBeNull()
  const reveal = vi.fn()
  Object.defineProperty(focused, 'scrollIntoView', { value: reveal })

  const requestFocus = (scopeKey: string) =>
    fireEvent(window, new CustomEvent(WORKBENCH_COMPOSER_FOCUS_EVENT, { detail: { scopeKey } }))

  requestFocus('another-task')
  expect(reveal).not.toHaveBeenCalled()

  requestFocus(getRuntimeTaskChatScopeKey(current.currentRuntimeTask!))
  expect(reveal).toHaveBeenCalledExactlyOnceWith({ block: 'nearest', inline: 'nearest' })
})

test('four-task grouping preserves the focused pane and moves it into the grid', () => {
  const [first, second, third, fourth, unrelated, neighbor] = ['a', 'b', 'c', 'd', 'x', 'y'].map(
    id => 'runtime:device:' + id
  )
  let state = createWorkbenchSplitGroupsState(first)
  const placeRight = (key: string) => {
    state = placeActiveWorkbenchTask(
      state,
      key,
      getActiveWorkbenchLayout(state).focusedPaneId,
      'right',
      first
    )
  }
  placeRight(second)
  state = activateWorkbenchPane(state, unrelated)
  placeRight(third)
  placeRight(neighbor)
  state = activateWorkbenchPane(state, second)
  const focus = getActiveWorkbenchLayout(state).focusedPaneId

  const grouped = groupLaunchedWorkbenchTasks(state, [first, second, third, fourth], 'blank:0')

  const active = getActiveWorkbenchLayout(grouped)
  expect(active.root).toMatchObject({
    type: 'split',
    orientation: 'vertical',
    sizes: [50, 50],
    children: [
      {
        orientation: 'horizontal',
        sizes: [50, 50],
        children: [{ paneKey: first }, { paneKey: second, id: focus }],
      },
      {
        orientation: 'horizontal',
        sizes: [50, 50],
        children: [{ paneKey: third }, { paneKey: fourth }],
      },
    ],
  })
  expect(active.focusedPaneId).toBe(focus)
  expect(grouped.groups.map(group => collectWorkbenchPaneKeys(group.layout.root))).toEqual([
    [first, second, third, fourth],
    [unrelated, neighbor],
  ])
})

test('four-task grouping keeps a focused secondary pane in its existing group', () => {
  const [first, second, third, fourth, unrelated] = ['a', 'b', 'c', 'd', 'x'].map(
    id => 'runtime:device:' + id
  )
  const state = createWorkbenchSplitGroupsState(unrelated)
  const withSecondary = placeActiveWorkbenchTask(
    state,
    second,
    getActiveWorkbenchLayout(state).focusedPaneId,
    'right',
    unrelated
  )
  const focus = getActiveWorkbenchLayout(withSecondary).focusedPaneId
  const grouped = groupLaunchedWorkbenchTasks(
    withSecondary,
    [first, second, third, fourth],
    'blank:0'
  )
  const active = getActiveWorkbenchLayout(grouped)

  expect(active.focusedPaneId).toBe(focus)
  expect(active.root).toMatchObject({
    orientation: 'horizontal',
    children: [
      { paneKey: unrelated },
      {
        orientation: 'vertical',
        children: [
          {
            orientation: 'horizontal',
            children: [{ paneKey: first }, { paneKey: second, id: focus }],
          },
          { orientation: 'horizontal', children: [{ paneKey: third }, { paneKey: fourth }] },
        ],
      },
    ],
  })
})
