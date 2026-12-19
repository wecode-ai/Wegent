// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createAgent } from '@ui-sdk/react/agent'
import { Tooltip, TooltipContent, TooltipTrigger } from '@ui-sdk/react/tooltip'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { Field, FieldLabel, FieldDescription } from './Field'
import { Button } from '../markdown/Button'
import { Checkbox } from './Checkbox'
import { Popover, PopoverContent } from './Popover'
import { SearchableSelect } from './SearchableSelect'
import { SelectField } from './SelectField'
import { Switch } from './Switch'
import { TextField } from './TextField'

const agent = createAgent()

it('dismisses a focused searchable popup on Escape with an open background tooltip', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const onOpenChange = vi.fn()
  function Fixture({ tooltip = false }: { tooltip?: boolean }) {
    return (
      <>
        <SearchableSelect
          accessibleLabel="Project"
          testId="project-choice"
          hideTrigger
          anchor={container}
          open
          onOpenChange={onOpenChange}
          value={null}
          onChange={() => {}}
          searchPlaceholder="Find a project"
          emptyLabel="No projects"
          options={[{ value: 'one', label: 'Project One' }]}
        />
        <Tooltip open={tooltip}>
          <TooltipTrigger>Background action</TooltipTrigger>
          <TooltipContent data-testid="background-tooltip">Background hint</TooltipContent>
        </Tooltip>
      </>
    )
  }
  try {
    await act(async () => root.render(<Fixture />))
    const search = document.querySelector<HTMLInputElement>(
      '[data-testid="project-choice-search"]'
    )!
    await act(async () => search.focus())
    await act(async () => root.render(<Fixture tooltip />))
    expect(
      document.querySelector('[data-testid="background-tooltip"]')?.hasAttribute('data-open')
    ).toBe(true)
    expect(document.activeElement).toBe(search)
    await act(async () =>
      search.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    )
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

it('lets an unselected combobox commit an explicit empty-value option', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const change = vi.fn()
  try {
    await act(async () =>
      root.render(
        <SearchableSelect
          accessibleLabel="Milestone"
          testId="milestone-choice"
          value={null}
          onChange={change}
          searchPlaceholder="Search milestones"
          emptyLabel="No milestones"
          options={[{ value: '', label: 'Unlink milestone' }]}
        />
      )
    )
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="milestone-choice"]')!.click()
    )
    const unlink = document.querySelector<HTMLElement>('[data-testid="milestone-choice-option-empty"]')!
    expect(unlink.getAttribute('aria-selected')).toBe('false')
    await act(async () => unlink.click())
    expect(change).toHaveBeenCalledExactlyOnceWith('')
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

function CatalogForm() {
  const [name, setName] = useState('Example')
  const [project, setProject] = useState('one')
  const [person, setPerson] = useState('alex')
  const [notifications, setNotifications] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [saved, setSaved] = useState(false)
  return (
    <>
      <Field>
        <FieldLabel>Name</FieldLabel>
        <TextField
          data-testid="catalog-agent-name"
          value={name}
          onChange={event => setName(event.target.value)}
        />
        <FieldDescription>Give the saved profile a recognizable name.</FieldDescription>
      </Field>
      <SelectField
        accessibleLabel="Project"
        testId="catalog-agent-project"
        value={project}
        onChange={setProject}
        options={[
          { value: 'one', label: 'Project One' },
          { value: 'two', label: 'Project Two' },
        ]}
      />
      <SearchableSelect
        accessibleLabel="Person"
        testId="catalog-agent-person"
        value={person}
        onChange={setPerson}
        searchPlaceholder="Search people"
        emptyLabel="No people"
        options={[
          { value: 'alex', label: 'Alex' },
          { value: 'bo', label: 'Bo' },
        ]}
      />
      <Switch
        aria-label="Notifications"
        data-testid="catalog-agent-notifications"
        checked={notifications}
        onCheckedChange={setNotifications}
      />
      <Checkbox
        aria-label="Confirmation"
        data-testid="catalog-agent-confirmation"
        checked={confirmed}
        onCheckedChange={value => setConfirmed(value === true)}
      />
      <Button data-testid="catalog-agent-save" onClick={() => setSaved(true)}>
        Save
      </Button>
      <output data-testid="catalog-agent-result">
        {JSON.stringify({
          name,
          project,
          person,
          notifications,
          confirmed,
          saved,
        })}
      </output>
    </>
  )
}

it('lets an agent discover and operate the production control composition by accessible names', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<CatalogForm />))
    const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
    for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
    for (const label of ['Name', 'Project', 'Person', 'Notifications', 'Confirmation', 'Save'])
      expect(entries.map(entry => entry.label)).toContain(label)
    const result = await agent.act({
      steps: [
        { ref: 'Name', action: 'setValue', args: ['Atlas'] },
        { ref: 'Project', action: 'setValue', args: ['Project Two'] },
        { ref: 'Person', action: 'setValue', args: ['Bo'] },
        { ref: 'Notifications', action: 'setChecked', args: [true] },
        { ref: 'Confirmation', action: 'setChecked', args: [true] },
        { ref: 'Save', action: 'press', args: [] },
      ],
    })
    await act(async () => {})
    expect(result?.ok, result?.error?.message).toBe(true)
    expect(
      JSON.parse(container.querySelector('[data-testid="catalog-agent-result"]')!.textContent!)
    ).toEqual({
      name: 'Atlas',
      project: 'two',
      person: 'bo',
      notifications: true,
      confirmed: true,
      saved: true,
    })
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

function UnmountingProjectPicker() {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  const [project, setProject] = useState('')
  return (
    <>
      <Button ref={setAnchor} data-testid="external-project-trigger" onClick={() => setOpen(true)}>
        Choose project
      </Button>
      {open && (
        <SearchableSelect
          hideTrigger
          anchor={anchor}
          open
          onOpenChange={setOpen}
          value={project}
          onChange={value => {
            setProject(value)
            setOpen(false)
          }}
          options={[{ value: 'one', label: 'Project One' }]}
          testId="external-project-picker"
          accessibleLabel="Project"
          searchPlaceholder="Search projects"
          emptyLabel="No projects"
        />
      )}
      <output data-testid="selected-project">{project}</output>
    </>
  )
}

it('returns focus to the external trigger when selection unmounts the picker', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<UnmountingProjectPicker />))
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="external-project-trigger"]'
    )!
    await act(async () => trigger.click())
    await act(async () =>
      document
        .querySelector<HTMLElement>('[data-testid="external-project-picker-option-one"]')!
        .click()
    )
    expect(container.querySelector('[data-testid="selected-project"]')?.textContent).toBe('one')
    expect(document.activeElement).toBe(trigger)
    expect(document.querySelector('[data-testid="external-project-picker-menu"]')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

function KeyboardProjectSelect() {
  const [project, setProject] = useState('one')
  return (
    <>
      <SelectField
        accessibleLabel="Keyboard project"
        testId="keyboard-project"
        value={project}
        onChange={setProject}
        options={[
          { value: 'one', label: 'Project One' },
          { value: 'two', label: 'Project Two' },
          { value: 'blocked', label: 'Unavailable project', disabled: true },
        ]}
      />
      <output data-testid="keyboard-project-result">{project}</output>
    </>
  )
}

it('supports keyboard selection after a pointer open, skips disabled choices and dismisses with Escape', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<KeyboardProjectSelect />))
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="keyboard-project"]')!
    const press = async (key: string) =>
      act(async () => {
        trigger.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
          })
        )
      })
    await act(async () => {
      trigger.focus()
      trigger.click()
    })
    await vi.waitFor(() =>
      expect(
        document.querySelector('[data-testid="keyboard-project-menu"]')?.getAttribute('data-side')
      ).toMatch(/^(top|bottom)$/)
    )
    await press('End')
    await vi.waitFor(() =>
      expect(
        document
          .getElementById(trigger.getAttribute('aria-activedescendant') ?? '')
          ?.getAttribute('data-testid')
      ).toBe('keyboard-project-option-two')
    )
    await press('Enter')
    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="keyboard-project-result"]')?.textContent).toBe(
        'two'
      )
    )
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
    await act(async () => trigger.click())
    await vi.waitFor(() =>
      expect(
        document.querySelector('[data-testid="keyboard-project-menu"]')?.getAttribute('data-side')
      ).toMatch(/^(top|bottom)$/)
    )
    await press('Escape')
    await vi.waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'))
    expect(container.querySelector('[data-testid="keyboard-project-result"]')?.textContent).toBe(
      'two'
    )
    expect(document.activeElement).toBe(trigger)
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

