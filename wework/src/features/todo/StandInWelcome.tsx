import weworkLogo from '../../../resources/icons/icon.png'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import {
  ArrowRightLeft,
  CalendarDays,
  CheckSquare,
  ChevronRight,
  ClipboardList,
  Code2,
  FileCheck,
  FileText,
  FolderOpen,
  HardDrive,
  LayoutTemplate,
  ListTodo,
  MessageSquare,
  Plus,
  Reply,
  Route,
  ScrollText,
  Settings,
  X,
} from 'lucide-react'
import { useCallback, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { StandInWelcomeShape } from './standInWelcomeMotion'

const featuredExamples = [
  { id: 'dingtalk_reply', icon: MessageSquare, shape: 'connection' },
  { id: 'development', icon: Code2, shape: 'orbit' },
  { id: 'daily_check', icon: CalendarDays, shape: 'agenda' },
  { id: 'knowledge', icon: FolderOpen, shape: 'list' },
  { id: 'weekly_review', icon: ScrollText, shape: 'review' },
] as const

const exampleGroups = {
  daily: [
    { id: 'disk_space', icon: HardDrive },
    { id: 'brief', icon: ListTodo },
    { id: 'project', icon: Route },
    { id: 'weekly', icon: ScrollText },
  ],
  meetings: [
    { id: 'meeting_prep', icon: CalendarDays },
    { id: 'recap', icon: ClipboardList },
    { id: 'handoff', icon: ArrowRightLeft },
  ],
  decisions: [
    { id: 'launch', icon: FileCheck },
    { id: 'reply', icon: Reply },
    { id: 'decision', icon: CheckSquare },
  ],
} as const

type Example =
  | (typeof featuredExamples)[number]
  | (typeof exampleGroups)[keyof typeof exampleGroups][number]

const creationExamples = featuredExamples.filter(
  ({ id }) => id === 'dingtalk_reply' || id === 'development' || id === 'knowledge'
)

function StandInTemplateLibrary({
  close,
  onSelect,
}: {
  close(): void
  onSelect(example: Example): void
}) {
  const { t } = useTranslation('common')
  return (
    <DialogSurface
      inline={false}
      onClose={close}
      render={
        <div
          aria-labelledby="stand-in-template-library-title"
          data-testid="stand-in-template-library"
          className="w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-2xl border border-border bg-background px-5 pb-5 text-left shadow-[0_0_0_100vmax_rgb(0_0_0_/_0.16)]"
        />
      }
    >
      <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-border bg-background py-3">
        <h2 id="stand-in-template-library-title" className="text-base font-semibold">
          {t('standIn.welcome.more_templates')}
        </h2>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={t('standIn.close')}
          data-testid="stand-in-template-library-close"
          className="min-h-11 min-w-11"
          onClick={close}
        >
          <X aria-hidden="true" className="size-4" />
        </Button>
      </div>
      {Object.entries(exampleGroups).map(([category, group]) => (
        <section key={category} className="mt-4 space-y-1">
          <h3 className="px-2 text-sm font-medium text-text-secondary">
            {t(`standIn.welcome.template_categories.${category}`)}
          </h3>
          {group.map(example => (
            <Button
              key={example.id}
              type="button"
              variant="ghost"
              data-testid={`stand-in-template-library-${example.id}`}
              className="h-auto min-h-11 w-full justify-start px-2 py-2 text-left whitespace-normal"
              onClick={() => {
                close()
                onSelect(example)
              }}
            >
              <example.icon aria-hidden="true" className="size-4" />
              {t(`standIn.welcome.examples.${example.id}.title`)}
              <ChevronRight aria-hidden="true" className="ml-auto size-4 text-text-secondary" />
            </Button>
          ))}
        </section>
      ))}
    </DialogSurface>
  )
}

export interface StandInStarterRequest {
  id: number
  text: string
  deviceId: string
}

export function StandInWelcome({
  active,
  mode = 'templates',
  onSelect,
  onClose,
  onOpenSettings,
  onOpenCreateForm,
  settingsLabel,
  templateTarget,
}: {
  active: boolean
  mode?: 'templates' | 'create'
  onSelect(prompt: string): void
  onClose?(): void
  onOpenSettings?(trigger: HTMLElement): void
  onOpenCreateForm?(trigger: HTMLElement): void
  settingsLabel?: string
  templateTarget?: HTMLElement | null
}) {
  const { t } = useTranslation('common')
  const titleId = useId()
  const gearLabel = settingsLabel ?? t('standIn.workspace.details_manage')
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [motionReady, setMotionReady] = useState(false)
  const shape = useRef<StandInWelcomeShape>('idle')
  const redraw = useRef<() => void>(undefined)
  const canvasRef = useCallback(
    (canvas: HTMLCanvasElement | null) => {
      if (!canvas || !active) return
      let mounted = true
      let dispose: (() => void) | undefined
      void import('./standInWelcomeMotion')
        .then(({ animateStandInWelcome }) => {
          if (!mounted) return
          const animation = animateStandInWelcome(canvas, () => shape.current)
          redraw.current = animation?.redraw
          dispose = animation?.dispose
          setMotionReady(Boolean(animation))
        })
        .catch(error => {
          if (!mounted) return
          setMotionReady(false)
          console.warn('Could not initialize assistant template animation', error)
        })
      return () => {
        mounted = false
        shape.current = 'idle'
        redraw.current = undefined
        dispose?.()
      }
    },
    [active]
  )
  const previewShape = (next: StandInWelcomeShape) => {
    shape.current = next
    redraw.current?.()
  }
  const creating = mode === 'create'
  const openSettings = creating ? undefined : onOpenSettings
  const openCreateForm = creating ? onOpenCreateForm : undefined
  const selectExample = ({ id }: Example) => onSelect(t(`standIn.welcome.examples.${id}.prompt`))
  const rowClass =
    'h-auto min-h-14 justify-start gap-3 rounded-xl px-2.5 py-2 text-left whitespace-normal'
  const iconClass =
    'flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted text-text-secondary'
  const templateRows = (
    <div
      className="p-1 text-left"
      data-testid="stand-in-welcome-templates"
      role="group"
      aria-labelledby={titleId}
    >
      {(openCreateForm || onClose) && (
        <div className="flex items-center gap-1">
          <p className="min-w-0 flex-1 px-2.5 text-sm text-text-secondary">
            {t('standIn.welcome.template_draft_hint')}
          </p>
          {openCreateForm && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="shrink-0"
              aria-haspopup="dialog"
              data-testid="stand-in-welcome-create-form"
              onClick={event => openCreateForm(event.currentTarget)}
            >
              <FileText aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
              {t('standIn.welcome.create_form')}
            </Button>
          )}
          {onClose && (
            <Tooltip label={t(creating ? 'standIn.close' : 'standIn.welcome.collapse_templates')}>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={t(creating ? 'standIn.close' : 'standIn.welcome.collapse_templates')}
                className="shrink-0 text-text-secondary md:size-7"
                data-testid="stand-in-welcome-close"
                onClick={onClose}
              >
                <X aria-hidden="true" className="size-4" />
              </Button>
            </Tooltip>
          )}
        </div>
      )}
      <div className="grid max-h-[min(30dvh,13.5rem)] grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-1.5 overflow-y-auto">
        {(creating ? creationExamples : featuredExamples).map(example => {
          const copy = `standIn.welcome.examples.${example.id}`
          return (
            <Button
              key={example.id}
              type="button"
              variant="ghost"
              data-testid={`stand-in-welcome-example-${example.id}`}
              className={rowClass}
              onPointerEnter={() => previewShape(example.shape)}
              onPointerLeave={() => previewShape('idle')}
              onFocus={() => previewShape(example.shape)}
              onBlur={() => previewShape('idle')}
              onClick={() => selectExample(example)}
            >
              <span className={iconClass}>
                <example.icon aria-hidden="true" className="size-4" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-medium text-text-primary">{t(`${copy}.title`)}</span>
                <span className="text-xs font-normal text-text-secondary">{t(`${copy}.hint`)}</span>
              </span>
            </Button>
          )
        })}
        {!creating ? (
          <Button
            type="button"
            variant="ghost"
            aria-haspopup="dialog"
            data-testid="stand-in-welcome-more"
            className={rowClass}
            onClick={() => setLibraryOpen(true)}
          >
            <span className={iconClass}>
              <LayoutTemplate aria-hidden="true" className="size-4" />
            </span>
            <span className="min-w-0 flex-1">{t('standIn.welcome.more_templates')}</span>
            <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
          </Button>
        ) : (
          <Button
            type="button"
            variant="ghost"
            data-testid="stand-in-welcome-create-blank"
            className={rowClass}
            onClick={() => onSelect(t('standIn.welcome.create_blank_prompt'))}
          >
            <span className={iconClass}>
              <Plus aria-hidden="true" className="size-4" />
            </span>
            <span className="min-w-0 flex-1">{t('standIn.welcome.create_blank')}</span>
          </Button>
        )}
      </div>
    </div>
  )

  return (
    <section
      aria-labelledby={titleId}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pt-10"
      data-testid="stand-in-welcome"
    >
      <div className="relative mx-auto mt-auto flex min-h-0 w-full max-w-[42rem] flex-col text-center">
        {openSettings && (
          <div className="absolute top-0 right-0 z-10 flex gap-1 text-text-secondary">
            <Tooltip label={gearLabel}>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={gearLabel}
                data-testid="stand-in-welcome-advanced"
                onClick={event => openSettings(event.currentTarget)}
              >
                <Settings aria-hidden="true" className="size-4" />
              </Button>
            </Tooltip>
          </div>
        )}
        <div
          className={`flex flex-col overflow-hidden ${openSettings ? 'min-h-11 md:min-h-8' : 'min-h-0'}`}
        >
          <canvas
            ref={canvasRef}
            aria-hidden="true"
            hidden={!active || !motionReady}
            className="aspect-[3/2] max-h-[min(46dvh,27rem)] min-h-0 w-full"
          />
          {(!active || !motionReady) && (
            <img src={weworkLogo} alt="" className="mx-auto mb-3 size-12 shrink-0 rounded-xl" />
          )}
        </div>
        <h2 id={titleId} className="heading-lg shrink-0 text-balance">
          {t(creating ? 'standIn.welcome.create_title' : 'standIn.welcome.title')}
        </h2>
        {templateTarget ? (
          createPortal(templateRows, templateTarget)
        ) : (
          <div className="mt-3 shrink-0 rounded-2xl border border-border">{templateRows}</div>
        )}
        {active && !creating && libraryOpen && (
          <StandInTemplateLibrary close={() => setLibraryOpen(false)} onSelect={selectExample} />
        )}
      </div>
    </section>
  )
}
