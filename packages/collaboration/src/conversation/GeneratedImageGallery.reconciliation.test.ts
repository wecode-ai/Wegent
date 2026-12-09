import { describe, expect, it } from 'vitest'
import type { RuntimeConversationTurn } from '@wegent/chat-core/runtime-conversation'
import {
  mergeRuntimeConversationTurns,
  projectRuntimeConversationTurns,
} from '@wegent/chat-core/runtime-conversation-turns'
import { getGeneratedImages } from './GeneratedImageGallery'
import { projectAssistantImageGallery } from './assistantImageGallery'
import { localMarkdownImagePath } from '../markdown/assistantMarkdownLinks'
import { getGeneratedImagePathAliases } from '@wegent/chat-core/generated-images'

const artifact = {
  kind: 'image_generation',
  mimeType: 'image/png',
  source: {
    type: 'workspace_file',
    deviceId: 'device-1',
    workspacePath: '/workspace',
    path: 'outputs/generated-images/first.png',
  },
  width: 4,
  height: 2,
  size: 80,
}

function image(
  payload: Record<string, unknown> | undefined,
  {
    id = 'image-1',
    turnId = 'turn-1',
    status = 'done',
  }: {
    id?: string
    turnId?: string
    status?: 'done' | 'error'
  } = {}
): RuntimeConversationTurn {
  return {
    id: turnId,
    status: 'done',
    items: [
      {
        id,
        type: 'block',
        block: {
          id,
          type: 'tool',
          toolName: 'image_generation',
          status,
          createdAt: 1,
          renderPayload: payload,
        },
      },
    ],
  }
}

function visibleImages(turns: RuntimeConversationTurn[]) {
  return projectRuntimeConversationTurns(turns).flatMap(message =>
    getGeneratedImages(message.blocks ?? [], 'Generated image')
  )
}

describe('generated image history reconciliation', () => {
  it.each([undefined, { kind: 'image_generation' }])(
    'keeps a completed artifact visible through an omitted artifact snapshot (%j) and recovery',
    payload => {
      const live = image(artifact)
      expect(visibleImages([live])).toHaveLength(1)
      const thin = mergeRuntimeConversationTurns([live], [image(payload)])
      expect(visibleImages(thin)).toEqual(visibleImages([live]))
      const recovered = mergeRuntimeConversationTurns(thin, [image(artifact)])
      expect(visibleImages(recovered)).toEqual(visibleImages([live]))
    }
  )

  it('takes a newly supplied artifact as authoritative', () => {
    const replacement = { ...artifact, source: { ...artifact.source, path: 'second.png' } }
    const merged = mergeRuntimeConversationTurns([image(artifact)], [image(replacement)])
    expect(visibleImages(merged)[0].workspaceFile?.path).toBe('second.png')
  })

  it('does not assign an earlier artifact to another image ID', () => {
    const merged = mergeRuntimeConversationTurns(
      [image(artifact)],
      [image({ kind: 'image_generation' }, { id: 'image-2' })]
    )
    expect(visibleImages(merged).map(item => item.id)).toEqual(['image-1'])
  })

  it('does not carry an artifact into another generation reusing the same item ID', () => {
    const merged = mergeRuntimeConversationTurns(
      [image(artifact)],
      [image({ kind: 'image_generation' }, { turnId: 'turn-2' })]
    )
    expect(visibleImages(merged.filter(turn => turn.id === 'turn-2'))).toEqual([])
  })

  it('does not restore a failed image or an explicitly cleared artifact', () => {
    for (const snapshot of [
      image({ kind: 'image_generation' }, { status: 'error' }),
      image({ kind: 'image_generation', source: null }),
    ]) {
      expect(visibleImages(mergeRuntimeConversationTurns([image(artifact)], [snapshot]))).toEqual(
        []
      )
    }
  })

  it.each([{}, { type: 'workspace_file', path: 'incomplete.png' }])(
    'does not preserve an artifact reference that was never renderable (%j)',
    source => {
      const previous = image({ kind: 'image_generation', source })
      expect(visibleImages([previous])).toEqual([])
      const merged = mergeRuntimeConversationTurns(
        [previous],
        [image({ kind: 'image_generation' })]
      )
      expect(projectRuntimeConversationTurns(merged)[0].blocks?.[0]).toMatchObject({
        renderPayload: { kind: 'image_generation' },
      })
      expect(projectRuntimeConversationTurns(merged)[0].blocks?.[0]).not.toHaveProperty(
        'renderPayload.source'
      )
    }
  )
})

