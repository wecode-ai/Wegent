// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useState } from 'react'
import { useChoiceSearch } from '../controls/choiceSearch'
import { ListPagination } from '../controls/ListPagination'
import { TextField } from '../controls/TextField'
import { Button } from '../markdown/Button'
import type { AgentTeamCopy } from './agentTeamMessages'

interface Choice {
  id: string
  label: string
}

const fields = (choice: Choice) => [choice.label]
const pageSize = 20

export function RunOptions({
  options,
  copy,
  selected,
  disabled,
  prefix,
  onSelect,
}: {
  options: Choice[]
  copy: AgentTeamCopy
  selected?: string
  disabled: boolean
  prefix: string
  onSelect(id: string): void
}) {
  const [query, setQuery] = useState('')
  const [index, openPage] = useState(0)
  const searchable = options.length > pageSize
  const filter = searchable ? query.trim().toLocaleLowerCase() : ''
  const search = useChoiceSearch(options, fields, !!filter)
  const rows = filter ? search.find(filter) : options
  const pages = Math.ceil(rows.length / pageSize)
  const page = Math.max(0, Math.min(index, pages - 1))
  return (
    <>
      {searchable && (
        <TextField
          appearance="plain"
          density="compact"
          type="search"
          aria-label={copy.runSearch}
          placeholder={copy.runSearch}
          className="min-w-0 border-b border-border bg-transparent p-2"
          data-testid={prefix + '-search'}
          value={query}
          onChange={event => {
            setQuery(event.target.value)
            openPage(0)
          }}
        />
      )}
      {search.failed ? (
        <span role="alert">{copy.runSearchFailed}</span>
      ) : search.pending ? (
        <span role="status">{copy.runSearch}…</span>
      ) : (
        !rows.length && filter && <span>{copy.noOptions}</span>
      )}
      {rows.slice(page * pageSize, (page + 1) * pageSize).map(option => (
        <Button
          key={option.id}
          type="button"
          variant="ghost"
          className="min-w-0 justify-start"
          data-testid={prefix + '-' + encodeURIComponent(option.id)}
          disabled={disabled}
          aria-pressed={selected === option.id}
          onClick={() => onSelect(option.id)}
        >
          <span className="truncate" title={option.label}>
            {option.label}
          </span>
        </Button>
      ))}
      <ListPagination
        page={page}
        pages={pages}
        openPage={openPage}
        testId={prefix}
        navigation={copy}
      />
    </>
  )
}
