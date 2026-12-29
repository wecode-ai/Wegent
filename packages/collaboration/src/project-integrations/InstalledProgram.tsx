import { useCallback, useState, useSyncExternalStore } from 'react'
import {
  Clock3,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
  SquareTerminal,
  Workflow,
} from 'lucide-react'
import { Button } from '../markdown/Button'
import { SelectField } from '../controls/SelectField'
import type { Binding, Installed, IntegrationError, Target } from './contract'
import { job, failure } from './controller'
import { errorLabel, labels } from './messages'
import { Access } from './Access'
import { Results, ReviewChange } from './Results'
import { RunDetails, RunToggle } from './RunDetails'
import { IssueConflict } from './contract'

function intervalLabel(seconds: number, zh: boolean) {
  return seconds < 60 ? seconds + (zh ? ' 秒' : ' sec') : seconds / 60 + (zh ? ' 分钟' : ' min')
}

export function InstalledProgram({
  target,
  binding,
  zh,
  openIssue,
  edit,
  removed,
}: {
  target: Target
  binding: Installed
  zh: boolean
  openIssue: (id: string) => void
  edit(): void
  removed: () => void
}) {
  const { device, changed } = target
  const controller = job(device, binding)
  const subscribe = useCallback(
    (notify: () => void) => controller.subscribe({ notify, changed }),
    [controller, changed]
  )
  const status = useSyncExternalStore(subscribe, controller.snapshot)
  const [inspecting, setInspecting] = useState(false)
  const [showAccess, setShowAccess] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState<IntegrationError>()
  const [interval, setIntervalValue] = useState(() => String((status.interval ?? 120000) / 1000))
  const { id, name } = binding.definition
  const [details, setDetails] = useState<Binding>()
  const [pending, setPending] = useState(false)
  const program = status.binding ?? details
  async function act(action: 'access' | 'once' | 'watch') {
    setError(undefined)
    if (action !== 'access') {
      controller.start(
        target,
        program ?? binding,
        action === 'watch' ? { interval: Number(interval) * 1000 } : undefined
      )
      return
    }
    setPending(true)
    try {
      const loaded = program ?? (await device.get(binding, device.account))
      setDetails(loaded)
      setShowAccess(!showAccess)
      setRemoving(false)
    } catch (error) {
      setError(failure(error))
    } finally {
      setPending(false)
    }
  }
  const busy = pending || !!status.phase
  const watchInterval = status.interval && intervalLabel(status.interval / 1000, zh)
  const problem = error ?? status.error
  const lastRun =
    status.result?.report ??
    ((binding.lastRun?.at ?? 0) > (status.lastRun?.at ?? 0)
      ? binding.lastRun
      : (status.lastRun ?? binding.lastRun))
  const loadCheckpoint = useCallback(
    (signal: AbortSignal) => device.checkpoint(binding, AbortSignal.any([device.account, signal])),
    [device, binding]
  )
  const active = !!status.phase || !!watchInterval
  const waiting = status.retryAt !== undefined
  async function remove() {
    try {
      if (status.interval || status.phase) await controller.stop()
      await device.exclusive(id, device.account, () => device.remove(binding, device.account))
      removed()
    } catch (error) {
      setError(failure(error))
    }
  }
  return (
    <section data-testid={'integration-program-' + id} className="min-w-0 space-y-3 py-4">
      <div className="space-y-3" data-testid={'integration-run-' + id}>
        <div className="integration-columns">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-text-secondary">
              <Workflow className="size-4" aria-hidden />
            </span>
            <div className="min-w-0 space-y-1">
              <h4 className="break-words text-sm font-medium [overflow-wrap:anywhere]">{name}</h4>
              <span
                aria-live="polite"
                data-testid={'integration-phase-' + id}
                className="flex items-center gap-1.5 text-xs text-text-secondary"
              >
                {status.phase ? (
                  <RefreshCw className="size-3 shrink-0 motion-safe:animate-spin" aria-hidden />
                ) : waiting ? (
                  <Clock3 className="size-3 shrink-0" aria-hidden />
                ) : (
                  <span
                    aria-hidden
                    className={
                      'size-1.5 shrink-0 rounded-full ' +
                      (watchInterval ? 'bg-emerald-500' : 'bg-text-secondary/50')
                    }
                  />
                )}
                {status.phase
                  ? labels(zh)[status.phase]
                  : status.retryAt
                    ? (zh ? '下次重试 ' : 'Next retry ') +
                      new Date(status.retryAt).toLocaleTimeString(zh ? 'zh-CN' : 'en')
                    : watchInterval
                      ? (zh ? '持续同步 · 每 ' : 'Every ') + watchInterval
                      : status.error
                        ? zh
                          ? '已暂停'
                          : 'Paused'
                        : zh
                          ? '手动同步'
                          : 'Manual sync'}
              </span>
            </div>
          </div>
          {lastRun ? (
            <RunToggle
              id={id}
              header={lastRun}
              zh={zh}
              busy={busy}
              open={inspecting}
              toggle={() => setInspecting(!inspecting)}
            />
          ) : (
            <span className="text-xs text-text-secondary">
              {status.phase
                ? zh
                  ? '首次运行中'
                  : 'First run in progress'
                : zh
                  ? '尚未运行'
                  : 'No runs yet'}
            </span>
          )}
          <div className="integration-program-actions flex max-w-full flex-wrap items-center justify-self-end gap-1">
            <Button
              size="icon"
              variant="ghost"
              data-testid={'integration-sync-' + id}
              aria-label={zh ? '同步一次' : 'Sync once'}
              showTooltip
              disabled={busy}
              onClick={() => void act('once')}
            >
              <RefreshCw />
            </Button>
            {active ? (
              <Button
                size="sm"
                variant="outline"
                className="gap-1.5"
                data-testid={'integration-stop-' + id}
                onClick={() => void controller.stop()}
              >
                <Square />
                {zh ? '停止' : 'Stop'}
              </Button>
            ) : (
              <div className="flex max-w-full flex-wrap items-center gap-0.5 rounded-lg bg-muted px-0.5">
                <SelectField
                  density="compact"
                  appearance="plain"
                  className="w-auto"
                  testId={'integration-interval-' + id}
                  accessibleLabel={zh ? '同步间隔' : 'Sync interval'}
                  value={interval}
                  disabled={pending}
                  onChange={setIntervalValue}
                  options={[15, 60, 120, 300, 1800].map(n => ({
                    value: String(n),
                    label: intervalLabel(n, zh),
                    testId: 'integration-every-' + n,
                  }))}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  className="gap-1.5 px-2"
                  data-testid={'integration-watch-' + id}
                  disabled={pending}
                  aria-label={
                    device.remote
                      ? zh
                        ? '在选定设备持续同步'
                        : 'Watch on selected device'
                      : zh
                        ? '本机持续同步'
                        : 'Watch on this device'
                  }
                  onClick={() => void act('watch')}
                >
                  <Play />
                  {zh ? '持续同步' : 'Start sync'}
                </Button>
              </div>
            )}
            <Button
              size="icon"
              variant="ghost"
              showTooltip
              aria-label={zh ? '开发与调试' : 'Edit and debug'}
              disabled={busy}
              data-testid={'integration-edit-' + id}
              onClick={edit}
            >
              <SquareTerminal />
            </Button>
            <Button
              size="icon"
              variant={showAccess ? 'secondary' : 'ghost'}
              showTooltip
              aria-label={zh ? '接入权限' : 'Permissions'}
              data-testid={'integration-access-' + id}
              aria-expanded={showAccess}
              disabled={pending}
              onClick={() => void act('access')}
            >
              <ShieldCheck />
            </Button>
          </div>
        </div>
        {lastRun && (
          <RunDetails
            expanded={inspecting}
            zh={zh}
            header={lastRun}
            errorShown={!!problem && problem.code === lastRun.error}
            busy={busy}
            id={id}
            current={status.result && { state: status.result.state, report: status.result.report }}
            load={loadCheckpoint}
          />
        )}
      </div>
      {showAccess && program && (
        <div className="space-y-3 rounded-xl bg-muted/40 p-4">
          <Access
            binding={program}
            zh={zh}
            busy={busy}
            openBrowserSource={device.openBrowserSource}
          />
          {removing ? (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <p>
                {zh
                  ? '移除此程序并停止同步，保留已有事项和操作回执。'
                  : 'Remove the program and stop syncing. Keep existing issues and receipts.'}
              </p>
              <Button
                size="sm"
                variant="destructive"
                data-testid={'integration-remove-confirm-' + id}
                onClick={() => void remove()}
              >
                {zh ? '确认移除' : 'Remove'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                data-testid={'integration-remove-cancel-' + id}
                onClick={() => setRemoving(false)}
              >
                {zh ? '取消' : 'Cancel'}
              </Button>
            </div>
          ) : (
            <Button
              size="sm"
              variant="destructive-ghost"
              disabled={busy}
              data-testid={'integration-remove-' + id}
              onClick={() => setRemoving(true)}
            >
              {zh ? '移除程序' : 'Remove program'}
            </Button>
          )}
        </div>
      )}
      {problem && (
        <p role="alert" className="break-words text-sm text-destructive">
          {errorLabel(problem, zh)}
        </p>
      )}
      {problem instanceof IssueConflict && program && (
        <ReviewChange
          project={target.project}
          zh={zh}
          review={problem}
          busy={busy}
          openIssue={openIssue}
          apply={() => controller.start(target, program, { review: problem })}
        />
      )}
      {status.result && program && (
        <Results
          project={target.project}
          binding={program}
          zh={zh}
          summary={status.result}
          expandedRun={inspecting}
          openIssue={openIssue}
          busy={busy}
          confirm={confirm => controller.start(target, program, { confirm })}
        />
      )}
    </section>
  )
}
