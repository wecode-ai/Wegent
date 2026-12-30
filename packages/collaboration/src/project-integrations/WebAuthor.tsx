import { useState } from 'react'
import { Button } from '../markdown/Button'
import { TextField } from '../controls/TextField'
import { Textarea } from '../controls/Textarea'
import { SelectField } from '../controls/SelectField'
import { SegmentedControl } from '../controls/SegmentedControl'
import { Checkbox } from '../controls/Checkbox'
import {
  requireValue,
  type Definition,
  type IntegrationDevice,
  type IntegrationError,
} from './contract'
import { checkSource } from './definition'
import { failure } from './controller'
import { authorPrompt, errorLabel } from './messages'
import { TableFields } from './TableFields'
import { linksProgram, agentProgram, crawlerProgram, type AccessLevel } from './crawlerProgram'

type Mode = 'script' | 'agent' | 'table'

export function WebAuthor({
  device,
  zh,
  review,
}: {
  device: IntegrationDevice
  zh: boolean
  review(def: Definition): Promise<void>
}) {
  const [mode, setMode] = useState<Mode>(device.openPage ? 'script' : 'table')
  const [program, setProgram] = useState(linksProgram)
  const [goal, setGoal] = useState('')
  const [name, setName] = useState('')
  const [model, setModel] = useState(false)
  const [access, setAccess] = useState<AccessLevel>('page')
  const [url, setUrl] = useState('')
  const [table, setTable] = useState('1')
  const [columns, setColumns] = useState<string[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<IntegrationError>()
  const agent = mode === 'agent'

  async function run(action: () => void | Promise<void>) {
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (error) {
      setError(failure(error))
    } finally {
      setBusy(false)
    }
  }
  async function inspect() {
    const source = { id: 'page', kind: 'table', url, table: Number(table) - 1 } as const
    checkSource(source)
    const headers = await device.headers(url, source.table, device.account)
    requireValue(Array.isArray(headers) && headers.length, 'read')
    checkSource({ ...source, columns: headers })
    setColumns(headers)
  }
  function build() {
    checkSource({ id: 'site', kind: 'browser', url })
    const label = agent ? (zh ? 'AI 浏览' : 'AI browsing') : zh ? '网页脚本' : 'Web script'
    const title = name.trim() || label + ' · ' + new URL(url).hostname.slice(0, 70)
    return review(
      crawlerProgram(
        url,
        title,
        agent ? agentProgram(goal.trim(), zh) : program,
        agent ? 'interact' : access,
        agent || model
      )
    )
  }
  function draft() {
    checkSource({ id: 'site', kind: 'browser', url })
    device.author?.(
      [
        authorPrompt(zh),
        zh
          ? '请使用 Wework 内置浏览器检查以下起始页，根据实际网页编写爬虫，优先用固定脚本。只读检查，遇到登录或验证先停下。'
          : 'Inspect this starting page in the Wework built-in browser and develop a crawler using live evidence. Prefer deterministic code. Read only and stop at sign-in or verification.',
        JSON.stringify({ url, goal }),
      ].join('\n')
    )
  }
  return (
    <div className="space-y-4 text-sm" data-testid="integration-web-author">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-base font-medium">{zh ? '从网页采集' : 'Collect from a webpage'}</h3>
        {device.openPage && (
          <SegmentedControl<Mode>
            label={zh ? '网页采集方式' : 'Web collection method'}
            value={mode}
            disabled={busy}
            className="max-w-full"
            options={[
              {
                value: 'script',
                label: zh ? '采集脚本' : 'Script',
                testId: 'integration-web-script',
              },
              {
                value: 'agent',
                label: zh ? 'AI 浏览' : 'AI browsing',
                testId: 'integration-web-agent',
              },
              {
                value: 'table',
                label: zh ? '表格助手' : 'Table helper',
                testId: 'integration-web-table',
              },
            ]}
            onChange={value => {
              setError(undefined)
              setMode(value)
            }}
          />
        )}
      </header>
      <p className="text-sm leading-6 text-text-secondary">
        {mode === 'table'
          ? zh
            ? '使用内置浏览器的登录状态读取可见表格。AI 识别只会收到列名。'
            : 'Read a table using the built-in browser session. AI mapping receives column names only.'
          : agent
            ? zh
              ? '每次采集时，所选模型会根据可见文字和控件操作网页，再提取事项编号和标题。'
              : 'At each run the model uses visible text and controls to browse the site and extract issue IDs and titles.'
            : zh
              ? '脚本可直接操作内置浏览器。下方示例提取正文链接，可自由改写，默认不调用模型。'
              : 'Use the built-in browser from JavaScript. Edit the link crawler below. It runs without a model by default.'}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid min-w-0 flex-[2_1_15rem] gap-1.5 font-medium">
          {zh ? '网页地址' : 'Page URL'}
          <TextField
            className="w-full min-w-0 font-normal"
            data-testid="integration-page-url"
            value={url}
            disabled={busy}
            onChange={event => {
              setError(undefined)
              setColumns(undefined)
              setUrl(event.target.value)
            }}
            aria-label={zh ? '网页地址' : 'Page URL'}
            placeholder="https://"
          />
        </label>
        {mode !== 'table' && (
          <label className="grid min-w-0 flex-[1_1_12rem] gap-1.5 font-medium">
            {zh ? '程序名称' : 'Program name'}
            <TextField
              data-testid="integration-crawler-name"
              className="w-full min-w-0 font-normal"
              value={name}
              disabled={busy}
              maxLength={100}
              aria-label={zh ? '程序名称' : 'Program name'}
              placeholder={zh ? '程序名称（可选）' : 'Program name (optional)'}
              onChange={event => setName(event.target.value)}
            />
          </label>
        )}
      </div>
      {mode === 'table' ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span>{zh ? '表格序号' : 'Table number'}</span>
            <TextField
              className="w-20"
              data-testid="integration-page-index"
              value={table}
              type="number"
              min={1}
              disabled={busy}
              onChange={event => {
                setColumns(undefined)
                setTable(event.target.value)
              }}
              aria-label={zh ? '表格序号' : 'Table number'}
            />
            <Button
              size="sm"
              variant="outline"
              data-testid="integration-inspect"
              disabled={busy || !url}
              onClick={() => void run(inspect)}
            >
              {zh ? '读取表头' : 'Read headers'}
            </Button>
          </div>
          {columns && (
            <div className="space-y-2">
              <p className="break-words text-sm">{columns.join(' · ')}</p>
              <TableFields
                key={JSON.stringify([url, table, columns])}
                columns={columns}
                url={url}
                table={Number(table) - 1}
                device={device}
                zh={zh}
                review={def => void run(() => review(def))}
              />
              {device.author && (
                <Button
                  size="sm"
                  variant="link"
                  data-testid="integration-author-columns"
                  onClick={() => device.author?.(authorPrompt(zh, columns))}
                >
                  {zh ? '用这些列名起草' : 'Draft with these columns'}
                </Button>
              )}
            </div>
          )}
        </>
      ) : (
        <>
          {agent ? (
            <Textarea
              data-testid="integration-crawler-goal"
              aria-label={zh ? '采集目标' : 'Collection goal'}
              rows={3}
              disabled={busy}
              value={goal}
              placeholder={
                zh
                  ? '例如，打开待选话题，提取话题编号和标题'
                  : 'For example, open pending stories and extract IDs and titles'
              }
              onChange={event => setGoal(event.target.value)}
            />
          ) : (
            <>
              <Textarea
                data-testid="integration-crawler-program"
                aria-label={zh ? '采集脚本' : 'Crawler script'}
                rows={10}
                spellCheck={false}
                className="font-mono text-code"
                disabled={busy}
                value={program}
                onChange={event => setProgram(event.target.value)}
              />
              <div className="flex flex-wrap items-center gap-3">
                <SelectField<AccessLevel>
                  className="w-auto"
                  testId="integration-crawler-access"
                  accessibleLabel={zh ? '网页访问范围' : 'Browser access'}
                  value={access}
                  disabled={busy}
                  options={[
                    { value: 'page', label: zh ? '读取此页' : 'Read this page' },
                    {
                      value: 'site',
                      label: zh ? '同站浏览和接口读取' : 'Same-origin browsing and requests',
                    },
                    {
                      value: 'interact',
                      label: zh
                        ? '同站浏览、接口读取和交互'
                        : 'Same-origin requests and interaction',
                    },
                  ]}
                  onChange={setAccess}
                />
                <label className="flex items-center gap-2">
                  <Checkbox
                    data-testid="integration-crawler-model"
                    disabled={busy}
                    checked={model}
                    onCheckedChange={value => setModel(value === true)}
                  />
                  {zh ? '允许脚本调用模型' : 'Allow model calls'}
                </label>
              </div>
            </>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              data-testid="integration-crawler-build"
              disabled={busy || !url || !(agent ? goal : program).trim()}
              onClick={() => void run(build)}
            >
              {zh ? '检查接入程序' : 'Review program'}
            </Button>
            {device.author && (
              <Button
                size="sm"
                variant="ghost"
                data-testid="integration-crawler-author"
                disabled={busy || !url}
                onClick={() => void run(draft)}
              >
                {zh ? '让 AI 编写爬虫' : 'Develop a crawler with AI'}
              </Button>
            )}
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {errorLabel(error, zh)}
        </p>
      )}
    </div>
  )
}
