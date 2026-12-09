// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import {
  connectorAuthLinkSlugs,
  connectorAuthSlug,
  connectorAuthSlugs,
  renderConnectorAuthLinks,
  standaloneConnectorAuthBlock,
  stripConnectorAuthMarkers,
} from '@/lib/connectorAuthMarkers'

describe('stripConnectorAuthMarkers', () => {
  test('recovers only missing authorization links across separately rendered blocks', () => {
    const blocks = [
      'connector_auth_required connectorSlug=docs\nconnector_auth_required connectorSlug=calendar',
      '[Connect Docs](wegent://modal/connector-oauth?slug=docs)',
      '```md\n[Example](wegent://modal/connector-oauth?slug=calendar)\n```',
      'connector_auth_required connectorSlug=calendar',
    ]
    const linked = new Set(blocks.flatMap(connectorAuthLinkSlugs))
    expect(blocks.map(block => renderConnectorAuthLinks(block, 'Authorize', linked))).toEqual([
      '[Authorize](wegent://modal/connector-oauth?slug=calendar)',
      blocks[1],
      blocks[2],
      '',
    ])
  })

  test('adds a labeled authorization link when the previous anchor has no label', () => {
    const href = 'wegent://modal/connector-oauth?slug=docs'
    const linked = new Set(connectorAuthLinkSlugs(`[](${href})`))
    expect(
      renderConnectorAuthLinks('connector_auth_required connectorSlug=docs', 'Authorize', linked)
    ).toBe(`[Authorize](${href})`)
  })

  test.each([
    ['```markdown\nAn unfinished example', '```'],
    ['~~~~markdown\nAn unfinished example', '~~~~'],
    ['<!-- unfinished comment', '-->'],
  ])(
    'renders authorization independently of an unfinished earlier text block',
    (previous, closer) => {
      const link = '[Authorize Docs](wegent://modal/connector-oauth?slug=docs)'
      const guidance = `${closer}\n\n${link}\n\nconnector_auth_required connectorSlug=docs`
      expect(
        renderConnectorAuthLinks(standaloneConnectorAuthBlock(guidance, [previous]), 'Authorize')
      ).toBe(link)
      expect(standaloneConnectorAuthBlock(guidance, ['An ordinary paragraph'])).toBe(guidance)
      const before = 'Text belongs to the new block.\n\n'
      expect(
        renderConnectorAuthLinks(
          standaloneConnectorAuthBlock(before + guidance, [previous]),
          'Authorize'
        )
      ).toBe(before + link)
    }
  )

  test('collects every connector required to resume a blocked turn', () => {
    const text = [
      'connector_auth_required connectorSlug=docs',
      'connector_auth_required connectorSlug=sheet',
      'connector_auth_required connectorSlug=docs',
    ].join('\n')
    expect(connectorAuthSlugs(text)).toEqual(['docs', 'sheet'])
    expect(connectorAuthSlug(text)).toBe('docs')
  })

  test('adds a link for every unlinked connector while preserving literal examples', () => {
    const example = '```markdown\n[example](wegent://modal/connector-oauth?slug=docs)\n```'
    const existing = '[Connect sheets](wegent://modal/connector-oauth?slug=sheets)'
    const text = [
      example,
      existing,
      'connector_auth_required connectorSlug=docs\nconnector_auth_required connectorSlug=sheets',
    ].join('\n\n')

    expect(renderConnectorAuthLinks(text, 'Authorize')).toBe(
      [example, existing, '[Authorize](wegent://modal/connector-oauth?slug=docs)'].join('\n\n')
    )
  })

  test('an image target or escaped link does not count as an authorization action', () => {
    const target = 'wegent://modal/connector-oauth?slug=docs'
    const examples = `![image](${target})\n\n\\[escaped](${target})`
    const text = `${examples}\n\nconnector_auth_required connectorSlug=docs`

    expect(renderConnectorAuthLinks(text, 'Authorize')).toBe(
      `${examples}\n\n[Authorize](${target})`
    )
  })

  test('preserves a reference-style authorization link without adding a duplicate', () => {
    const content = '[Connect docs][login]\n\n[login]: wegent://modal/connector-oauth?slug=docs'
    const text = `${content}\n\nconnector_auth_required connectorSlug=docs`

    expect(renderConnectorAuthLinks(text, 'Authorize')).toBe(content)
  })

  test('removes trailing markers printed on the last line', () => {
    expect(
      stripConnectorAuthMarkers(
        '钉钉待办还没有授权。\n\nconnector_auth_required connectorSlug=dingding_todo'
      )
    ).toBe('钉钉待办还没有授权。')
  })

  test('removes markers that occupy their own lines', () => {
    expect(
      stripConnectorAuthMarkers(
        '请先完成授权。\nconnector_auth_required\npluginKey=github\nconnectorSlug=wework-github-cli'
      )
    ).toBe('请先完成授权。')
  })

  test('removes markers wrapped in backticks or bullet lists', () => {
    expect(
      stripConnectorAuthMarkers(
        '需要授权。\n\n- `connector_auth_required`\n- `connectorSlug`: `dingtalk_log`'
      )
    ).toBe('需要授权。')
  })

  test('keeps the surrounding sentence when the marker is inline', () => {
    expect(
      stripConnectorAuthMarkers(
        '请先授权 connector_auth_required connectorSlug=dingtalk_todo 后继续。'
      )
    ).toBe('请先授权 后继续。')
  })

  test('leaves ordinary replies untouched', () => {
    const text = '已完成，共 3 条记录。\n\n需要继续吗？'
    expect(stripConnectorAuthMarkers(text)).toBe(text)
  })

  test.each([
    'The connector_auth_required flag is set.',
    'Both connector_auth_required need_login flags are documented.',
    '普通正文 connector_auth_required 后面的内容需要保留。',
    'Keep  connector_auth_required  and every space.\nconnectorSlug=example',
  ])('preserves ordinary mentions byte-exact: %s', text => {
    expect(stripConnectorAuthMarkers(text)).toBe(text)
    expect(connectorAuthSlug(text)).toBeNull()
  })

  test('extracts the app slug for a deterministic authorization link', () => {
    expect(
      connectorAuthSlug('暂时不可用。\n\nconnector_auth_required connectorSlug=dingding_todo')
    ).toBe('dingding_todo')
    expect(connectorAuthSlug('没有标记的普通回复')).toBeNull()
    expect(connectorAuthSlug('connectorSlug=dingtalk_log')).toBeNull()
  })

  test('preserves marker examples inside fenced and inline code', () => {
    const text = [
      'Use `connector_auth_required connectorSlug=demo` in code.',
      '```text',
      'connector_auth_required',
      'connectorSlug=demo',
      '```',
      'End.',
    ].join('\n')

    expect(stripConnectorAuthMarkers(text)).toBe(text)
    expect(connectorAuthSlug(text)).toBeNull()
  })

  test('uses the real marker instead of the slug in an earlier code example', () => {
    const example = 'Example: `connector_auth_required connectorSlug=demo`.'
    const text = `${example}\n\nconnector_auth_required connectorSlug=actual`
    expect(connectorAuthSlug(text)).toBe('actual')
    expect(stripConnectorAuthMarkers(text)).toBe(example)
  })

  test.each([
    ['````text', '```'],
    ['~~~text', '```'],
    ['```text', '```not-a-closing-fence'],
  ])('preserves code until the matching fence closes: %s', (opening, inner) => {
    const code = `${opening}\n${inner}\nconnector_auth_required connectorSlug=demo`
    expect(stripConnectorAuthMarkers(code)).toBe(code)
    expect(connectorAuthSlug(code)).toBeNull()
  })

  test('preserves long inline code delimiters and indented code', () => {
    const text = [
      'Example: ``a ` connector_auth_required connectorSlug=demo``.',
      '',
      '    connector_auth_required connectorSlug=indented',
    ].join('\n')
    expect(stripConnectorAuthMarkers(text)).toBe(text)
    expect(connectorAuthSlug(text)).toBeNull()
  })

  test('does not corrupt unrelated prose or code when a real marker is present', () => {
    const prose = [
      'The need_login flag is true.',
      'The field connectorSlug: string names the connector.',
      '```ts',
      'connectorSlug: string',
      '```',
      '',
      '',
      'Keep  these spaces.',
    ].join('\n')
    const text = `${prose}\n\nconnector_auth_required connectorSlug=actual`
    expect(stripConnectorAuthMarkers(text)).toBe(prose)
    expect(connectorAuthSlug(text)).toBe('actual')
  })

  test('extracts the slug from bullet-wrapped protocol lines', () => {
    const text = '需要授权。\n\n- `connector_auth_required`\n- `connectorSlug`: `actual`'
    expect(connectorAuthSlug(text)).toBe('actual')
    expect(stripConnectorAuthMarkers(text)).toBe('需要授权。')
  })

  test.each([
    '> ```text\n> connector_auth_required connectorSlug=demo\n> ```',
    '<pre>\n\nconnector_auth_required connectorSlug=demo\n\n</pre>',
    '```\nconnector_auth_required connectorSlug=demo\n```',
  ])('preserves literal examples followed by a real marker: %s', example => {
    const text = `${example}\n\nconnector_auth_required connectorSlug=actual`
    expect(stripConnectorAuthMarkers(text)).toBe(example)
    expect(connectorAuthSlug(text)).toBe('actual')
  })
})
