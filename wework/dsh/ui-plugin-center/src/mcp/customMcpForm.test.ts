import { expect, it } from 'vitest'
import { createMcpDraft } from './customMcpForm'

it('preserves positional arguments and multiline values when rows are removed or renamed', () => {
  const draft = createMcpDraft('stdio', {
    command: 'node',
    args: ['-e', 'let x = 1\nconsole.log(x)', ''],
    env: { REMOVE: 'first', KEEP: 'line one\nline two' },
  })
  const [remove, keep] = draft.rows('env')
  draft.remove(remove)
  draft.editRow(keep, 'key', 'RENAMED')
  draft.add('args')
  expect(draft.config()).toEqual({
    command: 'node',
    args: ['-e', 'let x = 1\nconsole.log(x)', ''],
    env: { RENAMED: 'line one\nline two' },
  })
})

it('keeps a header conflict until the last duplicate across all sources is removed', () => {
  const draft = createMcpDraft('http', {
    url: 'https://example.test/mcp',
    bearer_token_env_var: 'TOKEN',
  })
  const [direct] = draft.rows('http_headers')
  const [fromEnv] = draft.rows('env_http_headers')
  draft.editRow(direct, 'key', 'authorization')
  draft.editRow(fromEnv, 'key', 'Authorization')
  draft.editRow(fromEnv, 'value', 'OTHER')
  draft.set('bearer_token_env_var', '')
  expect(draft.issue?.code).toBe('duplicate_header')
  expect(draft.valid).toBe(false)
  draft.remove(direct)
  expect(draft.valid).toBe(true)
  expect(draft.config()).toEqual({
    url: 'https://example.test/mcp',
    env_http_headers: { Authorization: 'OTHER' },
  })
})
