import { describe, expect, it } from 'vitest'
import type { RuntimeConversationTurn } from '@wegent/chat-core/runtime-conversation'
import {
  mergeRuntimeConversationTurns,
  projectRuntimeConversationTurns,
} from '@wegent/chat-core/runtime-conversation-turns'
import { getGeneratedImagePaths, getGeneratedImages } from '@wegent/chat-core/generated-images'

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
  it('matches complete artifact paths without collapsing different roots or POSIX filenames', () => {
    expect(getGeneratedImagePaths([])).toBeUndefined()
    const paths = getGeneratedImagePaths(
      visibleImages([
        image({
          kind: 'image_generation',
          images: [
            artifact,
            { ...artifact, source: { ...artifact.source, workspacePath: '/' } },
            {
              ...artifact,
              source: { ...artifact.source, workspacePath: '/workspace ' },
            },
            {
              ...artifact,
              source: { ...artifact.source, path: 'outputs\\first.png' },
            },
            {
              ...artifact,
              source: {
                ...artifact.source,
                workspacePath: 'C:\\workspace',
                path: 'outputs\\first.png',
              },
            },
          ],
        }),
      ])
    )!
    expect([...paths]).toEqual([
      '/workspace/outputs/generated-images/first.png',
      '/outputs/generated-images/first.png',
      '/workspace /outputs/generated-images/first.png',
      '/workspace/outputs\\first.png',
      'C:/workspace/outputs/first.png',
    ])
    expect(paths.has('/other/outputs/generated-images/first.png')).toBe(false)
    expect(paths.has('/workspace/outputs/first.png')).toBe(false)
  })

  it('preserves ordered images from one tool call through thin snapshots and explicit clearing', () => {
    const payload = {
      kind: 'image_generation',
      images: [artifact, { ...artifact, source: { ...artifact.source, path: 'second.png' } }],
    }
    const live = image(payload)
    expect(visibleImages([live]).map(item => item.workspaceFile?.path)).toEqual([
      artifact.source.path,
      'second.png',
    ])
    expect(
      visibleImages(mergeRuntimeConversationTurns([live], [image({ kind: 'image_generation' })]))
    ).toEqual(visibleImages([live]))
    expect(
      visibleImages(
        mergeRuntimeConversationTurns([live], [image({ kind: 'image_generation', images: [] })])
      )
    ).toEqual([])
  })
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
    const replacement = {
      ...artifact,
      source: { ...artifact.source, path: 'second.png' },
    }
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

  it('retains saved partial results only when generation completion is evidenced', () => {
    const payload = {
      kind: 'image_generation',
      images: [artifact],
      generation_completed: true,
    }
    const partial = image(payload, { status: 'error' })
    for (const status of ['error', 'done'] as const) {
      const thin = image({ kind: 'image_generation' }, { status })
      expect(visibleImages(mergeRuntimeConversationTurns([partial], [thin]))).toEqual(
        visibleImages([partial])
      )
      expect(
        visibleImages(
          mergeRuntimeConversationTurns(
            [image({ kind: 'image_generation', images: [artifact] }, { status: 'error' })],
            [thin]
          )
        )
      ).toEqual([])
    }
    let retained = [partial]
    for (const status of ['done', 'error', 'done', 'error'] as const) {
      retained = mergeRuntimeConversationTurns(retained, [
        image({ kind: 'image_generation' }, { status }),
      ])
      expect(visibleImages(retained)).toEqual(visibleImages([partial]))
    }
    expect(
      visibleImages(
        mergeRuntimeConversationTurns(
          [partial],
          [image({ kind: 'image_generation', images: [] }, { status: 'error' })]
        )
      )
    ).toEqual([])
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