it('lets caller CSS and Tailwind classes override PopoverContent defaults without losing Preflight border', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const controlPopupCss = readFileSync(resolve(__dirname, 'control-popup.css'), 'utf8')
  const style = document.createElement('style')
  // Mirror the real host stylesheet order (main.tsx):
  // 1. @wegent/collaboration/styles.css (control-popup.css)
  // 2. Host @import stylesheets (e.g. mobile-app.css) before @tailwind directives
  // 3. @tailwind base (Preflight)
  // 4. @tailwind utilities
  style.textContent = `
    ${controlPopupCss}
    .custom-popover {
      overflow: visible;
      overflow-y: visible;
      max-height: 480px;
      padding: 16px;
    }
    *, ::before, ::after {
      border-width: 0;
      border-style: solid;
    }
    .overflow-y-auto {
      overflow-y: auto;
    }
    .p-1 {
      padding: 0.25rem;
    }
  `
  document.head.append(style)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(
        <>
          <Popover open>
            <PopoverContent anchor={container} data-testid="default-popup-content">
              Default
            </PopoverContent>
          </Popover>
          <Popover open>
            <PopoverContent
              anchor={container}
              data-testid="custom-popup-content"
              className="custom-popover"
            >
              Custom
            </PopoverContent>
          </Popover>
          <Popover open>
            <PopoverContent
              anchor={container}
              data-testid="utility-override-popup-content"
              className="z-modal rounded-lg p-4 overflow-visible"
            >
              Utility
            </PopoverContent>
          </Popover>
        </>
      )
    )
    const defaultPopup = document.querySelector<HTMLElement>('[data-testid="default-popup-content"]')!
    const customPopup = document.querySelector<HTMLElement>('[data-testid="custom-popup-content"]')!
    const utilityPopup = document.querySelector<HTMLElement>(
      '[data-testid="utility-override-popup-content"]'
    )!

    const defaultStyle = getComputedStyle(defaultPopup)
    expect(defaultStyle.overflowY).toBe('auto')
    expect(defaultStyle.padding).toBe('0.25rem')
    expect(defaultStyle.borderTopWidth).toBe('1px')

    const customStyle = getComputedStyle(customPopup)
    expect(customStyle.overflowY).toBe('visible')
    expect(customStyle.maxHeight).toBe('480px')
    expect(customStyle.padding).toBe('16px')
    expect(customPopup.classList.contains('overflow-y-auto')).toBe(false)
    expect(customPopup.classList.contains('p-1')).toBe(false)
    expect(customPopup.classList.contains('z-system-popover')).toBe(false)

    expect(utilityPopup.classList.contains('z-modal')).toBe(true)
    expect(utilityPopup.classList.contains('rounded-lg')).toBe(true)
    expect(utilityPopup.classList.contains('z-system-popover')).toBe(false)
    expect(utilityPopup.classList.contains('rounded-xl')).toBe(false)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    style.remove()
  }
})
