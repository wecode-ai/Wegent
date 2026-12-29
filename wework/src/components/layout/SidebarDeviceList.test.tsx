import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, test } from 'vitest'
import '@/i18n'
import { SidebarDeviceList } from './SidebarDeviceList'
import type { SidebarDeviceGroup } from './sidebarDeviceGroups'
import type { DeviceAction } from './useSidebarDevices'

interface Row {
  id: string
}

const groups: SidebarDeviceGroup<Row>[] = [
  {
    deviceId: 'local-device',
    local: true,
    items: [{ id: 'local-1' }, { id: 'local-2' }],
    after: null,
  },
  {
    deviceId: 'remote-device',
    local: false,
    items: [{ id: 'remote-1' }],
    after: null,
  },
]

const labels = [
  { name: '本机', suffix: '2 个运行中' },
  { name: '远程设备', suffix: '1 个运行中' },
]

function Harness() {
  const [collapsed, setCollapsed] = useState(false)
  const actions = new Map<string, DeviceAction>([
    [
      'local-device',
      {
        ariaLabel: '在本机新建任务',
        label: '本机',
        testId: 'local-action',
        onSelect: () => undefined,
      },
    ],
    [
      'remote-device',
      {
        ariaLabel: '在远程设备新建任务',
        label: '远程设备',
        testId: 'remote-action',
        onSelect: () => undefined,
      },
    ],
  ])
  return (
    <SidebarDeviceList
      kind="task"
      testId="task-device-list"
      items={[]}
      groups={groups}
      labels={labels}
      groupByDevice
      localRows={<div data-testid="local-session-row">本机会话</div>}
      localFooter={<div data-testid="local-footer">显示更多</div>}
      localGroupCollapse={{ collapsed, onToggle: () => setCollapsed(value => !value) }}
      actions={actions}
      renderList={(items, key) => (
        <div data-testid={`task-list-${key}`}>
          {items.map(item => (
            <div key={item.id} data-testid={`task-${item.id}`}>
              {item.id}
            </div>
          ))}
        </div>
      )}
    />
  )
}

describe('SidebarDeviceList local task collapse', () => {
  test('toggles local task rows while keeping heading, summary, and add action', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    const toggle = screen.getByTestId('task-device-toggle-local-device')
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(toggle).toHaveAttribute('aria-controls', 'task-device-items-local-device')
    expect(screen.getByText('2 个运行中')).toBeInTheDocument()
    expect(screen.getByTestId('task-list-local-device')).toBeInTheDocument()
    expect(screen.getByTestId('task-local-1')).toBeInTheDocument()
    expect(screen.getByTestId('local-session-row')).toBeInTheDocument()
    expect(screen.getByTestId('local-footer')).toBeInTheDocument()
    expect(screen.getByTestId('runtime-chat-section-new-chat-button')).toBeInTheDocument()

    await user.click(toggle)

    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('task-device-heading-local-device')).toHaveTextContent('本机')
    expect(screen.getByText('2 个运行中')).toBeInTheDocument()
    expect(screen.getByTestId('runtime-chat-section-new-chat-button')).toBeInTheDocument()
    expect(document.getElementById('task-device-items-local-device')).toHaveAttribute('hidden')
    expect(screen.queryByTestId('task-list-local-device')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-local-1')).not.toBeInTheDocument()
    expect(screen.queryByTestId('local-session-row')).not.toBeInTheDocument()
    expect(screen.queryByTestId('local-footer')).not.toBeInTheDocument()

    expect(screen.queryByTestId('task-device-toggle-remote-device')).not.toBeInTheDocument()
    expect(screen.getByTestId('task-remote-1')).toBeInTheDocument()
    expect(screen.getByTestId('remote-action')).toBeInTheDocument()

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('task-local-1')).toBeInTheDocument()
  })

  test('leaves project groups and non-local task groups without a collapse control', () => {
    render(
      <SidebarDeviceList
        kind="project"
        testId="project-device-list"
        items={[{ id: 'project' }]}
        groups={[
          { deviceId: 'local-device', local: true, items: [{ id: 'project' }], after: null },
        ]}
        labels={[{ name: '本机', suffix: '' }]}
        groupByDevice
        renderList={items => <div data-testid="project-list">{items.length}</div>}
      />
    )
    expect(screen.queryByTestId('project-device-toggle-local-device')).not.toBeInTheDocument()
    expect(screen.getByTestId('project-list')).toBeInTheDocument()
  })
})
