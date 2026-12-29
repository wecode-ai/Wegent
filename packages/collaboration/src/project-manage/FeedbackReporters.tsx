import { useState } from 'react'
import { SelectContent, SelectItem, SelectRoot, SelectTrigger } from '../controls/SelectParts'
import { TextField } from '../controls/TextField'
import { Button } from '../markdown/Button'
import type { FeedbackReporterScope, ProjectManageUser } from './types'

interface Props {
  scope?: FeedbackReporterScope | null
  disabled: boolean
  save: (scope: FeedbackReporterScope) => void
  search: (query: string) => Promise<{ users: ProjectManageUser[] }>
  groups?: () => Promise<{ id: string; name: string }[]>
  translate: (key: string, fallback: string) => string
}

export function FeedbackReporters({ scope, disabled, save, search, groups, translate: t }: Props) {
  const [users, setUsers] = useState<ProjectManageUser[]>([])
  const [spaces, setSpaces] = useState<{ id: string; name: string }[]>([])
  const [labels, setLabels] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const current = scope ?? { mode: 'members', user_ids: [], workspace_ids: [] }
  const mode = current.mode
  const locked = disabled || busy
  const selectedUsers = new Set(current.user_ids)
  const selectedSpaces = new Set(current.workspace_ids)
  const userNames = new Map(users.map(user => [user.id, user.user_name]))
  const spaceNames = new Map(spaces.map(space => [space.id, space.name]))
  async function find(kind: 'people' | 'groups', query = '') {
    setBusy(true)
    setMessage('')
    setUsers([])
    setSpaces([])
    try {
      if (kind === 'people') {
        const result = await search(query)
        setUsers(result.users)
        if (!result.users.length) setMessage(t('todo.feedback_empty', '没有匹配结果'))
      } else if (groups) {
        const result = await groups()
        setSpaces(result)
        if (!result.length) setMessage(t('todo.feedback_empty', '没有匹配结果'))
      }
    } catch {
      setMessage(t('todo.feedback_load_error', '加载失败，请重试'))
    } finally {
      setBusy(false)
    }
  }

  function option(id: number | string, name?: string) {
    const person = typeof id === 'number'
    const key = (person ? 'user-' : 'group-') + id
    const selected = person ? selectedUsers.has(id) : selectedSpaces.has(id)
    const label =
      name ||
      labels[key] ||
      (person ? t('todo.feedback_user', '用户') : t('todo.feedback_group', '分组')) + ' #' + id
    return (
      <Button
        key={key}
        type="button"
        variant="outline"
        size="sm"
        disabled={locked}
        aria-pressed={selected}
        data-testid={'feedback-reporter-' + key}
        onClick={() => {
          setLabels(previous => ({ ...previous, [key]: label }))
          if (person) {
            const ids = current.user_ids
            save({
              ...current,
              user_ids: selected ? ids.filter(value => value !== id) : [...ids, id],
            })
          } else {
            const ids = current.workspace_ids
            save({
              ...current,
              workspace_ids: selected ? ids.filter(value => value !== id) : [...ids, id],
            })
          }
        }}
      >
        {selected ? '−' : '+'} {label}
      </Button>
    )
  }

  return (
    <div className="mt-4 space-y-2">
      <label className="flex items-center justify-between gap-3 text-sm">
        <span>{t('todo.feedback_scope', '谁可以提交反馈')}</span>
        <SelectRoot
          value={mode}
          disabled={locked}
          onValueChange={value => {
            if (value === mode) return
            if (value === 'members' || value === 'authenticated' || value === 'selected') {
              save({ mode: value, user_ids: [], workspace_ids: [] })
            }
          }}
        >
          <SelectTrigger
            data-testid="feedback-reporter-scope"
            className="min-h-11 rounded-lg border border-border px-2 md:min-h-8"
          />
          <SelectContent>
            <SelectItem value="members">
              {t('todo.feedback_members', '可创建事项的成员')}
            </SelectItem>
            <SelectItem value="authenticated">
              {t('todo.feedback_signed_in', '所有登录用户')}
            </SelectItem>
            <SelectItem value="selected">
              {t('todo.feedback_selected', '成员及指定人员或分组')}
            </SelectItem>
          </SelectContent>
        </SelectRoot>
      </label>
      <p className="text-sm text-text-secondary">
        {t(
          'todo.feedback_scope_hint',
          '仅当项目用作反馈看板时生效。此设置只控制登录用户提交反馈的权限，不授予项目访问权。'
        )}
      </p>
      {mode === 'selected' && (
        <>
          <div className="flex flex-wrap gap-2">
            {current.user_ids.map(id => option(id, userNames.get(id)))}
            {current.workspace_ids.map(id => option(id, spaceNames.get(id)))}
          </div>
          <div className="flex flex-wrap gap-2">
            <PeopleSearch
              locked={locked}
              onSearch={query => void find('people', query)}
              translate={t}
            />
            {groups && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="feedback-reporter-find-groups"
                disabled={locked}
                onClick={() => void find('groups')}
              >
                {t('todo.feedback_groups', '选择分组')}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap gap-2" aria-live="polite">
            {busy ? t('todo.feedback_loading', '加载中…') : message}
            {users
              .filter(user => !selectedUsers.has(user.id))
              .map(user => option(user.id, user.user_name))}
            {spaces
              .filter(space => !selectedSpaces.has(space.id))
              .map(space => option(space.id, space.name))}
          </div>
        </>
      )}
    </div>
  )
}

function PeopleSearch({
  locked,
  onSearch,
  translate: t,
}: {
  locked: boolean
  onSearch: (query: string) => void
  translate: Props['translate']
}) {
  const [query, setQuery] = useState('')
  return (
    <>
      <TextField
        value={query}
        onChange={event => setQuery(event.target.value)}
        disabled={locked}
        data-testid="feedback-reporter-search"
        aria-label={t('todo.feedback_search', '搜索人员')}
        placeholder={t('todo.feedback_search', '搜索人员')}
        className="min-w-0 flex-1"
      />
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="feedback-reporter-find-users"
        disabled={locked || !query.trim()}
        onClick={() => onSearch(query.trim())}
      >
        {t('todo.feedback_search', '搜索人员')}
      </Button>
    </>
  )
}
