import {
  findModelForSelection,
  modelSelectionFromRuntimeHandle,
} from '@wegent/chat-core/runtime-model-selection'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'

import { ActionMenu } from '@/components/common/ActionMenu'
import { WorkbenchSplitActionsPortal } from '@/components/topnav/TitlebarActionsPortal'
import { TitlebarTooltip } from '@/components/topnav/TitlebarTooltip'
import { useRuntimeTaskLifecycle } from '@/features/workbench/runtimeTaskLifecycle'
import { truncateRuntimeTaskTitle } from '@/features/workbench/workbenchRuntimeHelpers'
import { getRuntimeTaskChatScopeKey } from '@/features/workbench/workbenchProviderHelpers'
import {
  WORKBENCH_COMPOSER_FOCUS_EVENT,
  type WorkbenchComposerFocusDetail,
} from '@/lib/workbenchComposerFocus'
import { useTranslation } from '@/hooks/useTranslation'
import { CONVERSATION_FIND_OPENED_EVENT } from '@/lib/embedded-browser'
import { cn } from '@/lib/utils'
import type { DeviceInfo, RuntimeWorkListResponse, UnifiedModel } from '@/types/api'
import {
  Resizable,
  ResizableHandle,
  ResizablePanel,
} from '@wegent/collaboration/controls/Resizable'
import { useDOMEvent, useWindowEvent } from '@wegent/collaboration/dom-events'
import {
  Columns2,
  Focus,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelTop,
  Square,
  X,
} from 'lucide-react'
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  WORKBENCH_SIDEBAR_PANE_DRAG_END_EVENT,
  WORKBENCH_SIDEBAR_PANE_DRAG_START_EVENT,
  type WorkbenchSidebarPaneDragData,
  type WorkbenchSidebarPaneDragEndData,
} from './workbenchPaneDrag'
import {
  getWorkbenchPaneKey,
  indexRuntimeWorkbenchPanes,
  workbenchPanesShareTask,
  type WorkbenchPaneIdentity,
} from './workbenchPaneIdentity'
import {
  WorkbenchPaneHost,
  WorkbenchPanePortal,
  type WorkbenchPanePresentation,
} from './workbenchPanePresentation'
import styles from './workbenchPaneStack.module.css'
import {
  collectWorkbenchPaneKeys,
  collectWorkbenchPanes,
  findWorkbenchPane,
  type WorkbenchLayoutNode,
  type WorkbenchLayoutState,
  type WorkbenchPaneNode,
  type WorkbenchSplitDirection,
  type WorkbenchSplitNode,
} from './workbenchSplitLayout'

const PANE_HEADER_BUTTON_CLASS =
  'inline-flex size-7 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-muted hover:text-text-primary'

const MIN_PANE_WIDTH = 320
const MIN_PANE_HEIGHT = 240

interface SplitWorkbenchPaneStackProps {
  devices?: DeviceInfo[]
  activePane: WorkbenchPaneIdentity
  layout: WorkbenchLayoutState
  models?: UnifiedModel[]
  showWorkbenchBackground: boolean
  validRuntimeKeys: string[]
  retainedResourceKeys?: string[]
  activeTestId: string | null
  workbenchVisible: boolean
  resolvePane: (paneKey: string) => WorkbenchPaneIdentity | null
  runtimeWork: RuntimeWorkListResponse | null
  onPaneFocus: (pane: WorkbenchPaneIdentity) => void
  onLayoutFocus: (paneId: string) => void
  onLayoutClose: (paneId: string) => WorkbenchLayoutState
  onLayoutSplit: (paneId: string, direction: WorkbenchSplitDirection) => void
  onLayoutPlace: (
    paneKey: string,
    paneId: string,
    position: 'center' | WorkbenchSplitDirection
  ) => void
  onLayoutSizesChange: (splitId: string, sizes: Record<string, number>) => void
  renderPane: (pane: WorkbenchPaneIdentity) => ReactNode
}

const PaneTitleContext = createContext<{
  runtimeWork: RuntimeWorkListResponse | null
  modelsByName: ReadonlyMap<string, UnifiedModel[]>
} | null>(null)

function usePaneTitleData() {
  const value = useContext(PaneTitleContext)
  if (!value) throw new Error('WorkbenchPaneTitle requires PaneTitleContext')
  return value
}

