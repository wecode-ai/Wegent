// @vitest-environment jsdom

import { createCollaborationAppState, type CollaborationAppInput } from '../collaborationAppState'
import { collaborationMessages, createCollaborationTranslator } from '../i18n'
import {
  resolveCollaborationProjectViewNavigation,
  buildCollaborationProjectViewOptions,
  type ResolvedCollaborationProjectView,
} from './projectViewResolution'

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sdkSelectItems, sdkSelectValue } from '../test/selectControl'
import { ProjectWorkbench } from '../platform/CollaborationPrimaryNavigation'
import { groupedProjectViewMetadata } from '../workspace-header/projectViewNavigation'
import {
  CollaborationProjectViewShell,
  type CollaborationProjectViewShellProps,
  type CollaborationProjectViewExtension,
} from './CollaborationProjectViewShell'

const extensions: CollaborationProjectViewExtension[] = [
  {
    id: 'calendar',
    label: '日历',
    testId: 'calendar',
    content: 'calendar-content',
  },
  { id: 'gantt', label: '甘特', testId: 'gantt', content: 'gantt-content' },
  {
    id: 'milestones',
    label: '里程碑',
    testId: 'milestones',
    content: 'milestones-content',
    after: 'table',
  },
]
const props: CollaborationProjectViewShellProps = {
  project: { access_role: 'Owner' },
  view: 'board',
  labels: { board: '看板', table: '表格', files: '文件', manage: '项目设置' },
  testIds: { board: 'board', table: 'table', files: 'files', manage: 'manage' },
  slots: {
    board: 'board-content',
    table: 'table-content',
    files: 'files-content',
    manage: 'manage-content',
  },
  extensions,
  viewMetadata: groupedProjectViewMetadata,
  assistantOpen: false,
  embedded: true,
  hasCreateAction: false,
  sidebarCollapsed: false,
  title: 'Project',
  titleIcon: null,
  renderRightActions: () => null,
  onViewChange: vi.fn(),
}

type FixtureProps = CollaborationProjectViewShellProps & {
  onUnavailableView?(resolved: ResolvedCollaborationProjectView): void
}
let releaseOwner: (() => void) | undefined
let root: Root
let container: HTMLDivElement
let width = 900
let resize: () => void

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback
      }
      observe() {}
      disconnect() {}
    }
  )
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.dataset.testid === 'cloud-project-header' ? width : 0
  })
  width = 900
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  releaseOwner?.()
  releaseOwner = undefined
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function render(overrides: Partial<FixtureProps> = {}) {
  const { onUnavailableView, ...shell } = { ...props, ...overrides }
  const project = { id: 'fixture-project', ...shell.project } as CollaborationAppInput['project']
  const input: CollaborationAppInput = {
    api: {} as CollaborationAppInput['api'],
    project,
    projects: [],
    issues: [],
    host: {
      capabilities: {},
      location: { projectId: project!.id, issueId: null, view: shell.view },
      navigate: location => shell.onViewChange(location.view),
    },
    commands: {} as CollaborationAppInput['commands'],
    refreshProjectRequestKey: 0,
    messages: collaborationMessages.en,
    translate: createCollaborationTranslator('en'),
    acceptProjectOptions: () => {},
    projectViewNavigation: {
      ...resolveCollaborationProjectViewNavigation(shell),
      onUnavailableView,
    },
  }
  releaseOwner?.()
  const owner = createCollaborationAppState(input)
  act(() => {
    releaseOwner = owner.subscribe(input, () => {})
    root.render(<CollaborationProjectViewShell {...shell} />)
  })
}

