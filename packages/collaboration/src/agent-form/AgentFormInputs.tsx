// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { TextField } from '../controls/TextField'
import { Textarea } from '../controls/Textarea'
import type { AgentFormField } from './AgentFormDialog'

interface InputProps {
  busy: boolean
  field: AgentFormField
}

export function TextInput({ busy, field }: InputProps) {
  return (
    <label className="block min-w-0 space-y-1.5 text-sm text-text-secondary">
      <span>{field.label}</span>
      <TextField
        className="w-full transition-[border-color,box-shadow] placeholder:text-text-muted disabled:opacity-50"
        data-testid={field.testId}
        disabled={busy || field.disabled}
        onChange={event => field.onChange(event.target.value)}
        placeholder={field.placeholder}
        value={field.value}
      />
    </label>
  )
}

export function TextareaInput({
  busy,
  code = false,
  field,
  rows,
}: InputProps & { code?: boolean; rows?: number }) {
  return (
    <label className="block space-y-1.5 text-sm text-text-secondary">
      <span>{field.label}</span>
      <Textarea
        className={`w-full resize-y py-2.5 ${code ? 'min-h-24 font-mono text-code' : 'min-h-20'}`}
        data-testid={field.testId}
        disabled={busy || field.disabled}
        onChange={event => field.onChange(event.target.value)}
        placeholder={field.placeholder}
        rows={rows}
        spellCheck={code ? false : undefined}
        value={field.value}
      />
    </label>
  )
}
