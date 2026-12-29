import { describe, expect, it } from 'vitest'
import { connectorAuthText } from '@wegent/collaboration/connector-auth'
import type { WorkbenchMessage } from '@/types/workbench'
import { latestConnectorAuthMessage } from './localConnectorAuthGate'

const message = (content: string, fields: Partial<WorkbenchMessage> = {}): WorkbenchMessage => ({
  id: 'reply',
  role: 'assistant',
  status: 'done',
  content,
  createdAt: '2026-11-23T00:00:00.000Z',
  ...fields,
})

describe('conversation connector authorization', () => {
  it('uses the native installation even if the model describes another connector', () => {
    const connectorAuth = {
      code: 'connector_auth_required' as const,
      pluginKey: 'gitlab-intra',
      connectorSlug: 'gitlab-intra',
      marketplaceId: 'wegent',
    }
    const reply = message('connector_auth_required\nconnectorSlug=other', { connectorAuth })
    expect(latestConnectorAuthMessage([reply])?.hint).toEqual({
      pluginKey: 'gitlab-intra',
      connectorSlug: 'gitlab-intra',
      displayName: 'gitlab-intra',
      marketplaceId: 'wegent',
    })
    reply.connectorAuth = { ...connectorAuth, marketplaceId: 'corp+plugins' }
    expect(latestConnectorAuthMessage([reply])?.hint.marketplaceId).toBe('corp+plugins')
    for (const marketplaceId of ['../another', '.', '..', 'a:b']) {
      reply.connectorAuth = { ...connectorAuth, marketplaceId }
      expect(latestConnectorAuthMessage([reply])).toBeNull()
    }
  })

  it.each([
    'The parser reads `connector_auth_required`, `pluginKey`: `hint.pluginKey` and `connectorSlug`: `account`.',
    'Example:\n\n```text\nconnector_auth_required\npluginKey=example\nconnectorSlug=account\n```',
    'connector_auth_required\n\nThe relevant code uses:\n\npluginKey=example\nconnectorSlug=account',
    'connector_auth_required\npluginKey=example',
  ])('ignores prose, code examples and incomplete records', content => {
    const reply = message(content)
    expect(latestConnectorAuthMessage([reply])).toBeNull()
    expect(connectorAuthText(reply, content)).toBeNull()
  })

  it('keeps the GitLab instance for recovery but excludes the record from the reply', () => {
    const instance = 'https://git.example.com'
    const connectorSlug = 'wework-gitlab-cli-' + 'a'.repeat(64)
    const prose = '已创建 [MR !4495](https://git.example.com/team/repo/-/merge_requests/4495)。'
    const reply = message(
      `${prose}\n\nconnector_auth_required\npluginKey=gitlab\nconnectorSlug=${connectorSlug}`
    )
    reply.status = 'streaming'
    expect(latestConnectorAuthMessage([reply])).toBeNull()
    expect(connectorAuthText(reply, reply.content)?.content).toBe(prose)
    reply.status = 'done'
    expect(connectorAuthText(reply, reply.content)).toBeNull()
    reply.content += `\ninstance=${instance}`
    expect(connectorAuthText(reply, reply.content)?.content).toBe(prose)
    expect(latestConnectorAuthMessage([reply])?.hint).toMatchObject({
      pluginKey: 'gitlab',
      connectorSlug,
      instance,
    })
    reply.content += '/unexpected/path'
    expect(latestConnectorAuthMessage([reply])).toBeNull()
    expect(connectorAuthText(reply, reply.content)).toBeNull()
  })

  it('does not combine a marker and identity from different sources', () => {
    expect(
      latestConnectorAuthMessage([
        message('pluginKey=example\nconnectorSlug=account', { error: 'need_login' }),
      ])
    ).toBeNull()
  })

  it('recognizes adjacent Markdown protocol fields', () => {
    const content =
      '需要登录。\n\n- `connector_auth_required`\n- `pluginKey`: `github`\n- `connectorSlug`: `wework-github-cli`'
    expect(latestConnectorAuthMessage([message(content)])?.hint).toMatchObject({
      pluginKey: 'github',
      connectorSlug: 'wework-github-cli',
    })
  })

  it('updates the login prompt as the same streaming message changes', () => {
    const reply = message('NEED_LOGIN', { status: 'streaming' })
    expect(latestConnectorAuthMessage([reply])).toBeNull()
    reply.content += '\nconnectorSlug: account'
    expect(latestConnectorAuthMessage([reply])?.hint.connectorSlug).toBe('account')
    reply.content = 'Done'
    expect(latestConnectorAuthMessage([reply])).toBeNull()
  })

  it('reads the current authorization target when an output changes', () => {
    const record = { error: 'connector_auth_required', connectorSlug: 'first' }
    const block = {
      id: 'request',
      subtaskId: 'turn',
      type: 'tool' as const,
      toolName: 'connector',
      toolOutput: JSON.stringify(record) as string | typeof record,
      status: 'done' as const,
      createdAt: 0,
    }
    const messages = [message('', { blocks: [block] })]
    expect(latestConnectorAuthMessage(messages)?.hint.connectorSlug).toBe('first')
    block.toolOutput = JSON.stringify({ ...record, connectorSlug: 'second' })
    expect(latestConnectorAuthMessage(messages)?.hint.connectorSlug).toBe('second')
    block.toolOutput = record
    expect(latestConnectorAuthMessage(messages)?.hint.connectorSlug).toBe('first')
    record.connectorSlug = 'third'
    expect(latestConnectorAuthMessage(messages)?.hint.connectorSlug).toBe('third')
  })

  it('recognizes structured MCP authorization errors with no local plugin', () => {
    const error = JSON.stringify({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: 'connector_auth_required',
            connectorSlug: 'dingtalk_docs',
          }),
        },
      ],
      isError: true,
    })
    expect(
      latestConnectorAuthMessage([message('请连接钉钉文档。', { error })])?.hint
    ).toMatchObject({
      pluginKey: null,
      connectorSlug: 'dingtalk_docs',
    })
  })
})
