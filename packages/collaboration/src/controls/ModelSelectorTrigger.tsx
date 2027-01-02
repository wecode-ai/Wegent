import { ChevronDown } from 'lucide-react'
import { type ReactNode, type RefObject, useCallback } from 'react'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { Button as ControlButton } from '../markdown/Button'
import { selectionTriggerClasses } from './recipes'
import { Tooltip } from './Tooltip'
import styles from './ModelSelector.module.css'

interface ModelSelectorTriggerProps {
  buttonRef: RefObject<HTMLButtonElement | null>
  onButtonChange?(element: HTMLButtonElement | null): void
  popupId?: string
  open: boolean
  disabled: boolean
  isMobile: boolean
  label: string
  executionToolLabel?: string
  leadingIcon?: ReactNode
  highlightedLabel?: { text: string; persistent: boolean }
  shortcut?: string | null
  ariaLabel: string
  tooltipLabel: string
  modelProviderId?: string
  buttonClassName?: string
  fieldValue?: string
  buttonTestId?: string
  maxClosedWidth?: number
  openWidth?: number
  onToggle: () => void
}

function TriggerLabel({
  label,
  highlightedLabel,
}: Pick<ModelSelectorTriggerProps, 'label' | 'highlightedLabel'>) {
  if (!highlightedLabel) return label
  const { text, persistent } = highlightedLabel
  const highlightIndex = label.lastIndexOf(text)
  if (highlightIndex < 0) return label
  return (
    <>
      {label.slice(0, highlightIndex)}
      <span className={persistent ? styles.persistentLabel : 'text-reasoning-ultra-text'}>
        {text}
      </span>
      {label.slice(highlightIndex + text.length)}
    </>
  )
}

export function ModelSelectorTrigger({
  buttonRef,
  onButtonChange,
  popupId,
  open,
  disabled,
  isMobile,
  label,
  executionToolLabel,
  leadingIcon,
  highlightedLabel,
  shortcut,
  ariaLabel,
  tooltipLabel,
  modelProviderId,
  buttonClassName,
  fieldValue,
  buttonTestId = 'model-selector-button',
  maxClosedWidth,
  openWidth,
  onToggle,
}: ModelSelectorTriggerProps) {
  const setButton = useCallback(
    (element: HTMLButtonElement | null) => {
      buttonRef.current = element
      onButtonChange?.(element)
    },
    [buttonRef, onButtonChange]
  )
  return (
    <Tooltip
      label={tooltipLabel}
      shortcut={shortcut ?? undefined}
      disabled={isMobile || open || disabled}
      testId="model-selector-tooltip"
    >
      <ControlButton
        variant="unstyled"
        ref={setButton}
        type="button"
        data-testid={buttonTestId}
        data-value={fieldValue}
        data-model-field={fieldValue !== undefined || undefined}
        data-model-provider-id={modelProviderId}
        onClick={onToggle}
        disabled={disabled}
        style={{
          width: openWidth,
          maxWidth: maxClosedWidth === undefined ? undefined : `min(100%, ${maxClosedWidth}px)`,
        }}
        className={cn(
          fieldValue !== undefined
            ? selectionTriggerClasses('outline', 'default')
            : 'flex h-11 min-w-11 max-w-full items-center gap-1 overflow-hidden rounded-full px-2 text-sm font-normal leading-[18px] text-text-primary hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50 md:h-8 md:min-w-8',
          !isMobile &&
            'transition-[background-color,color,opacity] duration-200 [transition-timing-function:cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none',
          buttonClassName
        )}
        aria-haspopup="dialog"
        aria-controls={open ? popupId : undefined}
        aria-expanded={open}
        aria-label={ariaLabel}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1">
          {leadingIcon}
          {executionToolLabel && (
            <>
              <span className="max-w-[65%] truncate font-medium">
                {executionToolLabel}
              </span>
              <span className="shrink-0 text-text-secondary" aria-hidden="true">
                {' '}
                ·{' '}
              </span>
            </>
          )}
          <span className="min-w-0 truncate">
            <TriggerLabel label={label} highlightedLabel={highlightedLabel} />
          </span>
        </span>
        <ChevronDown className="h-4 w-4 shrink-0 text-text-secondary" />
      </ControlButton>
    </Tooltip>
  )
}
