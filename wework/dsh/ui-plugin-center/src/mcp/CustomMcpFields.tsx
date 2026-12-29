import { useTranslation } from '@/hooks/useTranslation'
import { Field, FieldLabel } from '@wegent/collaboration/controls/Field'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { Textarea } from '@wegent/collaboration/controls/Textarea'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Plus, X } from 'lucide-react'
import { memo, useState } from 'react'
import {
  rowLabels,
  type McpDraft,
  type McpField,
  type McpFormIssue,
  type McpRowGroup,
} from './customMcpForm'

function validation(field: string, invalid?: string) {
  return invalid === field ? { 'aria-invalid': true, 'aria-describedby': 'plugin-mcp-error' } : {}
}

export function McpError({ issue }: { issue: McpFormIssue }) {
  const { t } = useTranslation('common')
  return (
    <p
      role="alert"
      tabIndex={-1}
      className="text-sm text-destructive"
      id="plugin-mcp-error"
      data-testid="plugin-mcp-error"
    >
      {t('workbench.custom_mcp.' + issue.code)}
    </p>
  )
}

export function McpInput({
  field,
  initial,
  placeholder,
  readOnly,
  issue,
  onInput,
}: {
  field: 'name' | McpField
  initial?: string
  placeholder?: string
  readOnly?: boolean
  issue?: McpFormIssue
  onInput(value: string): void
}) {
  const { t } = useTranslation('common')
  const id = 'plugin-mcp-' + field
  return (
    <Field>
      <FieldLabel htmlFor={id}>{t('workbench.custom_mcp.' + field)}</FieldLabel>
      <TextField
        id={id}
        name={field}
        data-testid={id}
        defaultValue={initial}
        placeholder={placeholder}
        readOnly={readOnly}
        onInput={event => onInput(event.currentTarget.value)}
        spellCheck={false}
        className="w-full read-only:text-text-secondary"
        {...validation(field, issue?.field)}
      />
      {issue?.field === field && <McpError issue={issue} />}
    </Field>
  )
}

export const McpRows = memo(function McpRows({
  group,
  draft,
  issue,
  onChange,
}: {
  group: McpRowGroup
  draft: McpDraft
  issue?: McpFormIssue
  onChange(): void
}) {
  const { t } = useTranslation('common')
  const [rows, setRows] = useState(() => draft.rows(group))
  const [focus, setFocus] = useState('')
  const title = t('workbench.custom_mcp.' + group)
  const [keyLabel, valueLabel] = rowLabels[group].map(label => t('workbench.custom_mcp.' + label))
  const secret = group === 'env' || group === 'http_headers'
  const RowInput = group === 'args' ? Textarea : TextField
  return (
    <div role="group" aria-label={title} className="space-y-1.5">
      <span className="text-sm font-medium">{title}</span>
      {rows.map((row, index) => {
        const id = 'plugin-mcp-' + group + '-' + index
        return (
          <div key={row.id} className="space-y-1">
            <div className="flex items-center gap-2">
              <RowInput
                id={id}
                data-testid={id}
                aria-label={keyLabel + ' ' + (index + 1)}
                placeholder={keyLabel}
                className={
                  group === 'args'
                    ? 'min-h-11 max-h-36 flex-1 resize-y py-1.5 [field-sizing:content] md:min-h-9'
                    : 'flex-1'
                }
                {...(group === 'args' && { rows: 1 })}
                defaultValue={row.key}
                autoFocus={row.id === focus}
                spellCheck={false}
                onInput={event => {
                  draft.editRow(row, 'key', event.currentTarget.value)
                  onChange()
                }}
                {...validation(row.id, issue?.field)}
              />
              {valueLabel && (
                <TextField
                  id={id + '-value'}
                  data-testid={id + '-value'}
                  aria-label={valueLabel + ' ' + (index + 1)}
                  placeholder={
                    secret && row.value ? t('workbench.custom_mcp.stored_value') : valueLabel
                  }
                  className="flex-1"
                  defaultValue={secret ? undefined : row.value}
                  type={secret ? 'password' : 'text'}
                  autoComplete={secret ? 'new-password' : 'off'}
                  spellCheck={false}
                  onInput={event => {
                    draft.editRow(
                      row,
                      'value',
                      event.currentTarget.value || (secret ? row.value : '')
                    )
                    onChange()
                  }}
                  {...validation(row.id + '-value', issue?.field)}
                />
              )}
              <IconButton
                type="button"
                data-testid={id + '-remove'}
                aria-label={t('workbench.custom_mcp.remove_row', {
                  group: title,
                  number: index + 1,
                })}
                onClick={() => {
                  draft.remove(row)
                  setRows(rows.filter(item => item !== row))
                  onChange()
                }}
              >
                <X className="h-4 w-4" aria-hidden />
              </IconButton>
            </div>
            {issue && (issue.field === row.id || issue.field === row.id + '-value') && (
              <McpError issue={issue} />
            )}
          </div>
        )
      })}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="w-full gap-1 border-dashed text-text-secondary"
        data-testid={'plugin-mcp-' + group + '-add'}
        onClick={() => {
          const row = draft.add(group)
          setRows([...rows, row])
          setFocus(row.id)
        }}
      >
        <Plus aria-hidden />
        {t('workbench.custom_mcp.add_' + group)}
      </Button>
    </div>
  )
})