describe('assistant image gallery projection', () => {
  it.each([
    ['/native-cache/original.png', 'file:///native-cache/original.png'],
    ['cache/original.png', 'file:///workspace/cache/original.png'],
  ])(
    'recognizes the native saved path %s without changing its reading source',
    (savedPath, uri) => {
      const payload = { ...artifact, savedPath, revisedPrompt: 'Native revised prompt' }
      const content = `![Original](<${uri}> "Markdown prompt")`
      const result = projectAssistantImageGallery({
        blocks: [
          { id: 'native', type: 'tool', toolName: 'image_generation', renderPayload: payload },
        ],
        contents: [content],
        fallbackAlt: 'Generated image',
        resolveImageArtifact: ({ src }) => ({
          id: 'original',
          alt: 'Markdown prompt',
          mimeType: 'image/png',
          fileExtension: '.png',
          size: 0,
          workspaceFile: {
            device_id: 'device-1',
            workspace_path: '/workspace',
            path: localMarkdownImagePath(src)!,
          },
        }),
      })
      expect(result.images).toMatchObject([
        {
          id: 'native',
          alt: 'Native revised prompt',
          savedPath,
          workspaceFile: {
            device_id: 'device-1',
            workspace_path: '/workspace',
            path: 'outputs/generated-images/first.png',
          },
        },
      ])
      expect(result.images).toHaveLength(1)
      expect(getGeneratedImagePathAliases(result.images[0])).toEqual([
        '/workspace/outputs/generated-images/first.png',
        localMarkdownImagePath(uri),
      ])
      expect(result.contentBySource.get(content)).toBe('')
    }
  )

  it('ignores invalid or home-relative aliases without hiding a native artifact', () => {
    for (const savedPath of ['~/original.png', '../../../../outside-root.png']) {
      const images = getGeneratedImages(
        [
          {
            id: 'native',
            type: 'tool',
            toolName: 'image_generation',
            renderPayload: { ...artifact, savedPath },
          },
        ],
        'Generated image'
      )
      expect(images).toHaveLength(1)
      expect(getGeneratedImagePathAliases(images[0])).toEqual([
        '/workspace/outputs/generated-images/first.png',
      ])
    }
    const savedPath = '/native-cache/original.png'
    const content = '![Original](file:///native-cache/original.png)'
    const result = projectAssistantImageGallery({
      blocks: [
        {
          id: 'native',
          type: 'tool',
          toolName: 'image_generation',
          renderPayload: {
            ...artifact,
            source: { ...artifact.source, path: '../../../../invalid-primary.png' },
            savedPath,
          },
        },
      ],
      contents: [content],
      fallbackAlt: 'Image',
      resolveImageArtifact: () => ({
        id: 'original',
        alt: 'Original',
        mimeType: 'image/png',
        fileExtension: '.png',
        size: 0,
        workspaceFile: {
          device_id: 'device-1',
          workspace_path: '/native-cache',
          path: 'original.png',
        },
      }),
    })
    expect(getGeneratedImagePathAliases(result.images[0])).toEqual([])
    expect(result.images.map(item => item.id)).toEqual(['native', 'original'])
    expect(result.images[0].workspaceFile?.path).toBe('../../../../invalid-primary.png')
    expect(result.contentBySource.get(content)).toBe('')
  })

  it.each([
    ['/workspace', 'file:///workspace/outputs/generated-images/first.png'],
    ['C:\\workspace', 'file:///C:/workspace/outputs/generated-images/first.png'],
    [
      '//server/share/workspace',
      'file://server/share/workspace/outputs/generated-images/first.png',
    ],
  ])(
    'reconciles native and Markdown images in %s without rewriting surrounding text',
    (root, uri) => {
      const source = { ...artifact.source, workspacePath: root }
      const blocks = [
        {
          id: 'native',
          type: 'tool',
          toolName: 'image_generation',
          renderPayload: { ...artifact, source },
        },
      ]
      const content = `Before\n\n![Generated image](<${uri}> "A &quot;cat&quot;&#10;at sunrise")\n\nAfter`
      const second = `More ![Same image](<${uri}>) text`
      const result = projectAssistantImageGallery({
        blocks,
        contents: [content, second, content],
        fallbackAlt: 'Generated image',
        resolveImageArtifact: ({ src, title, alt }) => ({
          id: 'markdown',
          alt: title || alt || '',
          mimeType: 'image/png',
          fileExtension: '.png',
          size: 0,
          workspaceFile: {
            device_id: 'device-1',
            workspace_path: root,
            path: localMarkdownImagePath(src)!,
          },
        }),
      })
      expect(result.images.map(item => item.id)).toEqual(['native'])
      expect(result.contentBySource.get(content)).toBe('Before\n\n\n\nAfter')
      expect(result.contentBySource.get(second)).toBe('More  text')
      expect(result.contentBySource.size).toBe(2)
    }
  )

  it('keeps different devices and different directories distinct even when names match', () => {
    const first = '![Other device](file:///original/first.png)'
    const second = '![Other directory](file:///workspace/another/first.png)'
    const result = projectAssistantImageGallery({
      blocks: [
        {
          id: 'native',
          type: 'tool',
          toolName: 'image_generation',
          renderPayload: { ...artifact, savedPath: '/original/first.png' },
        },
      ],
      contents: [first, second],
      fallbackAlt: 'Generated image',
      resolveImageArtifact: ({ src, alt }) => ({
        id: alt!,
        alt: alt!,
        mimeType: 'image/png',
        fileExtension: '.png',
        size: 0,
        workspaceFile: {
          device_id: alt === 'Other device' ? 'device-2' : 'device-1',
          workspace_path: '/workspace',
          path: localMarkdownImagePath(src)!,
        },
      }),
    })
    expect(result.images.map(item => item.id)).toEqual([
      'native',
      'Other device',
      'Other directory',
    ])
    expect([...result.contentBySource.values()]).toEqual(['', ''])
  })

  it('only removes successfully owned image nodes and preserves links, code, HTML and failures', () => {
    const content = [
      '![Owned][portrait]',
      '[portrait]: <file:///workspace/image%2520one.png> "A &quot;cat&quot;&#10;on a mat"',
      '[![Linked](file:///workspace/linked.png)](https://example.test/)',
      '[![Reference link](file:///workspace/linked-ref.png)][website]',
      '[website]: https://example.test/',
      '# Heading ![Heading image](file:///workspace/heading.png)',
      '| Preview |\n| --- |\n| ![Table image](file:///workspace/table.png) |',
      '`![Example](file:///workspace/inline.png)`',
      '```md\n![Example](file:///workspace/code.png)\n```',
      '<img src="file:///workspace/html.png">',
      '![Remote](https://example.test/remote.png)',
      '![Unresolved](file:///workspace/unresolved.png)',
      '![Invalid artifact](file:///workspace/invalid.png)',
    ].join('\n\n')
    const unowned = projectAssistantImageGallery({
      blocks: [],
      contents: [content],
      fallbackAlt: 'Image',
    })
    expect(unowned.images).toEqual([])
    expect(unowned.contentBySource.get(content)).toBe(content)
    const result = projectAssistantImageGallery({
      blocks: [],
      contents: [content],
      fallbackAlt: 'Image',
      resolveImageArtifact: ({ src, alt, title }) => {
        if (alt === 'Unresolved') return null
        return {
          id: 'owned',
          alt: title || alt || '',
          mimeType: 'image/png',
          fileExtension: '.png',
          size: 0,
          src: alt === 'Invalid artifact' ? 'https://example.test/invalid.png' : src,
        }
      },
    })
    expect(result.images).toMatchObject([
      { id: 'owned', alt: 'A "cat"\non a mat', src: 'file:///workspace/image%2520one.png' },
    ])
    expect(result.contentBySource.get(content)).toBe(content.replace('![Owned][portrait]', ''))
  })
})