describe('grouped project shell', () => {
  it('refreshes once when the project arrives after a refresh request', () => {
    const loadProjectSnapshot = vi.fn().mockResolvedValue(null)
    const input: CollaborationAppInput = {
      api: {} as CollaborationAppInput['api'],
      project: null,
      projects: [],
      issues: [],
      host: {
        capabilities: {},
        location: { projectId: 'fixture-project', issueId: null, view: 'board' },
        navigate: vi.fn(),
      },
      commands: { loadProjectSnapshot } as CollaborationAppInput['commands'],
      refreshProjectRequestKey: 1,
      messages: collaborationMessages.en,
      translate: createCollaborationTranslator('en'),
      acceptProjectOptions: () => {},
    }
    const owner = createCollaborationAppState(input)
    const releaseLoading = owner.subscribe(input, vi.fn())
    expect(loadProjectSnapshot).not.toHaveBeenCalled()

    const loaded = {
      ...input,
      project: { id: 'fixture-project', ...props.project } as CollaborationAppInput['project'],
    }
    const releaseLoaded = owner.subscribe(loaded, vi.fn())
    expect(loadProjectSnapshot).toHaveBeenCalledWith('fixture-project', { invalidate: true })
    const releaseUnchanged = owner.subscribe(loaded, vi.fn())
    expect(loadProjectSnapshot).toHaveBeenCalledTimes(1)
    releaseUnchanged()
    releaseLoaded()
    releaseLoading()
  })

  it.each(['grouped', 'partial', 'ungrouped'] as const)(
    'retains available extensions without their ordering anchor (%s)',
    metadataKind => {
      const viewMetadata =
        metadataKind === 'grouped'
          ? groupedProjectViewMetadata
          : metadataKind === 'partial'
            ? { board: groupedProjectViewMetadata.board }
            : undefined
      const options = buildCollaborationProjectViewOptions({
        project: props.project,
        labels: props.labels,
        testIds: props.testIds,
        enabledStandardViews: ['board', 'files', 'manage'],
        extensions,
        viewMetadata,
      })
      expect(options.map(option => option.id)).toEqual([
        'board',
        'calendar',
        'gantt',
        'files',
        'manage',
        'milestones',
      ])
      render({
        view: 'milestones',
        enabledStandardViews: ['board', 'files', 'manage'],
        viewMetadata,
      })
      expect(
        container
          .querySelector('[data-testid="milestones"]')
          ?.getAttribute(metadataKind === 'grouped' ? 'aria-selected' : 'aria-current')
      ).toBe(metadataKind === 'grouped' ? 'true' : 'page')
      expect(container.textContent).toContain('milestones-content')
    }
  )
  it('derives groups from metadata and keeps navigation outside the fixed-height header', () => {
    render({ view: 'calendar' })
    expect(container.textContent).toContain('calendar-content')
    const header = container.querySelector('[data-testid="cloud-project-header"]')!
    const navigation = container.querySelector('[data-testid="project-shell-view-navigation"]')!
    expect(header.contains(navigation)).toBe(false)
    expect(header.nextElementSibling).toBe(navigation)
    expect(navigation.querySelectorAll('.project-view-switcher-primary [role="tab"]')).toHaveLength(
      3
    )
    render({ view: 'board' })
    expect(navigation.querySelector('[data-testid="collaboration-project-secondary"]')).toBeNull()
    expect(container.textContent).toContain('board-content')
  })

  it.each([
    {
      view: 'manage',
      enabledStandardViews: ['board', 'table', 'files'],
      expected: 'files',
      content: 'files-content',
    },
    {
      view: 'calendar',
      extensions: extensions.filter(option => option.id !== 'calendar'),
      expected: 'gantt',
      content: 'gantt-content',
    },
    {
      view: 'milestones',
      extensions: extensions.filter(option => option.id !== 'milestones'),
      expected: 'gantt',
      content: 'gantt-content',
    },
    {
      view: 'manage',
      project: { access_role: 'RestrictedAnalyst' },
      expected: 'board',
      content: 'board-content',
    },
  ] as const)('resolves unavailable $view to $expected without changing the host URL', scenario => {
    const onViewChange = vi.fn()
    const onUnavailableView = vi.fn()
    const { expected, content, ...overrides } = scenario
    render({
      ...overrides,
      extensions: 'extensions' in overrides ? [...overrides.extensions] : extensions,
      onViewChange,
      onUnavailableView,
    })
    expect(container.textContent).toContain(content)
    expect(onViewChange).not.toHaveBeenCalled()
    expect(onUnavailableView).toHaveBeenCalledWith({
      view: expected,
      content,
      viewChanged: true,
    })
    if (expected === 'board') {
      expect(container.querySelector('[data-testid="collaboration-tab-admin"]')).toBeNull()
      expect(container.textContent).not.toContain('manage-content')
      expect(container.textContent).not.toContain('files-content')
    }
  })

  it('filters unsupported capabilities while retaining a supported empty view', () => {
    render({
      view: 'gantt',
      extensions: extensions.map(option =>
        option.id === 'milestones' ? { ...option, available: false } : option
      ),
    })
    expect(container.querySelector('[data-testid="milestones"]')).toBeNull()
    render({
      view: 'milestones',
      extensions: extensions.map(option =>
        option.id === 'milestones' ? { ...option, content: 'empty-milestones' } : option
      ),
    })
    expect(
      container.querySelector('[data-testid="milestones"]')?.getAttribute('aria-selected')
    ).toBe('true')
    expect(container.textContent).toContain('empty-milestones')
  })

  it('switches at 720px and responds to a resized project container', () => {
    width = 720
    render({ view: 'gantt' })
    expect(container.querySelector('.project-view-switcher-tabs')).not.toBeNull()
    width = 719
    act(() => resize())
    expect(container.querySelector('.project-view-switcher-tabs')).toBeNull()
    expect(container.querySelector('[data-testid="collaboration-compact-trigger"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="calendar"]')).not.toBeNull()
    width = 720
    act(() => resize())
    expect(container.querySelector('.project-view-switcher-tabs')).not.toBeNull()
  })

  it('preserves flat order, placement and host state correction without metadata', () => {
    const onViewChange = vi.fn()
    render({
      viewMetadata: undefined,
      view: 'manage',
      project: { access_role: 'RestrictedAnalyst' },
      onViewChange,
    })
    expect(onViewChange).toHaveBeenCalledWith('board')
    expect(container.querySelector('[data-testid="project-shell-view-navigation"]')).toBeNull()
    render({ viewMetadata: undefined })
    const header = container.querySelector('[data-testid="cloud-project-header"]')!
    expect([...header.querySelectorAll('nav button')].map(button => button.textContent)).toEqual([
      '看板',
      '日历',
      '甘特',
      '表格',
      '里程碑',
      '文件',
      '项目设置',
    ])
  })

  it('keeps only accessible project views when the workbench changes size', async () => {
    const onViewChange = vi.fn()
    const navigate = vi.fn()
    const shell = (
      <ProjectWorkbench
        domain="local"
        projectsLabel="项目"
        host={{
          navigate,
          capabilities: {
            automation: false,
            dingtalkAitable: false,
            projectNavigation: 'projects',
            workspaceLocations: ['local', 'cloud'],
          },
        }}
      >
        <CollaborationProjectViewShell
          {...props}
          titleIcon={<span>44</span>}
          project={{ access_role: 'RestrictedAnalyst' }}
          viewMetadata={undefined}
          view="gantt"
          onViewChange={onViewChange}
        />
      </ProjectWorkbench>
    )
    act(() => root.render(shell))
    expect(container.querySelector('[data-testid="cloud-project-header-title"]')?.textContent).toBe(
      '项目Project'
    )
    const availableViews = ['board', 'table', 'calendar', 'gantt', 'milestones']
    expect(
      [...container.querySelectorAll<HTMLElement>('[role="tab"]')].map(tab => tab.dataset.testid)
    ).toEqual(availableViews)
    width = 600
    act(() => resize())
    const select = container.querySelector<HTMLElement>(
      '[data-testid="collaboration-project-view-select"]'
    )!
    expect(await sdkSelectValue(select)).toBe('gantt')
    expect((await sdkSelectItems(select)).map(item => item.value)).toEqual(availableViews)
    expect(onViewChange).not.toHaveBeenCalled()
    await sdkSelectValue(select, 'table')
    expect(onViewChange).toHaveBeenCalledWith('table')
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="project-shell-open-projects"]')!
        .click()
    )
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        rootView: 'projects',
        collaborationDomain: 'local',
        workspaceId: null,
        projectId: null,
        issueId: null,
      })
    )
  })
})