interface DropTarget {
  paneId: string
  position: 'center' | WorkbenchSplitDirection
}

interface LayoutLabels {
  paneMenu: string
  splitLeft: string
  splitRight: string
  splitUp: string
  splitDown: string
  closePane: string
  focusTask: string
  restoreSplit: string
  emptyTitle: string
  emptyDescription: string
  resize: string
  dropLeft: string
  dropRight: string
  dropUp: string
  dropDown: string
  dropCenter: string
}

export function SplitWorkbenchPaneStack({
  devices = [],
  activePane,
  layout,
  models,
  showWorkbenchBackground,
  validRuntimeKeys,
  retainedResourceKeys = [],
  activeTestId,
  workbenchVisible,
  resolvePane,
  runtimeWork,
  onPaneFocus,
  onLayoutFocus,
  onLayoutClose,
  onLayoutSplit,
  onLayoutPlace,
  onLayoutSizesChange,
  renderPane,
}: SplitWorkbenchPaneStackProps) {
  const { t } = useTranslation()
  const taskModelsByName = useMemo(() => {
    const index = new Map<string, UnifiedModel[]>()
    for (const model of models ?? []) {
      const matches = index.get(model.name)
      if (matches) matches.push(model)
      else index.set(model.name, [model])
    }
    return index
  }, [models])
  const paneTitleData = useMemo(
    () => ({ runtimeWork, modelsByName: taskModelsByName }),
    [runtimeWork, taskModelsByName]
  )
  const activeKey = getWorkbenchPaneKey(activePane)
  const [paneResources, setPaneResources] = useState(() => ({
    signature: '',
    mountKeys: new WeakMap<HTMLDivElement, string>(),
    panes: new Map<string, WorkbenchPaneIdentity>(),
    hosts: new Map<string, HTMLDivElement>(),
  }))
  const sidebarDragActiveRef = useRef(false)
  paneResources.panes.set(activeKey, activePane)
  const [draggedPaneKey, setDraggedPaneKey] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null)
  const [focusedViewPaneId, setFocusedViewPaneId] = useState<string | null>(null)

  const labels: LayoutLabels = {
    paneMenu: t('workbench.split_pane_menu', '分屏操作'),
    splitLeft: t('workbench.split_left', '向左分屏'),
    splitRight: t('workbench.split_right', '向右分屏'),
    splitUp: t('workbench.split_up', '向上分屏'),
    splitDown: t('workbench.split_down', '向下分屏'),
    closePane: t('workbench.close_split_pane', '关闭分屏'),
    focusTask: t('workbench.focus_split_task', '单独查看此任务'),
    restoreSplit: t('workbench.restore_split_view', '返回分屏'),
    emptyTitle: t('workbench.split_empty_title', '选择一个任务'),
    emptyDescription: t(
      'workbench.split_empty_description',
      '从左侧任务列表拖入一个任务，或点击任务在此处打开'
    ),
    resize: t('workbench.resize_split_panes', '调整分屏大小'),
    dropLeft: t('workbench.drop_left', '左侧'),
    dropRight: t('workbench.drop_right', '右侧'),
    dropUp: t('workbench.drop_up', '上方'),
    dropDown: t('workbench.drop_down', '下方'),
    dropCenter: t('workbench.drop_center', '当前区域'),
  }

  const resolveCachedPane = useCallback(
    (paneKey: string) => {
      const cached = paneResources.panes.get(paneKey)
      if (cached) return cached
      const resolved = resolvePane(paneKey)
      if (resolved && getWorkbenchPaneKey(resolved) === paneKey) {
        paneResources.panes.set(paneKey, resolved)
      }
      return resolved
    },
    [paneResources.panes, resolvePane]
  )

  const getPaneHost = (paneKey: string) => {
    const cached = paneResources.hosts.get(paneKey)
    if (cached) return cached
    const pane = paneResources.panes.get(paneKey)
    const previous = [...paneResources.hosts].find(([key]) => {
      const previousPane = paneResources.panes.get(key)
      return (
        !mountedPaneKeys.includes(key) &&
        pane &&
        previousPane &&
        workbenchPanesShareTask(previousPane, pane, devices)
      )
    })
    if (previous) {
      const [key, host] = previous
      paneResources.hosts.delete(key)
      paneResources.panes.delete(key)
      paneResources.hosts.set(paneKey, host)
      host.dataset.workbenchPaneHost = paneKey
      return host
    }
    if (typeof document === 'undefined') return null
    const host = document.createElement('div')
    host.className = 'h-full min-h-0 min-w-0'
    host.dataset.workbenchPaneHost = paneKey
    paneResources.hosts.set(paneKey, host)
    paneResources.mountKeys.set(host, crypto.randomUUID())
    return host
  }

  const panes = collectWorkbenchPanes(layout.root)
  const splitMode = panes.length > 1
  const layoutPaneKeys = collectWorkbenchPaneKeys(layout.root)
  const retainedPaneKeys = retainedResourceKeys.filter(
    key =>
      !layoutPaneKeys.includes(key) &&
      (!key.startsWith('runtime:') || validRuntimeKeys.includes(key))
  )
  const mountedPaneKeys = [...layoutPaneKeys, ...retainedPaneKeys]
  const mountedPaneKeySignature = mountedPaneKeys.join('\u0000')
  const focusedViewPane =
    focusedViewPaneId === null ? null : findWorkbenchPane(layout.root, focusedViewPaneId)
  const effectiveFocusedViewPaneId = focusedViewPane?.id ?? null
  const visibleRoot = focusedViewPane ?? layout.root
  const layoutMinimum = visibleRoot.type === 'split' ? getLayoutMinimum(visibleRoot) : null
  const presentations = collectPanePresentations(
    layout,
    workbenchVisible,
    effectiveFocusedViewPaneId,
    retainedPaneKeys
  )

  if (paneResources.signature !== mountedPaneKeySignature) {
    for (const key of mountedPaneKeys) {
      resolveCachedPane(key)
      getPaneHost(key)
    }
    const retainedKeys = new Set(mountedPaneKeys)
    // Host refs detach native nodes on commit. Hidden panes remain in the retained set.
    setPaneResources({
      signature: mountedPaneKeySignature,
      mountKeys: paneResources.mountKeys,
      panes: new Map([...paneResources.panes].filter(([key]) => retainedKeys.has(key))),
      hosts: new Map([...paneResources.hosts].filter(([key]) => retainedKeys.has(key))),
    })
  }

  useDOMEvent<CustomEvent<WorkbenchComposerFocusDetail>>(
    'window',
    WORKBENCH_COMPOSER_FOCUS_EVENT,
    event => {
      const address = activePane.currentRuntimeTask
      if (!address || event.detail?.scopeKey !== getRuntimeTaskChatScopeKey(address)) return
      paneResources.hosts
        .get(activeKey)
        ?.closest<HTMLElement>('section[data-focused="true"]')
        ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    },
    { enabled: workbenchVisible && splitMode }
  )

  useWindowEvent(
    'keydown',
    event => {
      if (event.key === 'Escape' && !event.defaultPrevented) setFocusedViewPaneId(null)
    },
    { enabled: Boolean(effectiveFocusedViewPaneId) }
  )

  const focusPane = useCallback(
    (paneId: string) => {
      const node = findWorkbenchPane(layout.root, paneId)
      if (!node?.paneKey) return
      const pane = resolveCachedPane(node.paneKey)
      if (!pane) return
      onLayoutFocus(paneId)
      onPaneFocus(pane)
    },
    [layout.root, onLayoutFocus, onPaneFocus, resolveCachedPane]
  )

  const closePane = useCallback(
    (paneId: string) => {
      setFocusedViewPaneId(current => (current === paneId ? null : current))
      const next = onLayoutClose(paneId)
      const nextNode = findWorkbenchPane(next.root, next.focusedPaneId)
      const nextPane = nextNode?.paneKey ? resolveCachedPane(nextNode.paneKey) : null
      if (nextPane) queueMicrotask(() => onPaneFocus(nextPane))
    },
    [onLayoutClose, onPaneFocus, resolveCachedPane, setFocusedViewPaneId]
  )

  const splitPane = useCallback(
    (paneId: string, direction: WorkbenchSplitDirection) => {
      setFocusedViewPaneId(null)
      onLayoutSplit(paneId, direction)
    },
    [onLayoutSplit, setFocusedViewPaneId]
  )

  const placeTask = useCallback(
    (paneKey: string, target: DropTarget) => {
      const pane = resolveCachedPane(paneKey)
      if (!pane) return
      setFocusedViewPaneId(null)
      onLayoutPlace(paneKey, target.paneId, target.position)
      queueMicrotask(() => onPaneFocus(pane))
    },
    [onLayoutPlace, onPaneFocus, resolveCachedPane, setFocusedViewPaneId]
  )

  const readDropTarget = (clientX: number, clientY: number): DropTarget | null => {
    const element = document
      .elementsFromPoint(clientX, clientY)
      .map(candidate => candidate.closest<HTMLElement>('[data-workbench-pane-drop-target="true"]'))
      .find((candidate): candidate is HTMLElement => candidate !== null)
    const paneId = element?.dataset.workbenchPaneId
    const position = element?.dataset.workbenchPaneDropPosition as
      | DropTarget['position']
      | undefined
    return paneId && position ? { paneId, position } : null
  }
  const handleDragStart = (event: Event) => {
    const detail = (event as CustomEvent<WorkbenchSidebarPaneDragData>).detail
    if (!detail?.paneKey) return
    sidebarDragActiveRef.current = true
    setDraggedPaneKey(detail.paneKey)
  }
  const handleDragMove = (event: PointerEvent) => {
    if (!sidebarDragActiveRef.current) return
    setDropTarget(readDropTarget(event.clientX, event.clientY))
  }
  const handleDragEnd = (event: Event) => {
    const detail = (event as CustomEvent<WorkbenchSidebarPaneDragEndData | null>).detail
    sidebarDragActiveRef.current = false
    const target = detail ? readDropTarget(detail.clientX, detail.clientY) : null
    if (detail && target) {
      detail.handled = true
      placeTask(detail.paneKey, target)
    }
    setDraggedPaneKey(null)
    setDropTarget(null)
  }
  useDOMEvent('window', WORKBENCH_SIDEBAR_PANE_DRAG_START_EVENT, handleDragStart)
  useWindowEvent('pointermove', handleDragMove, { capture: true })
  useDOMEvent('window', WORKBENCH_SIDEBAR_PANE_DRAG_END_EVENT, handleDragEnd)

  return (
    <PaneTitleContext.Provider value={paneTitleData}>
      {presentations.map(({ paneKey, ...presentation }) => {
        const pane = resolveCachedPane(paneKey)
        const host = getPaneHost(paneKey)
        if (!pane || !host) return null
        return (
          <WorkbenchPanePortal
            key={paneResources.mountKeys.get(host)}
            pane={pane}
            host={host}
            renderPane={renderPane}
            {...presentation}
          />
        )
      })}
      {workbenchVisible && !splitMode && panes[0] ? (
        <WorkbenchSplitActionsPortal>
          <WorkbenchPaneMenu
            paneId={panes[0].id}
            canClose={false}
            labels={labels}
            onSplit={splitPane}
            onClose={closePane}
          />
        </WorkbenchSplitActionsPortal>
      ) : null}
      <div
        className="relative min-h-0 min-w-0 flex-1 overflow-auto"
        data-testid="workbench-split-layout"
        data-focused-pane={effectiveFocusedViewPaneId ?? undefined}
      >
        <div
          className="h-full w-full"
          style={
            layoutMinimum
              ? { minWidth: layoutMinimum.width, minHeight: layoutMinimum.height }
              : undefined
          }
        >
          <WorkbenchLayoutRenderer
            node={visibleRoot}
            canonicalLayout={layout}
            showWorkbenchBackground={showWorkbenchBackground}
            totalPanes={panes.length}
            activeTestId={activeTestId}
            dragged={draggedPaneKey !== null}
            dropTarget={dropTarget}
            resolvePane={resolveCachedPane}
            getPaneHost={getPaneHost}
            labels={labels}
            focusedViewPaneId={effectiveFocusedViewPaneId}
            onFocus={focusPane}
            onClose={closePane}
            onSplit={splitPane}
            onToggleFocusedView={paneId =>
              setFocusedViewPaneId(current => (current === paneId ? null : paneId))
            }
            onSizesChanged={onLayoutSizesChange}
          />
        </div>
      </div>
    </PaneTitleContext.Provider>
  )
}

