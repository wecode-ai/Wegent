import { useState } from 'react'
import { Button } from '../markdown/Button'
import { Textarea } from '../controls/Textarea'
import type { Call } from './types'

type Failure = { id: string; reason: string; key?: string }
type Page = { items: Failure[]; more: boolean }
export function FailureList({
  call,
  id,
  zh,
  refresh,
}: {
  call: Call
  id: string
  zh: boolean
  refresh: () => void
}) {
  const [page, setPage] = useState<Page>()
  const [selected, setSelected] = useState('')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [revision, setRevision] = useState<number>()
  async function inspect(item: Failure) {
    setBusy(true)
    setError(false)
    try {
      const detail = await call<{ row: unknown; revision: number }>('failure', {
        id,
        failure: item.id,
      })
      setValue(JSON.stringify(detail.row, null, 2))
      setRevision(detail.revision)
      setSelected(item.id)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  async function load(after = '', retry = false) {
    setBusy(true)
    setError(false)
    try {
      if (retry) {
        await call('retry', {
          id,
          revision,
          failure: selected,
          row: JSON.parse(value),
        })
        refresh()
      }
      setPage(await call<Page>('failures', { id, after }))
      setSelected('')
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-2">
      <Button
        data-testid={'source-failures-' + id}
        variant="outline"
        disabled={busy}
        onClick={() => (page ? setPage(undefined) : void load())}
      >
        {page
          ? zh
            ? '收起失败记录'
            : 'Close failures'
          : zh
            ? '处理失败记录'
            : 'Review failed records'}
      </Button>
      {page?.items.map((item, i) => (
        <div key={item.id} className="space-y-2 rounded-lg border border-border p-3">
          <p className="break-all">
            {item.reason === 'conflict'
              ? zh
                ? '配置冲突，请核对建单自动化规则'
                : 'Conflict. Check the creation rule'
              : item.reason === 'invalid'
                ? zh
                  ? '请检查事项字段和建单规则'
                  : 'Check issue fields and the creation rule'
                : zh
                  ? '请修正转换结果'
                  : 'Correct the transformed record'}{' '}
            · {item.key || item.id.slice(0, 10)}
          </p>
          {selected === item.id ? (
            <>
              <Textarea
                rows={6}
                className="font-mono"
                data-testid="source-repair"
                value={value}
                onChange={e => setValue(e.target.value)}
              />
              <Button
                data-testid="source-retry"
                disabled={busy}
                onClick={() => void load('', true)}
              >
                {zh ? '确认重放' : 'Replay record'}
              </Button>
            </>
          ) : (
            <Button
              variant="ghost"
              data-testid={'source-repair-' + i}
              disabled={busy}
              onClick={() => void inspect(item)}
            >
              {zh ? '检查与修正' : 'Inspect and correct'}
            </Button>
          )}
        </div>
      ))}
      {page?.more && (
        <Button
          variant="outline"
          data-testid="source-failures-next"
          disabled={busy}
          onClick={() => void load(page.items[page.items.length - 1].id)}
        >
          {zh ? '下一页' : 'Next'}
        </Button>
      )}
      {error && (
        <p role="alert">
          {zh
            ? '请核对字段、重复编号、权限和配置版本。'
            : 'Check the fields, duplicates, permissions and source revision.'}
        </p>
      )}
    </div>
  )
}
