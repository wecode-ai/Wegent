import { ProjectWorkbenchMenu } from '../project-shell/ProjectShell'
import { AppFrame } from './AppFrame'
import { NativeIssueHost } from './IssueWorkbenchLinks'
import { negotiateCapabilities } from './protocol'
import { lazy, Suspense, useState, type ReactNode } from 'react'
import { Check, Settings2 } from 'lucide-react'
import { appIcon, viewIcon } from './icons'
import { Popover, PopoverTrigger, PopoverContent } from '../controls/Popover'
import { ChevronDown } from 'lucide-react'
import { PageControls } from './PageControls'
import { leaveWorkbench } from './leave'
import { Button } from '../markdown/Button'
import { type FrameBindings, validLocation } from './bridge'
import type { WorkbenchClient } from './client'
import { eligibleFeed } from './feeds/bindings'
import type { FeedDevice } from './feeds/deviceFeed'
import { messages } from './messages'
import { useRegistry } from './registry'

const FeedControls = lazy(() => import('./feeds/FeedControls'))
type View = { id: string; label: string }
export interface ProjectWorkbenchHostProps extends Omit<
  FrameBindings,
  'setDirty' | 'confirmConnector'
> {
  children: ReactNode
  client: WorkbenchClient
  feedDevice?: FeedDevice
  nativeViews: View[]
  currentView?: string
  onNativeView(id: string): void
  onManage(): void
}

function SwitcherList({
  client,
  locale,
  nativeViews,
  currentView,
  selected,
  onSelect,
  onManage,
}: Pick<ProjectWorkbenchHostProps, 'client' | 'locale' | 'nativeViews' | 'currentView'> & {
  selected?: string
  onSelect(view: string, native: boolean): void
  onManage(): void
}) {
  const registry = useRegistry(client, 'switcher')
  const labels = messages(locale)
  function option(view: View, native: boolean, icon?: string) {
    const current = native ? !selected && currentView === view.id : selected === view.id
    const Icon = native ? viewIcon(view.id) : appIcon(icon)
    const suffix = native && view.id === 'board' ? 'native' : view.id
    return (
      <Button
        key={view.id}
        variant="ghost"
        size="sm"
        className="w-full shrink-0 justify-start gap-2.5 px-2.5 font-normal aria-current:bg-muted"
        aria-current={current ? 'page' : undefined}
        data-testid={'project-workbench-switcher-option-' + suffix}
        onClick={() => onSelect(view.id, native)}
      >
        <Icon className="text-text-secondary" />
        <span className="truncate">{view.label}</span>
        {current && <Check className="ml-auto" />}
      </Button>
    )
  }
  return (
    <>
      {nativeViews.map(view => option(view, true))}
      {registry.state?.installations.map(
        item =>
          item.enabled &&
          item.release.granted &&
          option({ id: item.id, label: item.name }, false, item.release.manifest.icon)
      )}
      {registry.pending && (
        <span role="status" className="p-2 text-sm text-text-secondary">
          {labels.loading}
        </span>
      )}
      {registry.failed && (
        <Button
          variant="ghost"
          size="sm"
          data-testid="workbench-switcher-retry"
          onClick={() => void registry.refresh()}
        >
          {labels.retry}
        </Button>
      )}
      <PageControls registry={registry} labels={labels} list="installations" />
      {registry.state?.canManage && (
        <div className="mt-1 border-t border-border pt-1">
          <Button
            variant="ghost"
            size="sm"
            className="w-full justify-start gap-2.5 px-2.5 font-normal"
            data-testid="project-workbench-manage"
            onClick={onManage}
          >
            <Settings2 className="text-text-secondary" />
            {labels.manage}
          </Button>
        </div>
      )}
    </>
  )
}