function collectPanePresentations(
  layout: WorkbenchLayoutState,
  workbenchVisible: boolean,
  focusedViewPaneId: string | null,
  retainedPaneKeys: string[]
): Array<WorkbenchPanePresentation & { paneKey: string }> {
  const split = collectWorkbenchPanes(layout.root).length > 1
  const visiblePresentations = collectWorkbenchPanes(layout.root).flatMap(pane => {
    if (!pane.paneKey) return []
    const visible = focusedViewPaneId === null || focusedViewPaneId === pane.id
    return [
      {
        paneKey: pane.paneKey,
        paneId: pane.id,
        visible: workbenchVisible && visible,
        focused: visible && layout.focusedPaneId === pane.id,
        headerActionsPortalId: split ? `workbench-pane-header-actions-${pane.id}` : null,
      },
    ]
  })
  return [
    ...visiblePresentations,
    ...retainedPaneKeys.map(paneKey => ({
      paneKey,
      paneId: `retained:${paneKey}`,
      visible: false,
      focused: false,
      headerActionsPortalId: null,
    })),
  ]
}

const layoutMinimums = new WeakMap<WorkbenchLayoutNode, { width: number; height: number }>()

function getLayoutMinimum(node: WorkbenchLayoutNode): { width: number; height: number } {
  if (node.type === 'pane') return { width: MIN_PANE_WIDTH, height: MIN_PANE_HEIGHT }
  const cached = layoutMinimums.get(node)
  if (cached) return cached
  const sizes = node.children.map(getLayoutMinimum)
  const horizontal = node.orientation === 'horizontal'
  const minimum = {
    width: horizontal
      ? sizes.reduce((sum, size) => sum + size.width, sizes.length - 1)
      : Math.max(...sizes.map(size => size.width)),
    height: horizontal
      ? Math.max(...sizes.map(size => size.height))
      : sizes.reduce((sum, size) => sum + size.height, sizes.length - 1),
  }
  layoutMinimums.set(node, minimum)
  return minimum
}

