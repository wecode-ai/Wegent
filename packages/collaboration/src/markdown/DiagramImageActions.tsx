import {
  Check,
  Copy,
  Download,
  LoaderCircle,
  Maximize2,
  Minimize2,
  TriangleAlert,
} from 'lucide-react'
import type { ReactNode, RefObject } from 'react'
import { useState } from 'react'
import { Button as ControlButton } from './Button'
import type { DiagramArtifact } from './diagramArtifact'
import { diagramButton, diagramToolbar } from './diagramControls'
import { copyDiagramPng, renderDiagramPng, saveDiagramPng } from './diagramImageExport'
import { useMarkdownServices } from './MarkdownServices'

type ActionState = 'busy' | 'error' | 'idle' | 'success'

interface DiagramImageActionsProps {
  getArtifact?: () => DiagramArtifact
  filename: string
  theme: 'dark' | 'light' | 'system'
  fullscreen?: boolean
  fullscreenButtonRef?: RefObject<HTMLButtonElement | null>
  onToggleFullscreen?: () => void
}

export function DiagramImageActions({
  getArtifact,
  filename,
  theme,
  fullscreen = false,
  fullscreenButtonRef,
  onToggleFullscreen,
}: DiagramImageActionsProps) {
  const { translate: t } = useMarkdownServices()
  const [copyState, setCopyState] = useState<ActionState>('idle')
  const [saveState, setSaveState] = useState<ActionState>('idle')

  const runAction = async (
    setState: (state: ActionState) => void,
    action: (blob: Blob) => Promise<boolean | void> | boolean | void
  ) => {
    if (!getArtifact) return
    setState('busy')
    try {
      const blob = await renderDiagramPng(getArtifact(), theme)
      const completed = await action(blob)
      if (completed === false) {
        setState('idle')
        return
      }
      setState('success')
      window.setTimeout(() => setState('idle'), 1_500)
    } catch (error) {
      console.warn('[Wework] Diagram image action failed.', error)
      setState('error')
      window.setTimeout(() => setState('idle'), 2_000)
    }
  }

  const copyLabel =
    copyState === 'success'
      ? t('workbench.diagram_image_copied', '图片已复制')
      : copyState === 'error'
        ? t('workbench.diagram_image_copy_failed', '复制图片失败')
        : t('workbench.diagram_copy_image', '复制图片')
  const saveLabel =
    saveState === 'success'
      ? t('workbench.diagram_image_saved', '图片已保存')
      : saveState === 'error'
        ? t('workbench.diagram_image_save_failed', '保存图片失败')
        : t('workbench.diagram_save_image', '保存图片')
  const fullscreenLabel = fullscreen
    ? t('workbench.diagram_exit_full_screen', '退出全屏')
    : t('workbench.diagram_full_screen', '全屏查看')

  return (
    <div data-search-excluded className={`${diagramToolbar} bottom-3 right-3`}>
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="diagram-copy-image-button"
        aria-label={copyLabel}
        disabled={!getArtifact || copyState === 'busy'}
        onClick={() => void runAction(setCopyState, copyDiagramPng)}
        className={diagramButton}
      >
        <ActionIcon state={copyState} idleIcon={<Copy />} />
      </ControlButton>
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="diagram-save-image-button"
        aria-label={saveLabel}
        disabled={!getArtifact || saveState === 'busy'}
        onClick={() => void runAction(setSaveState, blob => saveDiagramPng(blob, filename))}
        className={diagramButton}
      >
        <ActionIcon state={saveState} idleIcon={<Download />} />
      </ControlButton>
      {onToggleFullscreen ? (
        <ControlButton
          variant="unstyled"
          ref={fullscreenButtonRef}
          type="button"
          data-testid={fullscreen ? 'diagram-exit-fullscreen-button' : 'diagram-fullscreen-button'}
          aria-label={fullscreenLabel}
          onClick={onToggleFullscreen}
          className={diagramButton}
        >
          {fullscreen ? <Minimize2 /> : <Maximize2 />}
        </ControlButton>
      ) : null}
    </div>
  )
}

function ActionIcon({ state, idleIcon }: { state: ActionState; idleIcon: ReactNode }) {
  if (state === 'busy') return <LoaderCircle className="animate-spin" />
  if (state === 'success') return <Check className="text-emerald-500" />
  if (state === 'error') return <TriangleAlert className="text-red-500" />
  return idleIcon
}
