import type { ModelOptions, UnifiedModel } from '@wegent/chat-core/models'
import { Check, Cloud, Search, X } from 'lucide-react'
import { useMemo, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'
import { useCollaborationPortalTheme } from '../theme'
import { DialogSurface } from './DialogSurface'
import { ModelAutomaticReasoningOption } from './ModelAutomaticReasoningOption'
import type { PersistentModeControl } from './PersistentModeButton'
import { TextField as ControlInput } from './TextField'
import {
  modelProviderId,
  isCloudModel,
  modelCompatibilityDisabledMessage,
} from './model-selector-utils'
import {
  getModelDisplayLabel,
  groupModelsByFamily,
  isSameModelSelection,
  modelSelectionKey,
  type ModelControlConfig,
} from './model-ui'

interface MobileModelSelectorProps {
  translate: CollaborationTranslate
  defaultChoice?: ReactNode
  field?: import('./model-selector-types').ModelSelectorProps['field']
  buttonLabel: string
  mobileQuery: string
  setMobileQuery(value: string): void
  controlsAboveFamilies: ModelControlConfig[]
  controlsBelowModels: ModelControlConfig[]
  renderMobileControlSection(control: ModelControlConfig): ReactNode
  supportsReasoningControl: boolean
  persistentMode?: PersistentModeControl
  familyGroups: ReturnType<typeof groupModelsByFamily>
  activeGroup: ReturnType<typeof groupModelsByFamily>[number] | null | undefined
  activateMobileFamily(id: string): void
  models?: UnifiedModel[]
  selectedModel: UnifiedModel | null
  getModelOptionId?: (model: UnifiedModel) => string
  selectedModelOptions: ModelOptions
  onBlockedModelSelect?: (model: UnifiedModel, message?: string) => void
  handleSelectModel(model: UnifiedModel | null): void
  closeMenu(): void
  menuContent(models: ReactNode): ReactNode
  catalogNotice?: ReactNode
  emptyState: ReactNode
}

export function MobileModelSelector({
  translate: t,
  defaultChoice,
  field,
  buttonLabel,
  mobileQuery,
  setMobileQuery,
  controlsAboveFamilies,
  controlsBelowModels,
  renderMobileControlSection,
  supportsReasoningControl,
  persistentMode,
  familyGroups,
  activeGroup,
  activateMobileFamily,
  models,
  selectedModel,
  getModelOptionId,
  selectedModelOptions,
  onBlockedModelSelect,
  handleSelectModel,
  closeMenu,
  menuContent,
  catalogNotice,
  emptyState,
}: MobileModelSelectorProps) {
  const portalTheme = useCollaborationPortalTheme()
  const mobileMenuRef = useRef<HTMLDivElement>(null)
  const mobileCloseButtonRef = useRef<HTMLButtonElement>(null)
  const resolveControlLabel = (key: string, fallback: string) => t(key, fallback)

  const getLabel = field?.getLabel
  const searchText = useMemo(() => {
    const labels = new WeakMap<UnifiedModel, string>()
    return (model: UnifiedModel) => {
      const cached = labels.get(model)
      if (cached !== undefined) return cached
      const label = getLabel?.(model) ?? getModelDisplayLabel(model, selectedModelOptions, t)
      const text = [model.name, model.displayName, model.modelId, label]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      labels.set(model, text)
      return text
    }
  }, [getLabel, selectedModelOptions, t])
  const query = mobileQuery.trim().toLowerCase()
  const mobileModels = useMemo(() => {
    if (!models) return []
    return query ? models.filter(model => searchText(model).includes(query)) : models
  }, [models, query, searchText])

  return createPortal(
    <div
      {...portalTheme}
      className={`${portalTheme.className} fixed inset-0 z-modal bg-black/25`}
      onClick={() => closeMenu()}
    >
      <DialogSurface
        onClose={closeMenu}
        initialFocus={() => mobileCloseButtonRef.current}
        render={
          <div
            ref={mobileMenuRef}
            aria-labelledby="model-selector-mobile-title"
            data-testid="model-selector-menu"
            data-mobile="true"
            className="absolute inset-x-0 bottom-0 flex h-[82dvh] flex-col rounded-t-[28px] border border-border bg-background shadow-[0_-18px_48px_rgba(0,0,0,0.18)]"
            onClick={(event) => event.stopPropagation()}
          />
        }
      >
        <div className="mx-auto mt-3 h-1 w-11 rounded-full bg-border" />
        <div className="flex items-center justify-between px-5 pb-3 pt-4">
          <div className="min-w-0">
            <h2
              id="model-selector-mobile-title"
              className="text-lg font-semibold text-text-primary"
            >
              {t('workbench.model_picker_title')}
            </h2>
            <p className="mt-1 truncate text-xs text-text-muted">{buttonLabel}</p>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            ref={mobileCloseButtonRef}
            data-testid="model-selector-close-button"
            aria-label={t('workbench.close_menu')}
            onClick={() => closeMenu()}
            className="flex h-11 w-11 items-center justify-center rounded-full bg-surface text-text-primary"
          >
            <X className="h-5 w-5" />
          </ControlButton>
        </div>

        {menuContent(<>
        <div className="px-5">
          <label className="flex h-11 items-center gap-3 rounded-2xl bg-surface px-4 text-text-secondary">
            <Search className="h-5 w-5 shrink-0" />
            <ControlInput
              appearance="plain"
              data-testid="model-selector-search-input"
              value={mobileQuery}
              onChange={(event) => setMobileQuery(event.target.value)}
              placeholder={t('workbench.search_models')}
              className="min-w-0 flex-1 text-base leading-5 placeholder:text-text-muted"
            />
          </label>
        </div>

        <div className="flex min-h-0 flex-1 flex-col px-5 pb-5 pt-5">
          <div className="mb-5 shrink-0 space-y-4">
            {controlsAboveFamilies.map(renderMobileControlSection)}
            {defaultChoice}
            {!field && !supportsReasoningControl && (
              <ModelAutomaticReasoningOption translate={t} persistentMode={persistentMode} />
            )}
          </div>

          {familyGroups.length > 0 && (
            <div className="scrollbar-none -mx-5 mb-5 shrink-0 overflow-x-auto px-5">
              <div className="flex gap-2">
                {familyGroups.map((group) => {
                  const active = group.config.id === activeGroup?.config.id
                  return (
                    <ControlButton
                      variant="unstyled"
                      key={group.config.id}
                      type="button"
                      data-testid={`model-family-${group.config.id}`}
                      onClick={() => activateMobileFamily(group.config.id)}
                      className={[
                        'h-11 min-w-[44px] shrink-0 rounded-full px-4 text-sm font-medium',
                        active
                          ? 'bg-text-primary text-background'
                          : 'bg-surface text-text-secondary',
                      ].join(' ')}
                    >
                      {group.config.label}
                    </ControlButton>
                  )
                })}
              </div>
            </div>
          )}

          <section
            className="flex min-h-0 flex-1 flex-col space-y-2"
            data-testid="model-selector-submenu"
          >
            <h3 className="shrink-0 px-1 text-xs font-semibold text-text-muted">
              {activeGroup?.config.label ?? t('workbench.model_version')}
            </h3>
            {mobileModels.length > 0 && catalogNotice}
            {mobileModels.length > 0 ? (
              <div
                data-testid="model-selector-model-list"
                className="scrollbar-none min-h-0 flex-1 space-y-2 overflow-y-auto pb-2"
              >
                {mobileModels.map((model) => {
                  const selected = field
                    ? field.getValue(model) === field.value
                    : isSameModelSelection(model, selectedModel)
                  const modelDisabled = Boolean(model.compatibilityDisabled)
                  const disabledMessage = modelDisabled
                    ? modelCompatibilityDisabledMessage(
                        model.compatibilityDisabledReason,
                        resolveControlLabel,
                      )
                    : undefined
                  return (
                    <ControlButton
                      variant="unstyled"
                      key={field?.getValue(model) ?? modelSelectionKey(model)}
                      type="button"
                      data-value={field?.getValue(model)}
                      data-testid={
                        field?.optionTestId?.(model) ??
                        `model-option-${getModelOptionId?.(model) ?? model.name}`
                      }
                      data-model-provider-id={modelProviderId(model)}
                      aria-disabled={modelDisabled}
                      tooltip={disabledMessage}
                      onClick={() => {
                        if (modelDisabled) {
                          onBlockedModelSelect?.(model, disabledMessage)
                          return
                        }
                        handleSelectModel(model)
                      }}
                      className={[
                        'flex min-h-14 w-full items-center gap-3 rounded-2xl border px-4 py-3 text-left',
                        modelDisabled && 'cursor-not-allowed opacity-70',
                        selected
                          ? 'border-primary/30 bg-primary/10'
                          : 'border-transparent bg-surface',
                      ].join(' ')}
                    >
                      <span className="min-w-0 flex-1">
                        <span
                          className={[
                            'flex items-center gap-1.5 truncate text-sm font-semibold',
                            modelDisabled ? 'text-text-muted' : 'text-text-primary',
                          ].join(' ')}
                        >
                          <span className="truncate">
                            {field?.getLabel?.(model) ??
                              getModelDisplayLabel(
                                model,
                                selectedModelOptions,
                                resolveControlLabel,
                              )}
                          </span>
                          {(field?.isCloud?.(model) ?? isCloudModel(model)) && (
                            <Cloud
                              aria-hidden={field?.getLabel ? true : undefined}
                              aria-label={t('workbench.environment_cloud', '云端')}
                              className="h-3.5 w-3.5 shrink-0 text-text-muted"
                            />
                          )}
                        </span>
                        <span className="mt-0.5 block truncate text-xs text-text-muted">
                          {disabledMessage || model.displayName || model.modelId || model.name}
                        </span>
                      </span>
                      {selected && <Check className="h-5 w-5 shrink-0 text-text-primary" />}
                    </ControlButton>
                  )
                })}
              </div>
            ) : (
              emptyState
            )}
          </section>

          {controlsBelowModels.length > 0 && (
            <div className="mt-5 space-y-4">
              {controlsBelowModels.map(renderMobileControlSection)}
            </div>
          )}
        </div>

        <div className="flex shrink-0 gap-3 border-t border-border bg-background/95 px-5 pb-[max(20px,env(safe-area-inset-bottom))] pt-3 backdrop-blur">
          {!field && (
            <ControlButton
              variant="outline"
              size="sm"
              type="button"
              data-testid="model-selector-auto-button"
              onClick={() => handleSelectModel(null)}
              className="h-11 flex-1 rounded-full border border-border bg-background text-sm font-semibold text-text-primary"
            >
              {t('workbench.model_auto_select')}
            </ControlButton>
          )}
          <ControlButton
            variant="primary"
            size="sm"
            type="button"
            data-testid="model-selector-confirm-button"
            onClick={() => closeMenu()}
            className="h-11 flex-1 rounded-full bg-text-primary text-sm font-semibold text-background"
          >
            {t('workbench.use_current_model')}
          </ControlButton>
        </div>
        </>)}
      </DialogSurface>
    </div>,
    document.body,
  )
}