function WorkbenchLayoutRenderer({
  node,
  canonicalLayout,
  showWorkbenchBackground,
  totalPanes,
  activeTestId,
  dragged,
  dropTarget,
  resolvePane,
  getPaneHost,
  labels,
  focusedViewPaneId,
  onFocus,
  onClose,
  onSplit,
  onToggleFocusedView,
  onSizesChanged,
}: {
  node: WorkbenchLayoutNode
  canonicalLayout: WorkbenchLayoutState
  showWorkbenchBackground: boolean
  totalPanes: number
  activeTestId: string | null
  dragged: boolean
  dropTarget: DropTarget | null
  resolvePane: (paneKey: string) => WorkbenchPaneIdentity | null
  getPaneHost: (paneKey: string) => HTMLDivElement | null
  labels: LayoutLabels
  focusedViewPaneId: string | null
  onFocus: (paneId: string) => void
  onClose: (paneId: string) => void
  onSplit: (paneId: string, direction: WorkbenchSplitDirection) => void
  onToggleFocusedView: (paneId: string) => void
  onSizesChanged: (splitId: string, sizes: Record<string, number>) => void
}) {
  if (node.type === 'pane') {
    return (
      <WorkbenchPaneView
        pane={node}
        showWorkbenchBackground={showWorkbenchBackground}
        focused={canonicalLayout.focusedPaneId === node.id}
        focusedView={focusedViewPaneId === node.id}
        totalPanes={totalPanes}
        activeTestId={activeTestId}
        dragged={dragged}
        dropTarget={dropTarget}
        resolvePane={resolvePane}
        getPaneHost={getPaneHost}
        labels={labels}
        onFocus={onFocus}
        onClose={onClose}
        onSplit={onSplit}
        onToggleFocusedView={onToggleFocusedView}
      />
    )
  }

  return (
    <Resizable
      id={node.id}
      orientation={node.orientation}
      defaultLayout={node.sizes}
      onLayoutCommit={(sizes, details) => {
        if (details.reason !== 'resize') {
          onSizesChanged(
            node.id,
            Object.fromEntries(node.children.map((child, index) => [child.id, sizes[index]]))
          )
        }
      }}
      className="relative h-full w-full"
    >
      {node.children.map((child, index) => (
        <LayoutPanel key={child.id} child={child} index={index} split={node} labels={labels}>
          <WorkbenchLayoutRenderer
            node={child}
            canonicalLayout={canonicalLayout}
            showWorkbenchBackground={showWorkbenchBackground}
            totalPanes={totalPanes}
            activeTestId={activeTestId}
            dragged={dragged}
            dropTarget={dropTarget}
            resolvePane={resolvePane}
            getPaneHost={getPaneHost}
            labels={labels}
            focusedViewPaneId={focusedViewPaneId}
            onFocus={onFocus}
            onClose={onClose}
            onSplit={onSplit}
            onToggleFocusedView={onToggleFocusedView}
            onSizesChanged={onSizesChanged}
          />
        </LayoutPanel>
      ))}
    </Resizable>
  )
}

