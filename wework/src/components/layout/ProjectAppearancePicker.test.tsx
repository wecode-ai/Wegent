import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef, useState } from 'react'
import { expect, it, vi } from 'vitest'
import { ActionMenu } from '@wegent/collaboration/controls'
import { ProjectFolderAnchorIcon } from './ProjectAppearancePicker'
import type { ProjectWithTasks } from '@/types/api'

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const project = { id: 7, name: 'Color Repro' } as ProjectWithTasks

function Harness() {
  const [open, setOpen] = useState(false)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  return (
    <div ref={rowRef} data-testid="row">
      <ProjectFolderAnchorIcon
        project={project}
        expanded={false}
        remote={false}
        marker={null}
        savedColorName={undefined}
        overrideColor={null}
        anchor={anchor}
        pickerOpen={open}
        onOpenChange={setOpen}
        onCommit={() => {}}
      />
      <ActionMenu
        ariaLabel="project actions"
        testId="project-menu"
        items={[
          {
            label: 'Change project color',
            testId: 'change-color',
            onSelect: () => {
              setAnchor(
                rowRef.current?.querySelector<HTMLElement>(
                  '[data-testid="project-folder-anchor"]'
                ) ?? null
              )
              setOpen(true)
            },
          },
        ]}
      />
    </div>
  )
}

it('opens the project color picker and enters the fan at the boundary tile', async () => {
  const user = userEvent.setup()
  render(<Harness />)
  await user.click(screen.getByTestId('project-menu'))
  await user.click(await screen.findByTestId('change-color'))
  const picker = screen.getByTestId('project-appearance-picker')
  await waitFor(() => expect(document.activeElement).toBe(picker))
  expect(picker).toBeVisible()

  await user.keyboard('{ArrowRight}')
  expect(document.activeElement).toBe(screen.getByTestId('project-appearance-swatch-blue'))

  picker.focus()
  await user.keyboard('{ArrowUp}')
  expect(document.activeElement).toBe(screen.getByTestId('project-appearance-swatch-none'))
})
