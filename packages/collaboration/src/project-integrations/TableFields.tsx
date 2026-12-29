import { useState } from 'react'
import { Sparkles } from 'lucide-react'
import { Button } from '../markdown/Button'
import { Checkbox } from '../controls/Checkbox'
import { ModelReferenceField } from '../controls/ModelReferenceField'
import { SelectField } from '../controls/SelectField'
import type { IntegrationDevice, Definition, Model } from './contract'
import { suggestFields, tableProgram, type Fields } from './tableProgram'

interface Props {
  device: IntegrationDevice
  zh: boolean
  columns: string[]
  url: string
  table: number
  review: (program: Definition) => void
}

export function TableFields({ device, zh, columns, url, table, review }: Props) {
  const [models, setModels] = useState<Model[]>()
  const [selection, setSelection] = useState('')
  const [fields, setFields] = useState<Fields>({ key: '', title: '' })
  const [details, setDetails] = useState(new Set<string>())
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [suggested, setSuggested] = useState(false)
  const model = models?.find(item => item.id === selection)
  const options = columns.map(value => ({ value, label: value }))
  async function suggest() {
    setError(false)
    setBusy(true)
    try {
      if (!models) {
        setModels(await device.models())
        return
      }
      if (!model) return
      const next = await suggestFields(
        model,
        columns,
        zh,
        AbortSignal.any([device.account, AbortSignal.timeout(70000)])
      )
      setFields(next)
      setSuggested(true)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  const available = columns.filter(name => name !== fields.key && name !== fields.title)
  function pick(field: keyof Fields, label: string) {
    return (
      <div className="min-w-0 space-y-1">
        <p className="text-sm">{label}</p>
        <SelectField
          testId={'integration-column-' + field}
          accessibleLabel={label}
          value={fields[field]}
          placeholder={zh ? '选择一列' : 'Choose a column'}
          options={options}
          disabled={busy}
          onChange={value => {
            setSuggested(false)
            setFields({ ...fields, [field]: value })
          }}
        />
      </div>
    )
  }
  return (
    <div className="space-y-3 text-sm" data-testid="integration-columns">
      <div className="flex flex-wrap items-center gap-2">
        {!!models?.length && (
          <ModelReferenceField
            locale={zh ? 'zh-CN' : 'en'}
            testId="integration-column-model"
            accessibleLabel={zh ? '识别列名的模型' : 'Column mapping model'}
            value={selection}
            options={models}
            disabled={busy}
            placeholder={zh ? '选择模型' : 'Select a model'}
            onChange={setSelection}
            className="w-auto"
          />
        )}
        {models?.length === 0 ? (
          <p className="text-text-secondary">
            {zh ? '暂无可用模型，可手动选择列。' : 'No available model. Select columns manually.'}
          </p>
        ) : (
          <Button
            size="sm"
            variant="outline"
            data-testid="integration-suggest"
            disabled={busy || (!!models && !model)}
            onClick={() => void suggest()}
          >
            <Sparkles />
            {busy
              ? zh
                ? '处理中…'
                : 'Working…'
              : models
                ? zh
                  ? '发送列名并识别'
                  : 'Send headers and suggest'
                : zh
                  ? 'AI 识别字段'
                  : 'Suggest with AI'}
          </Button>
        )}
      </div>
      {suggested && (
        <p data-testid="integration-suggested" role="status">
          {zh
            ? '已根据表头推荐两列。请核对编号是否稳定且唯一。'
            : 'Review the suggested mapping. The identifier must be stable and unique.'}
        </p>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {zh
            ? '无法识别列名。请检查模型，或手动选择。'
            : 'Could not map the columns. Check the model or choose manually.'}
        </p>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        {pick('key', zh ? '业务编号' : 'Business ID')}
        {pick('title', zh ? '事项标题' : 'Issue title')}
      </div>
      {fields.key && fields.title && available.length > 0 && (
        <fieldset className="flex flex-wrap items-center gap-3">
          <legend className="mb-1">
            {zh ? '写入描述的列（可选）' : 'Columns to include in the description (optional)'}
          </legend>
          {available.map((column, i) => (
            <label key={column} className="flex max-w-full items-center gap-1.5 break-all">
              <Checkbox
                data-testid={'integration-description-column-' + i}
                checked={details.has(column)}
                onCheckedChange={checked =>
                  setDetails(old => {
                    const next = new Set(old)
                    if (checked) next.add(column)
                    else next.delete(column)
                    return next
                  })
                }
              />
              {column}
            </label>
          ))}
        </fieldset>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          data-testid="integration-column-build"
          size="sm"
          disabled={busy || !fields.key || !fields.title}
          onClick={() =>
            review(
              tableProgram(
                url,
                table,
                fields,
                available.filter(item => details.has(item)),
                zh
              )
            )
          }
        >
          {zh ? '检查接入程序' : 'Review program'}
        </Button>
      </div>
    </div>
  )
}