function LayoutPanel({
  child,
  index,
  split,
  labels,
  children,
}: {
  child: WorkbenchLayoutNode
  index: number
  split: WorkbenchSplitNode
  labels: LayoutLabels
  children: ReactNode
}) {
  return (
    <>
      {index > 0 ? (
        <ResizableHandle
          data-testid={`workbench-split-separator-${split.id}-${index}`}
          aria-label={labels.resize}
          className={cn(
            'group/separator relative z-critical shrink-0 bg-border/60 outline-none after:absolute after:inset-[-3px]',
            split.orientation === 'horizontal' ? 'w-px cursor-col-resize' : 'h-px cursor-row-resize'
          )}
        />
      ) : null}
      <ResizablePanel
        id={child.id}
        defaultSize={`${split.sizes[index] ?? 100 / split.children.length}%`}
        minSize={
          split.orientation === 'horizontal'
            ? `${getLayoutMinimum(child).width}px`
            : `${getLayoutMinimum(child).height}px`
        }
        className="relative min-h-0 min-w-0 overflow-hidden"
      >
        {children}
      </ResizablePanel>
    </>
  )
}

function WorkbenchPaneView({
  pane,
  showWorkbenchBackground,
  focused,
  focusedView,
  totalPanes,
  activeTestId,
  dragged,
  dropTarget,
  resolvePane,
  getPaneHost,
  labels,
  onFocus,
  onClose,
  onSplit,
  onToggleFocusedView,
}: {
  pane: WorkbenchPaneNode
  showWorkbenchBackground: boolean
  focused: boolean
  focusedView: boolean
  totalPanes: number
  activeTestId: string | null
  dragged: boolean
  dropTarget: DropTarget | null
  resolvePane: (paneKey: string) => WorkbenchPaneIdentity | null
  getPaneHost: (paneKey: string) => HTMLDivElement | null
  labels: LayoutLabels
  onFocus: (paneId: string) => void
  onClose: (paneId: string) => void
  onSplit: (paneId: string, direction: WorkbenchSplitDirection) => void
  onToggleFocusedView: (paneId: string) => void
}) {
  const identity = pane.paneKey ? resolvePane(pane.paneKey) : null
  const host = pane.paneKey ? getPaneHost(pane.paneKey) : null
  // Portal content bubbles through a different React tree from the pane header.
  useDOMEvent(host, 'pointerdown', () => onFocus(pane.id), {
    capture: true,
    enabled: !focused,
  })
  useDOMEvent(host, CONVERSATION_FIND_OPENED_EVENT, () => onFocus(pane.id), { enabled: !focused })
  const revealFocusedPane = useCallback((element: HTMLElement | null) => {
    if (!element) return
    const frame = requestAnimationFrame(() =>
      element.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    )
    return () => cancelAnimationFrame(frame)
  }, [])
  return (
    <section
      ref={focused && totalPanes > 1 ? revealFocusedPane : undefined}
      data-testid={`workbench-pane-${pane.id}`}
      data-focused={focused ? 'true' : 'false'}
      className={cn(
        styles.paneGroup,
        'relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
        showWorkbenchBackground ? 'bg-transparent' : 'bg-background'
      )}
      onPointerDown={event => {
        if (!focused && !host?.contains(event.target as Node)) onFocus(pane.id)
      }}
    >
      {totalPanes > 1 ? (
        <div
          className={cn(
            'flex h-[38px] shrink-0 items-center gap-1 border-b border-border/50 bg-background/95 pl-3',
            focused && 'shadow-[inset_0_2px_0_0_hsl(var(--primary)/0.65)]'
          )}
        >
          <WorkbenchPaneTitle
            paneId={pane.id}
            identity={identity}
            emptyTitle={labels.emptyTitle}
            onFocus={onFocus}
          />
          <div
            id={`workbench-pane-header-actions-${pane.id}`}
            data-testid={`workbench-pane-header-actions-${pane.id}`}
            className={cn(
              styles.paneHeaderActions,
              'flex h-full min-w-0 shrink-0 items-center gap-1 overflow-hidden'
            )}
          />
          <TitlebarTooltip label={focusedView ? labels.restoreSplit : labels.focusTask} align="end">
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={`workbench-focus-pane-${pane.id}`}
              aria-label={focusedView ? labels.restoreSplit : labels.focusTask}
              aria-pressed={focusedView}
              onClick={() => onToggleFocusedView(pane.id)}
              className={cn(
                PANE_HEADER_BUTTON_CLASS,
                'aria-pressed:bg-muted aria-pressed:text-text-primary'
              )}
            >
              {focusedView ? <Columns2 className="h-4 w-4" /> : <Focus className="h-4 w-4" />}
            </ControlButton>
          </TitlebarTooltip>
          <WorkbenchPaneMenu
            paneId={pane.id}
            canClose={totalPanes > 1}
            labels={labels}
            onSplit={onSplit}
            onClose={onClose}
          />
          <TitlebarTooltip label={labels.closePane} align="end">
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={`workbench-close-pane-${pane.id}`}
              aria-label={labels.closePane}
              onClick={() => onClose(pane.id)}
              className={cn(PANE_HEADER_BUTTON_CLASS, 'mr-1')}
            >
              <X className="h-4 w-4" />
            </ControlButton>
          </TitlebarTooltip>
        </div>
      ) : null}
      <div className={cn(styles.paneContent, 'relative min-h-0 min-w-0 flex-1 overflow-hidden')}>
        {host ? (
          <div
            data-active-workbench-pane={focused && activeTestId ? 'true' : 'false'}
            data-testid={focused ? activeTestId : undefined}
            className="h-full min-h-0 min-w-0"
          >
            <WorkbenchPaneHost host={host} />
          </div>
        ) : (
          <div
            data-testid={`workbench-empty-pane-${pane.id}`}
            className="flex h-full flex-col items-center justify-center gap-1 px-6 text-center"
          >
            <p className="text-base font-medium text-text-primary">{labels.emptyTitle}</p>
            <p className="max-w-72 text-sm text-text-secondary">{labels.emptyDescription}</p>
          </div>
        )}
      </div>
      {dragged ? (
        <WorkbenchPaneDropTargets
          paneId={pane.id}
          labels={labels}
          activePosition={dropTarget?.paneId === pane.id ? dropTarget.position : null}
        />
      ) : null}
    </section>
  )
}

