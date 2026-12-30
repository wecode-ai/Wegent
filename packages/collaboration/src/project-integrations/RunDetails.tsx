import { useMemo, useState, useSyncExternalStore } from 'react'
import { CheckCircle2, ChevronDown, CircleAlert, Clock3 } from 'lucide-react'
import { JsonText } from './PagedText'
import { Button } from '../markdown/Button'
import {
  type Checkpoint,
  type RunHeader,
  type RunReport,
  type State,
  IntegrationError,
} from './contract'
import { errorLabel } from './messages'
import { failure } from './report'

export function outcomeLabel(run: RunHeader, zh: boolean) {
  if (run.mode === 'preview')
    return zh ? '仅预览，未保存进度' : 'Preview only. Progress was not saved.'
  switch (run.outcome) {
    case 'started':
      return zh
        ? '未记录运行结果，请核对进度后再同步'
        : 'No completion recorded. Check progress before syncing.'
    case 'complete':
      if (run.pending) return zh ? '待核对回执' : 'Check receipt'
      return zh ? '已同步' : 'Synced'
    case 'waiting':
      return zh
        ? '仍有批次或操作待处理，进度未推进。重新同步可核对最新结果'
        : 'Checkpoint unchanged. Sync again to check outstanding work.'
    case 'sent':
      return zh ? '已发送。再次同步以读取后续结果' : 'Sent. Sync again to read the outcome.'
    case 'declined':
      return zh ? '已拒绝。再次同步以读取后续结果' : 'Declined. Sync again to read the outcome.'
    case 'failed':
      return zh ? '上次同步未完成' : 'Last sync incomplete'
    case 'stopped':
      return zh ? '已停止，请核对已执行的操作' : 'Stopped. Check completed operations.'
  }
}

const runTime = {
  zh: new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }),
  en: new Intl.DateTimeFormat('en-GB', {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }),
}

function runLabel(run: RunHeader, zh: boolean) {
  if (run.mode === 'preview') return zh ? '试跑完成' : 'Preview ready'
  switch (run.outcome) {
    case 'waiting':
      return zh ? '待处理' : 'Needs attention'
    case 'started':
      return zh ? '待核对' : 'Check result'
    case 'stopped':
      return zh ? '已停止' : 'Stopped'
    case 'failed':
      return zh ? '同步未完成' : 'Incomplete'
    case 'sent':
      return zh ? '已发送' : 'Sent'
    case 'declined':
      return zh ? '已拒绝' : 'Declined'
    case 'complete':
      return outcomeLabel(run, zh)
  }
}

export function RunToggle({
  id,
  zh,
  header,
  busy,
  open,
  toggle,
}: Pick<Props, 'id' | 'zh' | 'header' | 'busy'> & {
  open: boolean
  toggle(): void
}) {
  const failed = header.outcome === 'failed'
  const done = (header.outcome === 'complete' && !header.pending) || header.outcome === 'sent'
  const Icon = done ? CheckCircle2 : failed ? CircleAlert : Clock3
  const label = open ? (zh ? '收起详情' : 'Hide details') : zh ? '运行详情' : 'Run details'
  const date = new Date(header.at)
  return (
    <Button
      data-testid={'integration-inspect-' + id}
      variant="ghost"
      className="-mx-2 w-fit max-w-full justify-start gap-2 px-2 py-1 text-left font-normal"
      disabled={busy && !open}
      aria-expanded={open}
      aria-label={
        label + ' · ' + runLabel(header, zh) + ' · ' + date.toLocaleString(zh ? 'zh-CN' : 'en')
      }
      tooltip={label}
      onClick={toggle}
    >
      <Icon
        aria-hidden
        className={
          done
            ? 'text-emerald-600 dark:text-emerald-400'
            : failed
              ? 'text-destructive'
              : 'text-text-secondary'
        }
      />
      <span className="space-y-0.5">
        <span className="block">{runLabel(header, zh)}</span>
        <time
          dateTime={date.toISOString()}
          className="block text-xs tabular-nums text-text-secondary"
        >
          {(zh ? runTime.zh : runTime.en).format(date)}
        </time>
      </span>
      <ChevronDown
        className={open ? 'rotate-180 text-text-secondary' : 'text-text-secondary'}
        aria-hidden
      />
    </Button>
  )
}

export function Steps({ steps, zh }: { steps: string[]; zh: boolean }) {
  if (!steps.length) return null
  return (
    <p className="max-h-24 overflow-auto break-words" data-testid="integration-browser-steps">
      {zh ? '调用顺序' : 'Calls'} · {steps.join(' → ')}
      {steps.some(step => step.endsWith(' (cache)')) && (
        <span className="block">
          {zh
            ? 'cache 表示复用相同输入的模型结果'
            : 'cache means a model result with matching input was reused.'}
        </span>
      )}
    </p>
  )
}

export function Samples({ samples, zh }: { samples: RunReport['samples']; zh: boolean }) {
  if (!samples?.length) return null
  return (
    <div className="space-y-2" data-testid="integration-debug-samples">
      <p className="text-xs text-text-secondary">
        {zh
          ? '试跑样本仅供当前查看，不会保存或发送给开发模型。'
          : 'Preview samples are not saved or sent to the development model.'}
      </p>
      {samples.map(({ label, value }, index) => (
        <div key={index} className="space-y-1">
          <p className="break-all text-xs font-medium">{label}</p>
          <JsonText
            className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-2 text-xs"
            value={value}
            zh={zh}
          />
        </div>
      ))}
    </div>
  )
}

