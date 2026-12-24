// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { CollaborationParentLink } from '../platform/CollaborationSectionHeader'
import {
  CollaborationCollapsedSidebarControl,
  useCollaborationSidebarControl,
} from '../platform/CollaborationSidebarControl'
import { Folder } from 'lucide-react'
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react'
import { Button as ControlButton } from '../markdown/Button'
import { registerBoardCursorPolicy } from '../project-board/boardCursorPolicy'

export const ProjectWorkbenchMenu = createContext<ReactNode>(null)

export const ProjectWorkbenchContext = createContext<{
  projectsLabel: string
  openProjects(): void
} | null>(null)

export interface ProjectShellActionRefs {
  add: RefObject<HTMLButtonElement | null>
  search: RefObject<HTMLButtonElement | null>
}

export interface ProjectShellRenderContext {
  level: number
  showLabels: boolean
  actionRefs: ProjectShellActionRefs
}

export interface ProjectShellViewSwitcherContext {
  compact: boolean
  containerRef: Ref<HTMLElement>
  workbench?: boolean
}

export interface ProjectShellAssistantAction {
  icon: ReactNode
  label: string
  onClick(): void
  renderTooltip?(children: ReactNode, label: string): ReactNode
}

export interface ProjectShellProps {
  assistantAction?: ProjectShellAssistantAction
  assistantOpen: boolean
  backAction?: ReactNode
  boardView: boolean
  children: ReactNode
  dragRegion?: ReactNode
  embedded: boolean
  hasCreateAction: boolean
  sidebarCollapsed: boolean
  title: ReactNode
  compactTitle?: ReactNode
  titleIcon: ReactNode
  renderRightActions(context: ProjectShellRenderContext): ReactNode
  renderViewSwitcher(context: ProjectShellViewSwitcherContext): ReactNode
  viewSwitcherPlacement?: 'header' | 'below-header'
  searchPanel?: ReactNode
}

export interface ProjectShellResponsiveWidths {
  add: number
  assistant: number
  available: number
  search: number
  title: number
  viewSwitcher: number
}

export function resolveProjectShellLevel({
  assistantOpen,
  boardView,
  hasCreateAction,
  widths,
  viewSwitcherPlacement = 'header',
}: {
  assistantOpen: boolean
  boardView: boolean
  hasCreateAction: boolean
  widths: ProjectShellResponsiveWidths
  viewSwitcherPlacement?: 'header' | 'below-header'
}): number {
  const compactViewSwitcherWidth = 96
  const compactControlWidth = 48
  const overflowWidth = !assistantOpen || boardView ? compactControlWidth : 0
  const compactAddWidth = boardView && hasCreateAction ? compactControlWidth : 0

  const usedWidthAt = (candidateLevel: number): number => {
    let used = candidateLevel < 2 ? widths.title + 8 : 0
    if (viewSwitcherPlacement === 'header') {
      used += candidateLevel < 2 ? widths.viewSwitcher : compactViewSwitcherWidth
    }
    if (candidateLevel >= 2) return used + overflowWidth + compactAddWidth
    used += candidateLevel >= 1 && widths.search > 0 ? compactControlWidth : widths.search
    if (!assistantOpen) {
      used += candidateLevel >= 1 && widths.assistant > 0 ? compactControlWidth : widths.assistant
    }
    if (hasCreateAction) {
      used += candidateLevel >= 1 && widths.add > 0 ? compactControlWidth : widths.add
    }
    return used
  }

  let level = 0
  while (level < 2 && usedWidthAt(level) > widths.available) level += 1
  return level
}