function WorkbenchPaneMenu({
  paneId,
  canClose,
  labels,
  onSplit,
  onClose,
}: {
  paneId: string
  canClose: boolean
  labels: LayoutLabels
  onSplit: (paneId: string, direction: WorkbenchSplitDirection) => void
  onClose: (paneId: string) => void
}) {
  return (
    <ActionMenu
      ariaLabel={labels.paneMenu}
      testId={`workbench-pane-menu-${paneId}`}
      placement="bottom-end"
      density="dense"
      triggerClassName="flex items-center justify-center rounded-md text-text-secondary hover:bg-muted hover:text-text-primary"
      items={[
        {
          label: labels.splitLeft,
          icon: PanelLeft,
          testId: `workbench-split-left-${paneId}`,
          onSelect: () => onSplit(paneId, 'left'),
        },
        {
          label: labels.splitRight,
          icon: PanelRight,
          testId: `workbench-split-right-${paneId}`,
          onSelect: () => onSplit(paneId, 'right'),
        },
        {
          label: labels.splitUp,
          icon: PanelTop,
          testId: `workbench-split-up-${paneId}`,
          onSelect: () => onSplit(paneId, 'up'),
        },
        {
          label: labels.splitDown,
          icon: PanelBottom,
          testId: `workbench-split-down-${paneId}`,
          onSelect: () => onSplit(paneId, 'down'),
        },
        {
          label: labels.closePane,
          icon: X,
          testId: `workbench-close-pane-menu-${paneId}`,
          disabled: !canClose,
          onSelect: () => onClose(paneId),
        },
      ]}
    />
  )
}