function ProgressValue({ title, value, zh }: { title: string; value: State; zh: boolean }) {
  return (
    <div className="min-w-0 space-y-1">
      <p>{title}</p>
      <JsonText
        className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-2 text-text-primary"
        value={value}
        zh={zh}
      />
    </div>
  )
}

interface Props {
  id: string
  zh: boolean
  header: RunHeader
  current?: Checkpoint
  proposed?: State
  load?: (signal: AbortSignal) => Promise<Checkpoint>
  busy: boolean
  errorShown?: boolean
  expanded?: boolean
}

function checkpointResource(load: Props['load'], revision: string) {
  type Snapshot = { loading?: boolean; saved?: Checkpoint; error?: IntegrationError }
  let value: Snapshot = { loading: !!revision }
  return {
    snapshot: () => value,
    subscribe(notify: () => void) {
      if (!load || !value.loading) return () => {}
      const task = new AbortController()
      const finish = (next: Snapshot) => {
        if (task.signal.aborted) return
        value = next
        notify()
      }
      void load(task.signal).then(
        saved => finish({ saved }),
        error => finish({ error: failure(error) })
      )
      return () => task.abort()
    },
  }
}

function Writes({ report, zh }: { report: RunReport; zh: boolean }) {
  const counts = [
    [zh ? '写入事项' : 'Issues written', report.issues],
    [zh ? '写入工作台' : 'Records written', report.records],
    [zh ? '发送成功' : 'Sent', report.sent],
    [zh ? '待确认' : 'To review', report.waiting],
    [zh ? '未获发送回执' : 'Missing delivery receipts', report.pending],
    [zh ? '已拒绝' : 'Declined', report.declined],
  ] as const
  const summary = counts.filter(([, count]) => count).map(([label, count]) => label + ' ' + count)
  return (
    <p>
      {summary.join(' · ') ||
        (zh ? '本次未写入项目或发送数据' : 'No project writes or deliveries this run.')}
    </p>
  )
}

export function RunDetails({
  id,
  zh,
  header,
  current,
  load,
  busy,
  proposed,
  errorShown,
  expanded,
}: Props) {
  const [previewOpen, setPreviewOpen] = useState(false)
  const open = expanded ?? previewOpen
  const revision = open && !current && load ? header.at + '/' + header.outcome : ''
  const resource = useMemo(() => checkpointResource(load, revision), [load, revision])
  const { saved, loading, error } = useSyncExternalStore(resource.subscribe, resource.snapshot)
  const view = current ?? saved
  const report = view?.report
  const preview = header.mode === 'preview'
  const shown = report ?? header
  if (!preview && !open && !shown.pending && shown.outcome === 'complete') return null
  return (
    <div
      className="space-y-2 text-xs leading-5 text-text-secondary"
      data-testid={preview ? 'integration-run-' + id : undefined}
    >
      {preview && (
        <div className="flex flex-wrap items-center gap-x-4">
          <RunToggle
            id={id}
            zh={zh}
            header={header}
            busy={busy}
            open={open}
            toggle={() => setPreviewOpen(!open)}
          />
          <p>{outcomeLabel(header, zh)}</p>
        </div>
      )}
      {!preview && shown.outcome !== 'complete' && shown.outcome !== 'failed' && (
        <p>{outcomeLabel(shown, zh)}</p>
      )}
      {!preview && !!shown.pending && (
        <p>
          {zh
            ? '未获回执的操作可能已经执行。请以目标系统的记录为准，核实前不要重发。'
            : 'The operation may have succeeded. Verify the destination record before retrying.'}
        </p>
      )}
      {loading && <p role="status">{zh ? '正在读取运行详情…' : 'Loading run details…'}</p>}
      {preview && <Samples samples={report?.samples} zh={zh} />}
      {error && (
        <p role="alert" className="text-destructive">
          {errorLabel(error, zh)}
        </p>
      )}
      {open && view && (
        <div
          className="space-y-3 rounded-xl bg-muted/50 p-4"
          data-testid={'integration-checkpoint-' + id}
        >
          <p className="font-medium text-sm text-text-primary">{zh ? '运行详情' : 'Run details'}</p>
          {report && <Steps steps={report.steps} zh={zh} />}
          {report && !preview && <Writes report={report} zh={zh} />}
          {report?.steps.includes('data.claim (occupied)') && (
            <p>
              {zh
                ? '其他设备正在处理这批数据。持续同步会在后续轮次检查进度。'
                : 'Another device is processing this batch. Continuous sync will check again on the next run.'}
            </p>
          )}
          {report?.outcome === 'waiting' && !!report.declined && (
            <p>
              {zh
                ? '程序仍在提议已拒绝的事件。它可以通过 actions.status 读取拒绝结果，再决定如何继续。'
                : 'The program proposed a declined event again. It can check actions.status to handle the decision.'}
            </p>
          )}
          {report?.eventId && (
            <p className="break-all">
              {zh ? '最近事件编号' : 'Last event ID'} · {report.eventId}
            </p>
          )}
          {shown.error && !errorShown && <p>{errorLabel(new IntegrationError(shown.error), zh)}</p>}
          <div className="grid gap-2 sm:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]">
            <ProgressValue
              zh={zh}
              title={zh ? '运行设备已保存的进度' : 'Saved device state'}
              value={view.state}
            />
            {proposed && (
              <ProgressValue
                zh={zh}
                title={zh ? '程序返回的进度，尚未保存' : 'Proposed state, not saved'}
                value={proposed}
              />
            )}
          </div>
        </div>
      )}
    </div>
  )
}
