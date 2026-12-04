import { describe, expect, test } from 'vitest'
import { buildConversationOutputs } from './conversationOutputs'

describe('conversation output projection', () => {
  test('keeps the empty snapshot stable across text updates and source removal', () => {
    const empty = buildConversationOutputs([])
    const answer = {
      id: 'answer',
      createdAt: '',
      status: 'streaming',
      role: 'assistant',
      content: 'Plain streaming text',
    } as const

    expect(buildConversationOutputs([answer])).toBe(empty)
    expect(buildConversationOutputs([{ ...answer, content: 'More plain text' }])).toBe(empty)
    const withSource = buildConversationOutputs([
      { ...answer, content: '[Source](https://example.test/source)' },
    ])
    expect(withSource).not.toBe(empty)
    expect(withSource.sources).toHaveLength(1)
    expect(buildConversationOutputs([{ ...answer, content: 'The source was removed' }])).toBe(empty)
  })

  test.each([
    ['/workspace', 'file:///workspace/outputs/generated-images/image.png'],
    ['C:/workspace', 'file:///C:/workspace/outputs/generated-images/image.png'],
    [
      '//server/share/workspace',
      'file://server/share/workspace/outputs/generated-images/image.png',
    ],
  ])('reconciles native and Markdown references in %s', (workspacePath, uri) => {
    const path = `${workspacePath}/outputs/generated-images/image.png`
    const result = buildConversationOutputs([
      {
        id: 'answer',
        createdAt: '',
        status: 'done',
        role: 'assistant',
        content: `![Image](<${uri}> "Actual image prompt")\n\n![Original](<${uri.replace('/outputs/generated-images/image.png', '/original.png')}> "Actual image prompt")`,
        blocks: [
          {
            id: 'native-image',
            type: 'tool',
            toolName: 'image_generation',
            status: 'done',
            createdAt: 1,
            renderPayload: {
              kind: 'image_generation',
              savedPath: `${workspacePath}/original.png`,
              source: {
                type: 'workspace_file',
                deviceId: 'executor-device',
                workspacePath,
                path: 'outputs/generated-images/image.png',
              },
            },
          },
        ],
      },
    ])
    expect(result.outputs).toEqual([
      {
        id: 'image:native-image',
        kind: 'image',
        resource: { kind: 'file', path },
        title: 'Actual image prompt',
      },
    ])
  })

  test('keeps one local image output with its prompt and preserves source-only references', () => {
    const path = '/tmp/generated image.png'
    const sourcePath = '/tmp/source.png'
    const content = [
      '![Dog](</tmp/generated%20image.png> "Actual image prompt")',
      '![Dog again](<file:///tmp/generated%20image.png> "Actual image prompt")',
      `![Source](${sourcePath})`,
      `:codex-file-citation{path="${sourcePath}" purpose="source"}`,
      '![Remote](https://example.test/external.png)',
      '![Data](data:image/png;base64,AAAA)',
      '`![Code](/tmp/code.png)`',
      '![Document](/tmp/not-an-image.pdf)',
    ].join('\n\n')
    const result = buildConversationOutputs([
      {
        id: 'input',
        createdAt: '',
        status: 'done',
        role: 'user',
        content: '![Input](/tmp/input.png)',
      },
      { id: 'answer', createdAt: '', status: 'done', role: 'assistant', content },
    ])
    expect(result.outputs).toEqual([
      {
        id: `image:${path}`,
        kind: 'image',
        resource: { kind: 'file', path },
        title: 'Actual image prompt',
      },
      {
        id: 'file:/tmp/not-an-image.pdf',
        kind: 'file',
        resource: { kind: 'file', path: '/tmp/not-an-image.pdf' },
        title: 'Document',
      },
    ])
    expect(result.sources).toContainEqual({
      id: `file:${sourcePath}`,
      kind: 'file',
      resource: { kind: 'file', path: sourcePath },
      title: 'source.png',
    })
  })
})