function WorkbenchPaneDropTargets({
  paneId,
  labels,
  activePosition,
}: {
  paneId: string
  labels: LayoutLabels
  activePosition: DropTarget['position'] | null
}) {
  return (
    <div
      data-testid={`workbench-pane-drop-targets-${paneId}`}
      className="pointer-events-none absolute inset-0 z-critical grid grid-cols-[14%_minmax(0,1fr)_14%] grid-rows-[13%_minmax(0,1fr)_13%] gap-2 bg-background/35 p-3 backdrop-blur-[1px]"
    >
      <DropArea
        paneId={paneId}
        position="up"
        label={labels.dropUp}
        active={activePosition === 'up'}
        className="col-start-2 row-start-1"
      />
      <DropArea
        paneId={paneId}
        position="left"
        label={labels.dropLeft}
        active={activePosition === 'left'}
        className="col-start-1 row-start-2"
      />
      <DropArea
        paneId={paneId}
        position="center"
        label={labels.dropCenter}
        active={activePosition === 'center'}
        className="col-start-2 row-start-2"
      />
      <DropArea
        paneId={paneId}
        position="right"
        label={labels.dropRight}
        active={activePosition === 'right'}
        className="col-start-3 row-start-2"
      />
      <DropArea
        paneId={paneId}
        position="down"
        label={labels.dropDown}
        active={activePosition === 'down'}
        className="col-start-2 row-start-3"
      />
    </div>
  )
}

