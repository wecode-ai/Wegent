import { describe, expect, test } from 'vitest'
import { connectionEventCondition } from './connection-event-condition'
const t = (_key: string, fallback: string) => fallback

describe('event conditions', () => {
  test('shows alternatives and preserves their common scope', () => {
    expect(
      connectionEventCondition(
        {
          '/sha': 'head',
          $any: [
            { '/external/payload/statusCheckRollup/state': 'SUCCESS' },
            { '/external/payload/statusCheckRollup/state': 'FAILURE' },
          ],
        },
        t
      )
    ).toBe('(检查结果: 通过 或 检查结果: 失败) 且 提交: head')
  })
  test('keeps object equality and resource identities literal', () => {
    expect(connectionEventCondition({ '/topicId': 'SUCCESS', '/revision': { n: 7 } }, t)).toBe(
      '目标: SUCCESS 且 revision: {"n":7}'
    )
  })
  test('summarizes a renewed failure without hiding other exclusions or the target', () => {
    const digest = 'ab'.repeat(32)
    const text = connectionEventCondition(
      {
        '/topicId': 'example-project',
        $any: [
          {
            '/external/eventType': 'tracked.status',
            $not: { '/external/payload/ciFailureIdentity': digest },
          },
          {
            '/external/eventType': 'tracked.status',
            $not: { '/external/payload/headRefOid': 'a'.repeat(40) },
          },
          {
            '/external/eventType': 'tracked.checks',
            '/external/payload/status': 'completed',
            '/external/payload/conclusion': 'action_required',
          },
        ],
      },
      t
    )
    expect(text).toContain('忽略已处理的 CI 失败')
    expect(text).not.toContain('ciFailureIdentity')
    expect(text).not.toContain(digest)
    expect(text).toContain(`排除 提交: ${'a'.repeat(40)}`)
    expect(text).toContain('CI 检查需要人工操作')
    expect(text).toContain('且 目标: example-project')
  })
  test('keeps extra constraints on a completed check visible', () => {
    const branch = {
      '/external/eventType': 'tracked.checks',
      '/external/payload/status': 'completed',
      '/external/payload/conclusion': 'failure',
      '/external/payload/id': 42,
    }
    expect(connectionEventCondition({ $any: [branch] }, t)).toContain('结果: 失败 且 编号: 42')
  })
  test('distinguishes missing metadata from an unfiltered wait', () => {
    expect(connectionEventCondition(undefined, t)).toBe('未提供等待条件')
    expect(connectionEventCondition(null, t)).toBe('来源中的任意新事件')
    expect(connectionEventCondition({}, t)).toBe('来源中的任意新事件')
  })
})

test('describes merge conflict wake conditions while preserving literal identities', () => {
  expect(
    connectionEventCondition(
      {
        '/external/payload/headRefOid': 'CONFLICTING',
        $any: [
          { '/external/payload/mergeable': 'CONFLICTING' },
          { '/external/payload/mergeStateStatus': 'DIRTY' },
        ],
      },
      t
    )
  ).toBe('(合并状态: 存在冲突 或 合并门禁: 存在冲突) 且 提交: CONFLICTING')
})
