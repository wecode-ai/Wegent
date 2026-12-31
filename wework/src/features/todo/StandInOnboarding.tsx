import type { StandInExecutorApi, StandInOnboardingResult } from '@/api/standIn'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  CalendarDays,
  ChevronRight,
  ClipboardList,
  History,
  MessageSquare,
  Sunrise,
} from 'lucide-react'
import { useCallback, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import {
  StandInOnboardingSetup,
  type StandInOnboardingConfiguration,
} from './StandInOnboardingSetup'
import { StandInRouteState } from './StandInRouteState'
import type { StandInSettingsHandle } from './StandInSettingsPage'
import { useStandInModels } from './useStandInModels'
import { standInSettingsForChat } from './personalStandInSettingsResource'
import { dequal } from 'dequal'

const examples = [
  { id: 'daily_brief', icon: Sunrise },
  { id: 'meeting_prep', icon: CalendarDays },
  { id: 'project_followup', icon: ClipboardList },
  { id: 'dingtalk_reply', icon: MessageSquare },
  { id: 'weekly_review', icon: History },
] as const

/** Loads account-scoped setup and keeps optional usage examples separate from activation. */
type StandInOnboardingProps = {
  api: StandInExecutorApi
  userId: number
  deviceId: string
  active?: boolean
  startOnDemand?: boolean
  bypass?: boolean
  managedRecovery?: boolean
  guideOpen?: boolean
  onGuideClose?(): void
  onOpenConversation?(): void
  onExampleSelect?(prompt: string): void
  onClose?(): void
  configuration: StandInOnboardingConfiguration
  children(resumeSetup?: ReactNode, launch?: StandInLaunch): ReactNode
}

export interface StandInLaunch {
  busy: boolean
  error?: string
  start(): Promise<boolean>
  openAdvanced?(): void
}

export function StandInOnboarding(props: StandInOnboardingProps) {
  const [owner, setOwner] = useState({ api: props.api, revision: 0 })
  if (owner.api !== props.api) setOwner({ api: props.api, revision: owner.revision + 1 })
  return (
    <StandInOnboardingContent
      key={JSON.stringify([owner.revision, props.userId, props.deviceId])}
      {...props}
    />
  )
}

function StandInOnboardingContent({
  api,
  userId,
  deviceId,
  active = true,
  startOnDemand = false,
  bypass: skipOnboarding = false,
  managedRecovery = false,
  guideOpen = false,
  onGuideClose,
  onOpenConversation,
  onExampleSelect,
  onClose,
  children,
  configuration,
}: StandInOnboardingProps) {
  const bypass = skipOnboarding || managedRecovery
  const { t, i18n } = useTranslation('common')
  const scopeId = useId()
  const [setup, setSetup] = useState<'runtime' | 'advanced'>()
  const createQuery = (language: string, initialData?: StandInOnboardingResult) => ({
    language,
    resource: createAsyncResource(
      JSON.stringify([userId, deviceId, language]),
      () => api.onboarding(userId, deviceId, language),
      { refreshOnSubscribe: true, initialData }
    ),
  })
  const [query, setQuery] = useState(() => createQuery(i18n.language))
  if (query.language !== i18n.language) {
    setQuery(createQuery(i18n.language, query.resource.getSnapshot().data))
  }
  const resource = query.resource
  const observationKey = JSON.stringify([bypass, guideOpen, setup])
  const subscribe = useCallback(
    (listener: () => void) => resource.subscribe(listener, observationKey),
    [resource, observationKey]
  )
  const snapshot = useSyncExternalStore(
    deviceId && active && (!bypass || guideOpen || setup) ? subscribe : subscribeIdleResource,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const result = snapshot.data
  const [completionError, setCompletionError] = useState<{ receipt: unknown; cause: unknown }>()
  const loadError =
    snapshot.status === 'error' || snapshot.error !== undefined
      ? getStandInErrorMessage(snapshot.error)
      : null
  const error =
    completionError && completionError.receipt === result
      ? getStandInErrorMessage(completionError.cause)
      : loadError
  const [saving, setSaving] = useState(false)
  const [recovering, setRecovering] = useState(false)
  const [recoveryError, setRecoveryError] = useState<string>()
  const [launchPending, setLaunchPending] = useState(false)
  const settings = configuration.settings
  const loadLaunchModels = Boolean(
    startOnDemand && active && settings && !bypass && !result?.state.completed
  )
  const launchModels = useStandInModels(
    configuration.services,
    {
      enabled: true,
      prompt: '',
      executionDeviceId: deviceId,
      version: settings?.version ?? 0,
      model: settings?.primary?.model,
    },
    loadLaunchModels
  )
  const lifecycle =
    settings?.executionDeviceId === deviceId && settings.userId === userId
      ? settings.lifecycle?.status
      : undefined
  const recover = async () => {
    if (!lifecycle || recovering) return
    setRecovering(true)
    setRecoveryError(undefined)
    try {
      await api.lifecycle(userId, deviceId, lifecycle === 'stopped' ? 'start' : 'stop')
      await configuration.onReload()
    } catch (cause) {
      setRecoveryError(getStandInErrorMessage(cause))
    } finally {
      setRecovering(false)
    }
  }
  const [dismissed, setDismissed] = useState(false)
  const [previousActive, setPreviousActive] = useState(active)
  if (previousActive !== active) {
    setPreviousActive(active)
    if (!active) setDismissed(false)
  }
  const checking = active && !bypass && !dismissed && !result && !error
  const open =
    active &&
    !lifecycle &&
    (guideOpen ||
      (startOnDemand
        ? Boolean(setup)
        : !bypass && !dismissed && !!(result || error) && !result?.state.completed))
  const setupRef = useRef<Pick<StandInSettingsHandle, 'requestLeave'>>(null)
  const [setupBusy, setSetupBusy] = useState(false)
  const [scopeTitle, setScopeTitle] = useState<string | null>(null)
  const [scopePageTitle, setScopePageTitle] = useState<string | null>(null)
  const scopeTitleChanged = useCallback((title: string | null, pageTitle: string | null) => {
    setScopeTitle(title)
    setScopePageTitle(pageTitle)
  }, [])
  const settingsTitle = t('standIn.onboarding.connect_title')
  const showConnectionPath = !guideOpen && Boolean(scopeTitle)
  const pageTitle = guideOpen
    ? t('standIn.onboarding.examples_dialog_title')
    : scopePageTitle || scopeTitle || settingsTitle
  const [backSlot, setBackSlot] = useState<HTMLDivElement | null>(null)
  const [footerSlot, setFooterSlot] = useState<HTMLDivElement | null>(null)
  const leaveSetup = (leaveWorkspace: boolean) => {
    const dismiss = () => {
      if (saving || setupBusy) return
      setDismissed(true)
      if (guideOpen) onGuideClose?.()
      else if (startOnDemand) setSetup(undefined)
      else if (leaveWorkspace) onClose?.()
      else onOpenConversation?.()
    }
    if (setupRef.current) setupRef.current.requestLeave(dismiss)
    else dismiss()
  }
  const close = () => leaveSetup(true)
  const dialogRef = useRef<HTMLElement>(null)
  const complete = async (openConversation: boolean) => {
    if (saving) return false
    setSaving(true)
    setCompletionError(undefined)
    try {
      const completed = await api.completeOnboarding(
        userId,
        deviceId,
        false,
        '09:00',
        i18n.language
      )
      if (!resource.hasSubscribers()) return false
      if (openConversation) onOpenConversation?.()
      resource.update(() => completed)
      setSetup(undefined)
      onGuideClose?.()
      return true
    } catch (cause) {
      setCompletionError({ receipt: resource.getSnapshot().data, cause })
      return false
    } finally {
      setSaving(false)
    }
  }
  const launch: StandInLaunch | undefined = startOnDemand
    ? {
        busy:
          launchPending ||
          checking ||
          configuration.loading ||
          (loadLaunchModels && launchModels.loading),
        error: error ?? configuration.error ?? undefined,
        openAdvanced:
          !bypass && !lifecycle && result && !result.state.completed && !loadError
            ? () => setSetup('advanced')
            : undefined,
        async start() {
          if (launchPending || lifecycle || configuration.loading) return false
          if (bypass || result?.state.completed) return true
          if (!result || loadError) return false
          const model = launchModels.resolve(launchModels.selectedModel)
          if (!settings || !model) {
            setSetup('runtime')
            return false
          }
          setLaunchPending(true)
          try {
            const next = standInSettingsForChat(settings, model)
            if (!dequal(next, settings) && !(await configuration.onSave(next))) return false
            return await complete(false)
          } finally {
            setLaunchPending(false)
          }
        },
      }
    : undefined
  const resumeSetup = !startOnDemand &&
    active &&
    dismissed &&
    !guideOpen &&
    !bypass &&
    !result?.state.completed && (
      <StandInRouteState
        role="status"
        title={settingsTitle}
        description={t('standIn.onboarding.setup_required')}
        actions={
          <Button
            type="button"
            size="sm"
            className="min-h-11 md:min-h-9"
            data-testid="stand-in-onboarding-resume"
            onClick={() => setDismissed(false)}
          >
            {t('standIn.onboarding.resume_setup')}
          </Button>
        }
      />
    )
  return (
    <>
      <div
        className="contents"
        inert={open}
        aria-hidden={open || undefined}
        data-testid="stand-in-onboarding-content"
      >
        {active && lifecycle && !managedRecovery && (
          <div className="flex flex-wrap items-center gap-2 px-5 py-2">
            <p>
              {t(
                lifecycle === 'stopped'
                  ? 'standIn.instance.stopped'
                  : 'standIn.instance.stop_pending'
              )}
            </p>
            <Button
              size="sm"
              variant="outline"
              className="min-h-11 md:min-h-8"
              data-testid="stand-in-resume-device"
              disabled={recovering}
              onClick={() => void recover()}
            >
              {t(
                lifecycle === 'stopped'
                  ? 'standIn.instance.resume_device'
                  : 'standIn.instance.retry_stop'
              )}
            </Button>
            {recoveryError && (
              <p role="alert" className="text-error">
                {recoveryError}
              </p>
            )}
          </div>
        )}
        {startOnDemand || result || dismissed || bypass || !active
          ? children(resumeSetup || undefined, launch)
          : null}
        {checking && !guideOpen && !startOnDemand ? (
          <p role="status" className="p-5 text-sm text-text-secondary">
            {t('standIn.onboarding.loading')}
          </p>
        ) : null}
      </div>
      {open &&
        createPortal(
          <div
            className="fixed inset-0 z-modal flex items-center justify-center bg-black/15 p-4"
            onMouseDown={event => {
              if (event.target === event.currentTarget) close()
            }}
          >
            <DialogSurface
              onClose={close}
              active={open}
              render={
                <section
                  ref={dialogRef}
                  aria-labelledby={`${scopeId}-title`}
                  tabIndex={-1}
                  className="flex max-h-[min(680px,calc(100dvh-3rem))] w-[92vw] max-w-[600px] flex-col overflow-hidden rounded-[20px] border border-border bg-background text-text-primary shadow-lg"
                  data-testid="stand-in-onboarding"
                />
              }
            >
              <header className="flex min-h-16 shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-3 md:px-6">
                <div className="flex min-w-0 items-center gap-2">
                  {showConnectionPath ? (
                    <nav
                      aria-label={t('standIn.workspace.settings_path')}
                      data-testid="stand-in-onboarding-navigation"
                      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-text-secondary"
                    >
                      <div ref={setBackSlot} className="min-w-0" />
                      <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
                      <h2
                        id={`${scopeId}-title`}
                        aria-current="page"
                        className="heading-sm min-w-0 break-words font-medium text-text-primary"
                        data-testid={
                          scopePageTitle ? 'stand-in-path-scope' : 'stand-in-path-source'
                        }
                      >
                        {pageTitle}
                      </h2>
                    </nav>
                  ) : (
                    <h2
                      id={`${scopeId}-title`}
                      className="heading-sm min-w-0 break-words font-medium"
                    >
                      {pageTitle}
                    </h2>
                  )}
                </div>
                {!showConnectionPath && (
                  <Button
                    variant="ghost"
                    className="h-11 shrink-0 md:h-9"
                    data-testid="stand-in-onboarding-close"
                    disabled={saving || setupBusy}
                    onClick={() => leaveSetup(guideOpen)}
                  >
                    {t(guideOpen || startOnDemand ? 'standIn.close' : 'standIn.onboarding.exit')}
                  </Button>
                )}
              </header>
              <div className="flex min-h-0 flex-col gap-5 overflow-y-auto px-5 py-5 md:px-6">
                {!guideOpen && (result || (error && configuration.onSelectDevice)) ? (
                  <StandInOnboardingSetup
                    ref={setupRef}
                    configuration={
                      result ? configuration : { ...configuration, settings: null, error: null }
                    }
                    api={api}
                    onComplete={complete}
                    onBusyChange={setSetupBusy}
                    backSlot={backSlot}
                    backLabel={
                      scopeTitle && scopePageTitle
                        ? t('standIn.onboarding.back_to_connection', { name: scopeTitle })
                        : t('standIn.onboarding.back_to_setup')
                    }
                    footerSlot={footerSlot}
                    runtimeOnly={setup === 'runtime'}
                    onScopeTitleChange={scopeTitleChanged}
                  />
                ) : result ? (
                  <>
                    <p className="text-sm text-text-secondary">
                      {t('standIn.onboarding.description')}
                    </p>
                    <section aria-labelledby={`${scopeId}-examples`} className="space-y-3">
                      <h3 id={`${scopeId}-examples`} className="text-sm font-medium">
                        {t('standIn.onboarding.examples_title')}
                      </h3>
                      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                        {examples.map(({ id, icon: Icon }) => (
                          <ControlButton
                            variant="outline"
                            size="sm"
                            type="button"
                            key={id}
                            data-testid={`stand-in-onboarding-example-${id}`}
                            disabled={saving || !onExampleSelect}
                            onClick={() => {
                              setDismissed(true)
                              onGuideClose?.()
                              onExampleSelect?.(t(`standIn.onboarding.examples.${id}.prompt`))
                            }}
                            className="flex min-w-0 items-start justify-start gap-3 whitespace-normal rounded-xl border border-border/50 bg-muted/40 p-3 text-left hover:border-text-muted hover:bg-muted disabled:opacity-45"
                          >
                            <Icon
                              aria-hidden="true"
                              className="mt-0.5 h-5 w-5 shrink-0 text-text-secondary"
                            />
                            <div className="min-w-0 flex-1 space-y-1 break-words">
                              <h4 className="text-sm font-medium">
                                {t(`standIn.onboarding.examples.${id}.title`)}
                              </h4>
                              <p className="text-sm leading-relaxed text-text-secondary">
                                {t(`standIn.onboarding.examples.${id}.prompt`)}
                              </p>
                            </div>
                          </ControlButton>
                        ))}
                      </div>
                      <p className="text-xs leading-relaxed text-text-secondary">
                        {t('standIn.onboarding.examples_scope')}
                      </p>
                    </section>
                  </>
                ) : !error ? (
                  <p role="status">{t('standIn.onboarding.loading')}</p>
                ) : null}
                {error ? (
                  <p role="alert" className="text-sm text-error">
                    {error}
                  </p>
                ) : null}
                {!result && error ? (
                  <Button
                    data-testid="stand-in-onboarding-retry"
                    onClick={() => void resource.reload()}
                  >
                    {t('standIn.reload')}
                  </Button>
                ) : null}
              </div>
              <div ref={setFooterSlot} className="shrink-0 empty:hidden" />
            </DialogSurface>
          </div>,
          document.body
        )}
    </>
  )
}
