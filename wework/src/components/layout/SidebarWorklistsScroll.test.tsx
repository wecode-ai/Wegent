import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { getPlatform } from '@/lib/platform'
import { SidebarWorklistsScroll } from './SidebarWorklistsScroll'

afterEach(() => {
  cleanup()
})

function primaryModifier() {
  return getPlatform() === 'mac' ? { metaKey: true } : { ctrlKey: true }
}

function renderWorklists(
  taskIds: string[],
  onSelect: (id: string) => void,
  viewportRef = createRef<HTMLDivElement | null>()
) {
  return {
    viewportRef,
    ...render(
      <SidebarWorklistsScroll
        viewportRef={viewportRef}
        scrolled={false}
        locked={false}
        onScroll={vi.fn()}
      >
        <section aria-hidden="true">
          <button
            type="button"
            data-sidebar-shortcut-task="true"
            data-testid="task-hidden"
            onClick={() => onSelect('hidden')}
          >
            Hidden
          </button>
        </section>
        <section>
          {taskIds.slice(0, 6).map(id => (
            <button
              key={id}
              type="button"
              data-sidebar-shortcut-task="true"
              data-testid={`task-${id}`}
              onClick={() => onSelect(id)}
            >
              Task {id}
            </button>
          ))}
        </section>
        <section>
          {taskIds.slice(6).map(id => (
            <button
              key={id}
              type="button"
              data-sidebar-shortcut-task="true"
              data-testid={`task-${id}`}
              onClick={() => onSelect(id)}
            >
              Task {id}
            </button>
          ))}
        </section>
      </SidebarWorklistsScroll>
    ),
  }
}

test('marks only the first nine visible tasks and clears markers on release and blur', async () => {
  const selected: string[] = []
  const initialIds = Array.from({ length: 12 }, (_, index) => String(index + 1))
  const { rerender, viewportRef } = renderWorklists(initialIds, id => selected.push(id))
  const viewport = screen.getByTestId('sidebar-worklists-scroll')
  const modifier = primaryModifier()

  fireEvent.keyDown(window, { key: getPlatform() === 'mac' ? 'Meta' : 'Control', ...modifier })

  expect(viewport).toHaveAttribute('data-show-task-numbers')
  expect(screen.getByTestId('task-hidden')).not.toHaveAttribute('data-sidebar-shortcut-numbered')
  for (const id of initialIds.slice(0, 9)) {
    expect(screen.getByTestId(`task-${id}`)).toHaveAttribute('data-sidebar-shortcut-numbered')
  }
  for (const id of initialIds.slice(9)) {
    expect(screen.getByTestId(`task-${id}`)).not.toHaveAttribute('data-sidebar-shortcut-numbered')
  }

  fireEvent.keyDown(window, { key: '9', code: 'Digit9', ...modifier })
  fireEvent.keyDown(window, { key: '0', code: 'Digit0', ...modifier })
  expect(selected).toEqual(['9'])

  const shiftedIds = initialIds.slice(1)
  rerender(
    <SidebarWorklistsScroll
      viewportRef={viewportRef}
      scrolled={false}
      locked={false}
      onScroll={vi.fn()}
    >
      <section>
        {shiftedIds.map(id => (
          <button
            key={id}
            type="button"
            data-sidebar-shortcut-task="true"
            data-testid={`task-${id}`}
            onClick={() => selected.push(id)}
          >
            Task {id}
          </button>
        ))}
      </section>
    </SidebarWorklistsScroll>
  )

  await waitFor(() => {
    expect(screen.getByTestId('task-10')).toHaveAttribute('data-sidebar-shortcut-numbered')
  })
  expect(screen.getByTestId('task-11')).not.toHaveAttribute('data-sidebar-shortcut-numbered')
  expect(screen.getByTestId('task-12')).not.toHaveAttribute('data-sidebar-shortcut-numbered')

  fireEvent.keyUp(window, { key: getPlatform() === 'mac' ? 'Meta' : 'Control' })
  expect(viewport).not.toHaveAttribute('data-show-task-numbers')
  for (const id of shiftedIds) {
    expect(screen.getByTestId(`task-${id}`)).not.toHaveAttribute('data-sidebar-shortcut-numbered')
  }

  fireEvent.keyDown(window, { key: getPlatform() === 'mac' ? 'Meta' : 'Control', ...modifier })
  expect(screen.getByTestId('task-2')).toHaveAttribute('data-sidebar-shortcut-numbered')

  fireEvent.blur(window)
  expect(viewport).not.toHaveAttribute('data-show-task-numbers')
  expect(screen.getByTestId('task-2')).not.toHaveAttribute('data-sidebar-shortcut-numbered')
})

test('refreshes numbered markers when a collapsed sidebar ancestor becomes visible while modifier is held', async () => {
  const viewportRef = createRef<HTMLDivElement | null>()
  const taskIds = Array.from({ length: 11 }, (_, index) => String(index + 1))
  const modifier = primaryModifier()

  function Frame({ hidden }: { hidden: boolean }) {
    return (
      <aside data-testid="sidebar-frame" aria-hidden={hidden} inert={hidden}>
        <SidebarWorklistsScroll
          viewportRef={viewportRef}
          scrolled={false}
          locked={false}
          onScroll={vi.fn()}
        >
          {taskIds.map(id => (
            <button
              key={id}
              type="button"
              data-sidebar-shortcut-task="true"
              data-testid={`revealed-task-${id}`}
            >
              Task {id}
            </button>
          ))}
        </SidebarWorklistsScroll>
      </aside>
    )
  }

  const { rerender } = render(<Frame hidden />)

  fireEvent.keyDown(window, { key: getPlatform() === 'mac' ? 'Meta' : 'Control', ...modifier })
  expect(screen.getByTestId('revealed-task-1')).not.toHaveAttribute(
    'data-sidebar-shortcut-numbered'
  )

  rerender(<Frame hidden={false} />)

  await waitFor(() => {
    expect(screen.getByTestId('revealed-task-1')).toHaveAttribute('data-sidebar-shortcut-numbered')
  })
  expect(screen.getByTestId('revealed-task-9')).toHaveAttribute('data-sidebar-shortcut-numbered')
  expect(screen.getByTestId('revealed-task-10')).not.toHaveAttribute(
    'data-sidebar-shortcut-numbered'
  )
  expect(screen.getByTestId('revealed-task-11')).not.toHaveAttribute(
    'data-sidebar-shortcut-numbered'
  )
})
