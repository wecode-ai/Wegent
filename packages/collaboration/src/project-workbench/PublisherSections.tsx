import { WorkbenchPreview } from './WorkbenchPreview'
import type { PreparePreview } from './preview'
import { useCallback, useRef, useState } from 'react'
import { TextField } from '../controls/TextField'
import { Button } from '../markdown/Button'
import type { WorkbenchParams, Release, WorkbenchState } from './client'
import type { ProjectBundle } from './bundle'
import { BundlePicker, type BundleReader } from './BundlePicker'
import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
import { type Labels } from './messages'

interface Controls {
  labels: Labels
  save(input: WorkbenchParams): Promise<boolean>
}

export function Upload({
  save,
  labels,
  identity,
  prepare,
}: Pick<Controls, 'save' | 'labels'> & {
  identity?: { appId: string; name: string }
  prepare: PreparePreview
}) {
  const [bundle, setBundle] = useState<ProjectBundle>()
  const [name, setName] = useState('')
  const [reading, setReading] = useState(false)
  const [notice, setNotice] = useState('')
  const operation = useRef<AbortController | null>(null)
  const attach = useCallback((node: HTMLElement | null) => {
    if (node) return () => operation.current?.abort()
  }, [])
  async function load(read: BundleReader) {
    if (operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setReading(true)
    setNotice('')
    setBundle(undefined)
    try {
      const result = await read(controller.signal)
      if (controller.signal.aborted) return
      setBundle(result)
      setName(result.name)
    } catch {
      if (!controller.signal.aborted) setNotice(labels.invalid)
    } finally {
      operation.current = null
      if (!controller.signal.aborted) setReading(false)
    }
  }
  return (
    <section ref={attach} className="grid gap-2 border-t border-border pt-4">
      <h3 className="font-medium">{labels.choose}</h3>
      <BundlePicker publisher labels={labels} disabled={reading} load={load} />
      {reading && <span role="status">{labels.reading}</span>}
      {notice && <span role="status">{notice}</span>}
      {bundle && (
        <div className="flex flex-wrap items-center gap-2">
          <TextField
            aria-label={labels.name}
            data-testid="workbench-name"
            value={identity?.name ?? name}
            readOnly={!!identity}
            onChange={event => setName(event.target.value)}
          />
          <span>{bundle.manifest.version}</span>
          <Button
            variant="primary"
            data-testid="workbench-publish"
            disabled={!identity && !name.trim()}
            onClick={async () => {
              if (
                await save({
                  ...bundle,
                  name: identity?.name ?? name.trim(),
                  appId: identity?.appId,
                  action: 'publish',
                })
              ) {
                setBundle(undefined)
                setNotice(labels.published)
              }
            }}
          >
            {labels.publish}
          </Button>
          <WorkbenchPreview
            labels={labels}
            manifest={bundle.manifest}
            prepare={signal =>
              prepare(
                {
                  action: 'preview',
                  manifest: bundle.manifest,
                  files: bundle.files,
                },
                signal,
              )
            }
          />
        </div>
      )}
    </section>
  )
}

export function Catalog({
  state,
  labels,
  save,
}: Pick<Controls, 'labels' | 'save'> & {
  state: Pick<WorkbenchState, 'catalog'>
}) {
  const [target, setTarget] = useState('')
  const [active, setActive] = useState('')
  const [saved, setSaved] = useState(false)
  const distribute = async (action: 'grant' | 'revoke', release: Release) => {
    const targetProjectId = target.trim()
    if (!targetProjectId) return
    setSaved(await save({ action, appId: release.appId, targetProjectId }))
  }
  return (
    <section className="grid gap-2">
      <h3 className="font-medium">{labels.versions}</h3>
      <p className="text-text-secondary">{labels.distributionHint}</p>
      {!state.catalog.length && <p>{labels.noApps}</p>}
      {state.catalog.map(release => (
        <div key={release.id} className="flex flex-wrap items-center gap-2">
          <span className="mr-auto break-all">
            {release.name} · {release.version}
          </span>
          {release.scanReport && (
            <CollapsibleRoot className="min-w-0 max-w-full text-text-secondary">
              <CollapsibleTrigger data-testid={'workbench-scan-' + release.id}>
                {release.scanStatus === 'passed' ? labels.scanPassed : labels.scanReport}
              </CollapsibleTrigger>
              <CollapsiblePanel keepMounted={false}>
                <pre
                  className="max-h-48 overflow-auto whitespace-pre-wrap break-all p-2 text-xs"
                  aria-label={labels.scanReport}
                >
                  {JSON.stringify(release.scanReport, null, 2)}
                </pre>
              </CollapsiblePanel>
            </CollapsibleRoot>
          )}
          {release.owned && (
            <Button
              size="sm"
              variant="destructive-ghost"
              data-testid={'workbench-withdraw-' + release.id}
              onClick={() =>
                void save({
                  action: 'withdraw',
                  releaseId: release.id,
                  appId: release.appId,
                })
              }
            >
              {labels.withdraw}
            </Button>
          )}
          {release.owned && (
            <Button
              size="sm"
              variant="ghost"
              data-testid={'workbench-distribute-' + release.id}
              aria-expanded={active === release.id}
              onClick={() => {
                setActive(active === release.id ? '' : release.id)
                setTarget('')
                setSaved(false)
              }}
            >
              {labels.distribute}
            </Button>
          )}
          {release.owned && release.id === active && (
            <div className="flex w-full flex-wrap items-center gap-2">
              <TextField
                data-testid="workbench-grant-target"
                aria-label={labels.target}
                placeholder={labels.target}
                value={target}
                className="flex-1"
                onChange={event => {
                  setSaved(false)
                  setTarget(event.target.value)
                }}
              />
              <Button
                size="sm"
                variant="primary"
                data-testid="workbench-grant-other"
                disabled={!target.trim()}
                onClick={() => void distribute('grant', release)}
              >
                {labels.grantOther}
              </Button>
              <Button
                size="sm"
                variant="destructive-ghost"
                data-testid="workbench-revoke-other"
                disabled={!target.trim()}
                onClick={() => void distribute('revoke', release)}
              >
                {labels.revoke}
              </Button>
              {saved && (
                <span role="status" className="w-full text-text-secondary">
                  {labels.grantedOther}
                </span>
              )}
            </div>
          )}
        </div>
      ))}
    </section>
  )
}
