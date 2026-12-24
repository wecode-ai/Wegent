import { useEscapeKey } from '@/hooks/useEscapeKey'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { ProjectFolderIcon } from '@/components/projects/ProjectFolderIcon'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Popover, PopoverContent } from '@wegent/collaboration/controls/Popover'
import { useCollaborationPortalTheme } from '@wegent/collaboration/theme'
import { Check } from 'lucide-react'
import {
  useCallback,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import type { ProjectWithTasks } from '@/types/api'
import { PROJECT_APPEARANCE_COLORS, PROJECT_APPEARANCE_COLOR_VALUES } from './desktopSidebarHelpers'

const FAN_OPTIONS = [...PROJECT_APPEARANCE_COLORS, 'none'] as const

const FAN_RADIUS = 96
const FAN_ANGLE_SPAN = 116
const FAN_TILES = FAN_OPTIONS.length

type FanOption = (typeof FAN_OPTIONS)[number]

export type ProjectAppearanceColor = Exclude<FanOption, 'none'>

/**
 * Folder icon with the appearance picker attached. Hover and focus previews
 * live here so tint changes rerender only this small subtree instead of the
 * whole project row and its task list. The parent owns the open flag (for
 * hover-card suppression and the menu entry) and the submitted override.
 */
export function ProjectFolderAnchorIcon({
  project,
  expanded,
  remote,
  marker,
  savedColorName,
  overrideColor,
  anchor,
  popoverContainer,
  pickerOpen,
  onOpenChange,
  onCommit,
}: {
  project: ProjectWithTasks
  expanded: boolean
  remote: boolean
  marker: ReactNode
  savedColorName: ProjectAppearanceColor | undefined
  overrideColor: ProjectAppearanceColor | 'none' | null
  anchor: HTMLElement | null
  popoverContainer?: Element | null
  pickerOpen: boolean
  onOpenChange: (open: boolean) => void
  onCommit: (color: ProjectAppearanceColor | undefined) => void
}) {
  const [hoverPreview, setHoverPreview] = useState<ProjectAppearanceColor | 'none' | null>(null)
  const shownColorName = hoverPreview ?? overrideColor ?? savedColorName
  const shownColor = shownColorName ? PROJECT_APPEARANCE_COLOR_VALUES[shownColorName] : undefined
  const handleOpenChange = (open: boolean) => {
    // A stale hover preview must not outlive the picker: the pointer position
    // when a tile is clicked differs from the tile last hovered.
    if (!open) setHoverPreview(null)
    onOpenChange(open)
  }
  return (
    <>
      <span
        data-testid="project-folder-anchor"
        className="flex h-4 w-4 shrink-0 items-center justify-center"
        style={shownColor ? { color: shownColor } : undefined}
      >
        {marker ?? (
          <ProjectFolderIcon
            project={project}
            remote={remote}
            open={expanded}
            className="h-3.5 w-3.5 shrink-0"
          />
        )}
      </span>
      {pickerOpen && anchor && (
        <ProjectAppearancePicker
          project={project}
          remote={remote}
          open={expanded}
          currentColor={savedColorName}
          anchor={anchor}
          container={popoverContainer}
          onClose={() => handleOpenChange(false)}
          onSelect={color => {
            handleOpenChange(false)
            onCommit(color)
          }}
          onPreviewChange={setHoverPreview}
        />
      )}
    </>
  )
}

function fanOptionColor(option: FanOption): string | undefined {
  return option === 'none' ? undefined : PROJECT_APPEARANCE_COLOR_VALUES[option]
}

/**
 * Fan-shaped appearance picker anchored on the project's folder icon. Each
 * tile renders the project's own folder glyph in one of the appearance
 * colors, or undyed for the default option. A dotted guide arc ties the fan
 * to the icon; hovering a tile nudges it outward along its spoke.
 */
export function ProjectAppearancePicker({
  project,
  remote,
  open: projectOpen,
  currentColor,
  anchor,
  container,
  onClose,
  onSelect,
  onPreviewChange,
}: {
  project: ProjectWithTasks
  remote: boolean
  open: boolean
  currentColor: ProjectAppearanceColor | undefined
  anchor: HTMLElement | null
  container?: Element | null
  onClose: () => void
  onSelect: (color: ProjectAppearanceColor | undefined) => void
  onPreviewChange: (color: ProjectAppearanceColor | 'none' | null) => void
}) {
  const { t } = useTranslation('common')
  const theme = useCollaborationPortalTheme()
  const rootRef = useRef<HTMLDivElement>(null)
  // Focus while the popup commits so the closing menu sees focus moved into
  // the picker and skips restoring focus to the page.
  const setRoot = useCallback((node: HTMLDivElement | null) => {
    rootRef.current = node
    node?.focus({ preventScroll: true })
  }, [])
  useEscapeKey(onClose, Boolean(anchor), rootRef)

  const options = FAN_OPTIONS.map((option, index) => {
    const angle = -FAN_ANGLE_SPAN / 2 + (index * FAN_ANGLE_SPAN) / (FAN_TILES - 1)
    const radian = (angle * Math.PI) / 180
    return {
      option,
      label:
        option === 'none'
          ? t('workbench.project_color_default')
          : t(`workbench.project_color_${option}`),
      x: Math.cos(radian) * FAN_RADIUS,
      y: Math.sin(radian) * FAN_RADIUS,
    }
  })
  const tiles = options.map(({ option, label, x, y }) => {
    const selected = option === 'none' ? currentColor === undefined : currentColor === option
    const tint = fanOptionColor(option)
    const preview: ProjectAppearanceColor | 'none' = option
    const placement: CSSProperties = { transform: `translate(${x}px, ${y}px)` }
    return (
      <div key={option} className="absolute h-8 w-8 hover:z-10 focus-within:z-10" style={placement}>
        <ControlButton
          variant="unstyled"
          type="button"
          showTooltip={false}
          data-testid={`project-appearance-swatch-${option}`}
          aria-label={label}
          aria-pressed={selected}
          onMouseEnter={() => onPreviewChange(preview)}
          onMouseLeave={() => onPreviewChange(null)}
          onFocus={() => onPreviewChange(preview)}
          onBlur={() => onPreviewChange(null)}
          onClick={event => {
            event.stopPropagation()
            onSelect(option === 'none' ? undefined : (option as ProjectAppearanceColor))
          }}
          className="group/swatch flex h-8 w-8 items-center justify-center rounded-lg border border-transparent bg-popover text-text-secondary shadow-sm transition-[transform,border-color] duration-150 hover:-translate-y-0.5 hover:border-border motion-reduce:transition-none motion-reduce:hover:translate-y-0 focus-visible:translate-y-[-2px] motion-reduce:focus-visible:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40"
        >
          <span
            className="transition-transform duration-150 group-hover/swatch:scale-125 motion-reduce:transition-none motion-reduce:group-hover/swatch:scale-100"
            style={tint ? { color: tint } : undefined}
          >
            {option === 'none' ? (
              <ProjectFolderIcon
                project={project}
                remote={remote}
                open={projectOpen}
                testId={`project-appearance-icon-${option}`}
                className="h-3.5 w-3.5 opacity-55"
              />
            ) : (
              <ProjectFolderIcon
                project={project}
                remote={remote}
                open={projectOpen}
                testId={`project-appearance-icon-${option}`}
                className="h-3.5 w-3.5"
              />
            )}
          </span>
          {selected ? (
            <Check
              aria-hidden="true"
              className="absolute -right-1 -top-1 h-3 w-3 rounded-full bg-background p-px text-text-primary"
            />
          ) : null}
        </ControlButton>
      </div>
    )
  })

  if (!anchor) return null

  // The guide arc spans slightly beyond the outermost tiles so the fan reads
  // as one gesture radiating from the icon instead of loose floating tiles.
  const guideAngle = (FAN_ANGLE_SPAN / 2 + 8) * (Math.PI / 180)
  const guideEndX = 16 + Math.cos(guideAngle) * FAN_RADIUS
  const guideEndY = 104 - Math.sin(guideAngle) * FAN_RADIUS
  const guideStartX = 16 + Math.cos(guideAngle) * FAN_RADIUS
  const guideStartY = 104 + Math.sin(guideAngle) * FAN_RADIUS

  return (
    <Popover
      open
      dismissible
      onOpenChange={(next, details) => {
        if (next) return
        if (details.reason === 'focus-out' && rootRef.current?.contains(document.activeElement))
          return
        onClose()
      }}
    >
      <PopoverContent
        {...theme}
        ref={setRoot}
        anchor={anchor}
        container={container ?? undefined}
        side="right"
        align="center"
        sideOffset={-16}
        collisionPadding={8}
        finalFocus={() => (anchor.isConnected ? (anchor.closest('button') ?? anchor) : null)}
        data-testid="project-appearance-picker"
        aria-label={t('workbench.change_project_appearance')}
        onClick={event => event.stopPropagation()}
        className={cn(
          theme.className,
          'z-system-popover h-[208px] max-h-none w-[200px] overflow-visible rounded-xl bg-transparent p-0 border-0 shadow-none transition-[opacity,transform] duration-150 starting-style:scale-90 starting-style:opacity-0 ending-style:scale-90 ending-style:opacity-0 motion-reduce:transition-none'
        )}
        onKeyDown={event => handlePickerKeyboard(event, onSelect, onClose)}
      >
        <div className="relative h-full w-full" onMouseLeave={() => onPreviewChange(null)}>
          <svg
            data-testid="project-appearance-guide"
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 h-full w-full text-text-muted"
            fill="none"
          >
            <path
              d={`M ${guideStartX} ${guideStartY} A ${FAN_RADIUS} ${FAN_RADIUS} 0 0 1 ${guideEndX} ${guideEndY}`}
              stroke="currentColor"
              strokeWidth="2"
              strokeDasharray="0.1 6.5"
              strokeLinecap="round"
            />
          </svg>
          <div
            data-testid="project-appearance-fan"
            className="absolute left-1 top-1/2 h-8 w-8 -translate-y-1/2"
          >
            {tiles}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

function handlePickerKeyboard(
  event: ReactKeyboardEvent<HTMLDivElement>,
  onSelect: (color: ProjectAppearanceColor | undefined) => void,
  onClose: () => void
) {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    event.preventDefault()
    focusRelativeSwatch(event.currentTarget, -1)
  } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    event.preventDefault()
    focusRelativeSwatch(event.currentTarget, 1)
  } else if (event.key === 'Enter' && event.target instanceof HTMLElement) {
    const swatch = event.target.closest('[data-testid^="project-appearance-swatch-"]')
    if (swatch) {
      event.preventDefault()
      const option = swatch.getAttribute('data-testid')?.replace('project-appearance-swatch-', '')
      if (option === 'none') onSelect(undefined)
      else if (option) onSelect(option as ProjectAppearanceColor)
    }
  } else if (event.key === 'Home') {
    event.preventDefault()
    firstSwatch(event.currentTarget)?.focus()
  } else if (event.key === 'End') {
    event.preventDefault()
    const swatches = swatchesOf(event.currentTarget)
    swatches.at(-1)?.focus()
  } else if (event.key === 'Escape') {
    event.stopPropagation()
    onClose()
  }
}

function swatchesOf(root: HTMLElement) {
  return Array.from(
    root.querySelectorAll<HTMLButtonElement>('[data-testid^="project-appearance-swatch-"]')
  )
}

function firstSwatch(root: HTMLElement) {
  return swatchesOf(root)[0] ?? null
}

function focusRelativeSwatch(root: HTMLElement, delta: number) {
  const swatches = swatchesOf(root)
  const index = swatches.findIndex(swatch => swatch === document.activeElement)
  // From the panel container, ArrowUp/Left enters from the end so the
  // selection starts on the tile nearest the keyboard user's flow.
  const start = index === -1 ? (delta < 0 ? swatches.length - 1 : 0) : index
  const next = (start + delta + swatches.length) % swatches.length
  swatches[next]?.focus()
}