export function ProjectShell({
  assistantAction,
  assistantOpen,
  backAction,
  boardView,
  children,
  dragRegion,
  embedded,
  hasCreateAction,
  renderRightActions,
  renderViewSwitcher,
  searchPanel,
  sidebarCollapsed,
  title,
  compactTitle,
  titleIcon,
  viewSwitcherPlacement = 'header',
}: ProjectShellProps) {
  const headerRef = useRef<HTMLElement>(null)
  const titleRef = useRef<HTMLDivElement>(null)
  const viewSwitcherRef = useRef<HTMLElement>(null)
  const assistantRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLButtonElement>(null)
  const addRef = useRef<HTMLButtonElement>(null)
  const rightActionsRef = useRef<HTMLDivElement>(null)
  const naturalWidthsRef = useRef({
    add: 0,
    assistant: 0,
    search: 0,
    title: 0,
    viewSwitcher: 0,
    additionalActions: 0,
  })
  const [level, setLevel] = useState(0)
  const [navigationCompact, setNavigationCompact] = useState(false)
  const sidebarControl = useCollaborationSidebarControl()
  const showSidebarExpand = Boolean(sidebarControl?.collapsed && sidebarControl.onExpand)
  const workbenchMenu = useContext(ProjectWorkbenchMenu)
  const projectNavigation = useContext(ProjectWorkbenchContext)
  const workbench = projectNavigation !== null
  const placement = workbench ? 'below-header' : viewSwitcherPlacement
  const separateNavigation = placement === 'below-header'
  const compactIdentity = !workbench && level >= 2
  const headerSwitcher = separateNavigation
    ? null
    : renderViewSwitcher({ compact: level >= 2, containerRef: viewSwitcherRef })
  const hasHeaderSwitcher = Boolean(headerSwitcher)

  useLayoutEffect(() => {
    if (boardView && headerRef.current) return registerBoardCursorPolicy(headerRef.current)
  }, [boardView])

  useLayoutEffect(() => {
    const header = headerRef.current
    const titleElement = titleRef.current
    if (!header || !titleElement) return

    const compute = () => {
      const width = header.clientWidth
      if (width <= 0) return
      setNavigationCompact(width < (workbench ? 640 : 720))
      const style = getComputedStyle(header)
      const sidebarToggleWidth = showSidebarExpand ? 36 : 0
      const availableWidth =
        width -
        (parseFloat(style.paddingLeft) || 0) -
        (parseFloat(style.paddingRight) || 0) -
        sidebarToggleWidth
      const rememberWidth = (
        key: keyof typeof naturalWidthsRef.current,
        element: HTMLElement | null
      ) => {
        const measured = element?.getBoundingClientRect().width ?? 0
        if (measured > naturalWidthsRef.current[key]) {
          naturalWidthsRef.current[key] = measured
        }
        return naturalWidthsRef.current[key] > 0 ? naturalWidthsRef.current[key] + 8 : 0
      }
      const titleWidth = rememberWidth('title', titleElement)
      const viewSwitcherWidth =
        placement === 'header' ? rememberWidth('viewSwitcher', viewSwitcherRef.current) : 0
      const assistantWidth = assistantOpen ? 0 : rememberWidth('assistant', assistantRef.current)
      const searchWidth = rememberWidth('search', searchRef.current)
      const addWidth = rememberWidth('add', addRef.current)
      const additionalActionsWidth = Math.max(
        naturalWidthsRef.current.additionalActions,
        (rightActionsRef.current?.getBoundingClientRect().width ?? 0) -
          (addRef.current?.getBoundingClientRect().width ?? 0) -
          (searchRef.current?.getBoundingClientRect().width ?? 0)
      )
      // Compact labels must not release the width that caused them to collapse.
      naturalWidthsRef.current.additionalActions = additionalActionsWidth
      setLevel(
        resolveProjectShellLevel({
          assistantOpen,
          boardView,
          hasCreateAction,
          viewSwitcherPlacement: placement,
          widths: {
            add: addWidth,
            assistant: assistantWidth,
            available: Math.max(0, availableWidth - additionalActionsWidth),
            search: searchWidth,
            title: titleWidth,
            viewSwitcher: viewSwitcherWidth,
          },
        })
      )
    }

    compute()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(compute)
    // Issue updates do not change header geometry. Measure only layout inputs.
    observer.observe(header)
    observer.observe(titleElement)
    if (rightActionsRef.current) observer.observe(rightActionsRef.current)
    if (assistantRef.current) observer.observe(assistantRef.current)
    if (hasHeaderSwitcher && viewSwitcherRef.current) observer.observe(viewSwitcherRef.current)
    return () => observer.disconnect()
  }, [
    assistantAction?.label,
    assistantOpen,
    boardView,
    embedded,
    hasCreateAction,
    hasHeaderSwitcher,
    level,
    placement,
    sidebarCollapsed,
    showSidebarExpand,
    workbench,
  ])

  const assistantButton =
    assistantAction && !assistantOpen && level < 2 ? (
      <ControlButton
        variant="outline"
        size="sm"
        ref={assistantRef}
        type="button"
        data-testid="cloud-project-ask-ai"
        aria-label={assistantAction.label}
        onClick={assistantAction.onClick}
        className="electron-titlebar-interactive-region relative z-10 ml-2 flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border bg-background px-3 text-sm font-medium text-text-primary transition hover:bg-muted"
      >
        {assistantAction.icon}
        {level < 1 ? assistantAction.label : null}
      </ControlButton>
    ) : null

  return (
    <>
      <header
        ref={headerRef}
        data-testid="cloud-project-header"
        className={`project-shell-header relative z-10 flex shrink-0 items-center border-b border-border bg-background pr-6 ${compactIdentity && compactTitle ? 'min-h-[52px] flex-wrap gap-y-2 py-2' : 'h-[52px]'} ${
          !embedded && sidebarCollapsed ? 'pl-[240px]' : 'pl-6'
        }`}
      >
        {dragRegion}
        {showSidebarExpand && (
          <CollaborationCollapsedSidebarControl className="relative z-10 mr-2" />
        )}
        {backAction}
        <div
          ref={titleRef}
          data-testid="cloud-project-header-title"
          className={`relative z-10 min-w-0 items-center ${!compactIdentity ? 'flex' : compactTitle ? 'order-last flex w-full basis-full' : 'hidden'}`}
        >
          {projectNavigation ? (
            <CollaborationParentLink
              icon={Folder}
              label={projectNavigation.projectsLabel}
              testId="project-shell-open-projects"
              onBack={projectNavigation.openProjects}
            />
          ) : !compactIdentity || !compactTitle ? (
            titleIcon
          ) : null}
          <span
            className={
              compactIdentity && compactTitle
                ? 'min-w-0 break-words text-sm font-medium'
                : 'ml-2 min-w-0 truncate text-base font-semibold'
            }
          >
            {compactIdentity && compactTitle ? compactTitle : title}
          </span>
        </div>
        {workbenchMenu}
        {headerSwitcher}
        <span className="flex-1" />
        {assistantAction?.renderTooltip && assistantButton
          ? assistantAction.renderTooltip(assistantButton, assistantAction.label)
          : assistantButton}
        <div
          ref={rightActionsRef}
          data-testid="cloud-project-header-actions"
          className="relative z-10 flex shrink-0 items-center gap-2 whitespace-nowrap"
        >
          {renderRightActions({
            actionRefs: {
              add: addRef,
              search: searchRef,
            },
            level,
            showLabels: level < 1,
          })}
        </div>
        {searchPanel}
      </header>
      {separateNavigation && (
        <div className="project-shell-view-navigation" data-testid="project-shell-view-navigation">
          {renderViewSwitcher({
            compact: navigationCompact,
            containerRef: viewSwitcherRef,
            workbench,
          })}
        </div>
      )}
      {children}
    </>
  )
}
