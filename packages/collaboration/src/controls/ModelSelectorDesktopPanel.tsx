import type { CSSProperties, ReactNode, Ref } from 'react'
import type { CollaborationTranslate } from '../i18n'
import type { DesktopModelMenuView } from './modelSelectorPopover'
import styles from './ModelSelector.module.css'

interface DesktopPanelProps {
  translate: CollaborationTranslate
  embedded: boolean
  view: Extract<DesktopModelMenuView, 'simple' | 'advanced'>
  panelRef?: Ref<HTMLDivElement>
  testId?: string
  simplePanelHeight: number
  renderSimple?: () => ReactNode
  children: ReactNode
}

export function ModelSelectorDesktopPanel({
  translate: t,
  embedded,
  view,
  panelRef,
  testId,
  simplePanelHeight,
  renderSimple,
  children,
}: DesktopPanelProps) {
  const simple = view === 'simple'
  const choices = (
    <div
      ref={panelRef}
      data-testid={testId}
      data-model-picker-panel="advanced"
      onFocusCapture={event => {
        // Restoring popover focus prevents native scrolling. Reveal only the focused choice.
        if (event.target.matches('[role="radio"], [role="checkbox"], [role="option"]')) {
          event.target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
        }
      }}
      className={embedded ? styles.inlineChoices : styles.advancedPanel}
    >
      {!embedded && (
        <div className={styles.sectionLabel}>{t('workbench.model_picker_title', '选择模型')}</div>
      )}
      {children}
    </div>
  )

  if (embedded) return simple && renderSimple ? renderSimple() : choices

  return (
    <div
      className={styles.viewContainer}
      data-model-picker-view={view}
      data-model-picker-switchable={Boolean(renderSimple)}
      style={
        simplePanelHeight > 0
          ? ({ '--model-selector-simple-height': `${simplePanelHeight}px` } as CSSProperties)
          : undefined
      }
    >
      {renderSimple && (
        <div
          aria-hidden={!simple}
          className={styles.viewTrack}
          data-active={simple}
          inert={!simple || undefined}
        >
          {renderSimple()}
        </div>
      )}
      <div
        aria-hidden={simple}
        className={styles.advancedViewTrack}
        data-active={!simple}
        inert={simple || undefined}
      >
        {choices}
      </div>
    </div>
  )
}