function DropArea({
  paneId,
  position,
  label,
  active,
  className,
}: {
  paneId: string
  position: DropTarget['position']
  label: string
  active: boolean
  className: string
}) {
  const Icon =
    position === 'left'
      ? PanelLeft
      : position === 'right'
        ? PanelRight
        : position === 'up'
          ? PanelTop
          : position === 'down'
            ? PanelBottom
            : Square
  return (
    <div
      data-testid={`drop:${paneId}:${position}`}
      data-workbench-pane-drop-target="true"
      data-workbench-pane-id={paneId}
      data-workbench-pane-drop-position={position}
      data-over={active ? 'true' : 'false'}
      className={cn(
        'pointer-events-auto flex items-center justify-center gap-2 rounded-lg border border-border/80 text-sm font-medium',
        position === 'center'
          ? 'bg-background/95 text-text-primary shadow-md'
          : 'bg-background/80 text-text-secondary shadow-sm',
        active && 'border-primary bg-primary/20 text-primary ring-2 ring-primary/40 ring-inset',
        className
      )}
    >
      <Icon className="h-4 w-4 shrink-0" />
      <span>{label}</span>
    </div>
  )
}

function WorkbenchPaneTitle({
  paneId,
  identity,
  emptyTitle,
  onFocus,
}: {
  paneId: string
  identity: WorkbenchPaneIdentity | null
  emptyTitle: string
  onFocus: (paneId: string) => void
}) {
  const { t } = useTranslation('common')
  const { runtimeWork, modelsByName } = usePaneTitleData()
  const address = identity?.currentRuntimeTask
  const listedTask =
    address && indexRuntimeWorkbenchPanes(runtimeWork).get(getWorkbenchPaneKey(identity))?.task
  const lifecycle = useRuntimeTaskLifecycle(listedTask ? null : address)
  const task = listedTask ?? lifecycle?.task
  const selection = task?.modelSelection ?? modelSelectionFromRuntimeHandle(task?.runtimeHandle)
  const catalogModel = selection
    ? findModelForSelection(modelsByName.get(selection.modelName) ?? [], selection)
    : null
  const splitModelLabel = catalogModel?.displayName || catalogModel?.modelId || selection?.modelName
  let title = emptyTitle
  if (address) {
    title =
      truncateRuntimeTaskTitle(task?.title) ??
      t('workbench.task_fallback_title', {
        defaultValue: '任务 {{taskId}}',
        taskId: address.taskId,
      })
  } else if (identity) {
    title = identity.currentProject?.name ?? t('workbench.new_chat', '新任务')
  }
  return (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid={`workbench-pane-title-${paneId}`}
      className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-sm font-medium text-text-primary focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary/70"
      aria-label={splitModelLabel ? `${title} ${splitModelLabel}` : title}
      onClick={() => onFocus(paneId)}
    >
      <span className="min-w-0 truncate">{title}</span>
      {address && splitModelLabel && (
        <span
          data-testid={`runtime-local-task-split-model-${address.taskId}`}
          className="max-w-[50%] shrink-0 truncate text-xs text-text-secondary"
        >
          {splitModelLabel}
        </span>
      )}
    </ControlButton>
  )
}