export function ProjectWorkbenchHost(props: ProjectWorkbenchHostProps) {
  const { client, locale, location, children, onNavigate } = props
  const isNative = location.native === true
  const registry = useRegistry(client, 'summary', isNative ? undefined : location.installationId)
  const [switching, setSwitching] = useState(false)
  const labels = messages(locale)
  const { state } = registry
  const view = props.nativeViews.find(v => v.id === props.currentView) ?? props.nativeViews[0]
  const [attempt, setAttempt] = useState(0)
  const target = location.native ? null : (location.installationId ?? state?.defaultInstallationId)
  const selected = state?.installations[0]
  const app =
    target && selected?.enabled && selected.release.granted && selected.id === target
      ? selected
      : undefined
  const key = [
    registry.clientId,
    app?.id,
    app?.revision,
    props.unsupportedCapabilities?.join(','),
    attempt,
  ].join(':')
  const navigate = (value: string, native: boolean) => {
    setSwitching(false)
    leaveWorkbench(client.projectId, () => {
      if (native) props.onNativeView(value)
      else onNavigate({ installationId: value })
    })
  }
  const Icon = app ? appIcon(app.release.manifest.icon) : appIcon()
  const waiting = !location.native && !state && !registry.failed
  const incompatible =
    app && !negotiateCapabilities(app.release.manifest, app.approved, props.unsupportedCapabilities)
  const unavailable =
    !state?.disabled &&
    !waiting &&
    Boolean(location.installationId) &&
    !location.native &&
    (!app || (location.loc !== undefined && !validLocation(location.loc)))

  const showNative = !app && !waiting && !unavailable
  const menu = !state?.disabled && (
    <div
      className={
        showNative
          ? 'ml-2 flex shrink-0 items-center text-sm text-text-primary'
          : 'flex shrink-0 items-center gap-1 border-b border-border px-3 py-1 text-sm text-text-primary'
      }
    >
      <Popover open={switching} onOpenChange={setSwitching}>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="min-w-0 max-w-full md:max-w-sm"
              data-testid="project-workbench-switcher"
              aria-label={labels.label}
            >
              <Icon className="text-text-secondary" />
              <span className="truncate">
                {showNative
                  ? labels.label
                  : unavailable
                    ? labels.unavailable
                    : (app?.name ?? view?.label ?? labels.native)}
              </span>
              <ChevronDown />
            </Button>
          }
        />
        <PopoverContent
          align="start"
          className="flex max-h-[70dvh] w-64 max-w-full flex-col overflow-y-auto p-1"
        >
          {switching && (
            <SwitcherList
              client={client}
              locale={locale}
              nativeViews={props.nativeViews}
              currentView={view?.id}
              selected={target ?? undefined}
              onSelect={navigate}
              onManage={() => {
                setSwitching(false)
                leaveWorkbench(client.projectId, props.onManage)
              }}
            />
          )}
        </PopoverContent>
      </Popover>
      {state?.canManage &&
        props.feedDevice &&
        !incompatible &&
        app &&
        eligibleFeed(app.release.manifest) && (
          <Suspense fallback={null}>
            <FeedControls
              key={key}
              locale={locale}
              client={client}
              installation={app}
              gatewayConfigured={state.modelGatewayConfigured === true}
              device={props.feedDevice}
              disabled={props.unsupportedCapabilities}
            />
          </Suspense>
        )}
      {registry.failed && (
        <Button
          data-testid="workbench-read-retry"
          variant="ghost"
          size="sm"
          tooltip={labels.readFailed}
          onClick={() => void registry.refresh()}
        >
          {labels.retry}
        </Button>
      )}
    </div>
  )
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="project-workbench-host">
      {!showNative && menu}
      {incompatible ? (
        <div role="alert" className="m-auto text-sm">
          {labels.unsupported}
        </div>
      ) : waiting ? (
        <div role="status" className="m-auto text-sm">
          {labels.loading}
        </div>
      ) : unavailable ? (
        <div className="m-auto flex flex-col items-center gap-3 text-sm">
          <span role="alert">{labels.unavailable}</span>
          <Button
            variant="outline"
            data-testid="workbench-return-native"
            onClick={() => navigate('board', true)}
          >
            {labels.native}
          </Button>
        </div>
      ) : app ? (
        <AppFrame
          key={key}
          {...props}
          installation={app}
          retry={() => setAttempt(value => value + 1)}
        />
      ) : (
        <NativeIssueHost.Provider
          value={
            state?.disabled
              ? false
              : {
                  onHostAction: props.onHostAction,
                  unsupportedCapabilities: props.unsupportedCapabilities,
                }
          }
        >
          <ProjectWorkbenchMenu.Provider value={menu}>{children}</ProjectWorkbenchMenu.Provider>
        </NativeIssueHost.Provider>
      )}
    </div>
  )
}
