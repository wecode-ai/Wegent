import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Monitor, RefreshCw } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '../../controls/Popover'
import { ModelReferenceField } from '../../controls/ModelReferenceField'
import { Button } from '../../markdown/Button'
import { negotiateCapabilities } from '../protocol'
import type { FeedModel, FeedTarget } from './deviceFeed'
import { projectFeed } from './feedController'
import { feedMessages } from './feedMessages'
import { feedConnection } from './bindings'

export default function FeedControls(
  props: FeedTarget & { locale: string; gatewayConfigured: boolean }
) {
  const { client, device, installation, locale } = props
  const labels = feedMessages(locale)
  const controller = projectFeed(props)
  const subscribe = useCallback(
    (listener: () => void) => controller.subscribe(listener, client),
    [controller, client]
  )
  const status = useSyncExternalStore(subscribe, controller.read, controller.read)
  const [open, setOpen] = useState(false)
  const [models, setModels] = useState<FeedModel[]>()
  const [failed, setFailed] = useState(false)
  const [modelId, setModelId] = useState('')
  const file = useRef<HTMLInputElement>(null)
  const capabilities =
    negotiateCapabilities(installation.release.manifest, installation.approved, props.disabled) ??
    []
  const permitted = ['data.read', 'data.write', 'agents.invoke'].every(cap =>
    capabilities.includes(cap)
  )
  const source = feedConnection(installation.release.manifest.readOperations, {
    capabilities,
    settings: installation.settings,
  })
  const catalog = useMemo(() => {
    const items = props.gatewayConfigured
      ? [...(models ?? []), { id: 'gateway', label: labels.gateway }]
      : (models ?? [])
    const byId = new Map<string, FeedModel>()
    const options = items.map(item => {
      byId.set(item.id, item)
      return { id: item.id, label: item.label, testId: 'workbench-feed-model-' + item.id }
    })
    return { first: items[0], byId, options }
  }, [models, props.gatewayConfigured, labels.gateway])
  const model = catalog.byId.get(modelId) ?? catalog.first
  const ready = Boolean(models && model && permitted && !status.active)
  const changeOpen = (next: boolean) => {
    setOpen(next)
    if (!next || !permitted || (models?.length && !failed)) return
    setFailed(false)
    void device.models().then(setModels, () => {
      setFailed(true)
      setModels([])
    })
  }
  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto"
            data-testid="workbench-feed-settings"
          >
            {status.active ? (
              <RefreshCw className={status.phase ? 'motion-safe:animate-spin' : ''} />
            ) : (
              <Monitor />
            )}
            {status.failed
              ? labels.stopped
              : status.phase
                ? labels[status.phase]
                : status.watching
                  ? labels.watching
                  : labels.button}
          </Button>
        }
      />
      <PopoverContent
        align="end"
        className="flex max-h-[80dvh] w-96 max-w-full flex-col gap-3 overflow-y-auto p-4 text-sm"
      >
        <div className="font-medium">{labels.title}</div>
        <div className="text-text-secondary">
          {source ? labels.source + ' · ' + source : labels.missing}
        </div>
        {!permitted ? (
          <p>{labels.permissions}</p>
        ) : (
          <>
            <div className="flex flex-col gap-1">
              <span>{labels.model}</span>
              {status.active ? (
                <span>{status.model}</span>
              ) : !models ? (
                <span>{labels.loading}</span>
              ) : !model ? (
                <p data-testid="workbench-feed-no-model">{labels.noModel}</p>
              ) : (
                <ModelReferenceField
                  locale={locale}
                  testId="workbench-feed-model"
                  accessibleLabel={labels.model}
                  value={model.id}
                  options={catalog.options}
                  onChange={setModelId}
                />
              )}
              {failed && <p className="text-destructive">{labels.listFailed}</p>}
            </div>
            <p className="text-text-secondary">{labels.consent}</p>
            {source && <p className="text-text-secondary">{labels.hint}</p>}
          </>
        )}
        <div role="status" data-testid="workbench-feed-status">
          {status.checkedAt && (
            <div className="text-text-secondary">
              {labels.last} · {new Date(status.checkedAt).toLocaleTimeString(locale)}
            </div>
          )}
          {status.failed ? (
            <p className="text-destructive">{labels.errors[status.failed]}</p>
          ) : status.phase ? (
            labels[status.phase]
          ) : (
            status.outcome && labels[status.outcome]
          )}
        </div>
        {status.active ? (
          <Button
            size="sm"
            variant="outline"
            onClick={controller.stop}
            data-testid="workbench-feed-stop"
          >
            {labels.stop}
          </Button>
        ) : (
          permitted && (
            <>
              {source && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    disabled={!ready}
                    onClick={() => controller.start(props, model, true)}
                    data-testid="workbench-feed-watch"
                  >
                    {labels.watch}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!ready}
                    onClick={() => controller.start(props, model, false)}
                    data-testid="workbench-feed-once"
                  >
                    {labels.once}
                  </Button>
                </div>
              )}
              {installation.release.manifest.feedImport === true && (
                <div className="border-t border-border pt-2">
                  <input
                    ref={file}
                    type="file"
                    hidden
                    accept=".json,application/json"
                    data-testid="workbench-feed-file"
                    onChange={event => {
                      const capture = event.target.files?.[0]
                      event.target.value = ''
                      if (ready && capture) controller.start(props, model, false, capture)
                    }}
                  />
                  <Button
                    size="sm"
                    variant="link"
                    className="px-0"
                    disabled={!ready}
                    onClick={() => file.current?.click()}
                    data-testid="workbench-feed-import"
                  >
                    {labels.file}
                  </Button>
                  <p className="text-text-secondary">{labels.sample}</p>
                </div>
              )}
            </>
          )
        )}
      </PopoverContent>
    </Popover>
  )
}
