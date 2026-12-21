import { defineIntegration, type Json } from '@wegent/smart-app-sdk/integration'
import {
  analyze,
  snapshotSource,
} from '../../project-workbench/weibo-hot-editor/lib/weiboSignals.js'
import {
  editionKey,
  editionStore,
  signalStore,
} from '../../project-workbench/weibo-hot-editor/lib/weiboEdition.js'

// The standalone JS realm has no DOM encoding APIs. Match the editor's UTF-8 digest.
class Utf8 {
  encode(text: string) {
    const bytes = encodeURIComponent(text).replace(/%([0-9a-f]{2})/gi, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    )
    return Uint8Array.from(bytes, c => c.charCodeAt(0))
  }
}
Object.assign(globalThis, { TextEncoder: Utf8 })

export default defineIntegration(async ({ sources, data, model, project, debug }) => {
  const state = signalStore.collection
  const capture = project.file === undefined ? undefined : snapshotSource(project.file)
  const origin = capture ? 'snapshot' : 'live'
  const aliases = { rankHistory: 'rankHistory', rising: 'rising', popular: 'popular' }
  let occupied = false
  const result = await analyze(
    {
      context: {
        capabilities: ['connectors.invoke', 'agents.invoke'],
        settings: { connectors: { hot: aliases } },
      },
      connectors: {
        async invoke({ operation, input }) {
          const value = await sources.read<Record<string, unknown>>(
            String(operation),
            input as Record<string, unknown>
          )
          if (Array.isArray(value)) return { content: value }
          if (value.structured_content || value.content) return value
          return { structured_content: value.structuredContent ?? value }
        },
      },
      agents: {
        async invoke({ instruction, input }) {
          return { text: await model.generate(instruction, input) }
        },
      },
    },
    {
      async has(signature, end) {
        const status = await data.claim(
          state,
          origin,
          signature,
          {
            collection: editionStore.collection,
            key: editionKey({ origin, signature, end }),
          },
          { detail: true }
        )
        occupied = status === 'occupied'
        return status !== 'acquired' && status !== 'available'
      },
    },
    project.now,
    undefined,
    undefined,
    capture
  )
  if (occupied) return
  if (result.edition?.omitted || !result.edition) {
    await debug('选题检查', {
      accepted: result.edition?.stories.length ?? 0,
      withheld: result.edition?.omitted ?? 0,
      notice: result.notice,
    })
  }
  // The live board is a single bounded record. Neither imports nor older devices
  // can overwrite a more recent reading, and assignments are never written here.
  if (result.board) {
    const current = await data.get<{ end: string }>(state, 'board')
    if (!current || current.value.end < result.board.end) {
      data.put(state, 'board', result.board as unknown as Json, current?.revision ?? 0, {
        newerBy: 'end',
      })
    }
  }
  if (result.incomplete) return { incomplete: result.incomplete }
  if (result.edition) {
    const edition = {
      ...result.edition,
      ...(project.modelLabel ? { model: project.modelLabel } : {}),
    }
    data.put(editionStore.collection, editionKey(edition), edition as unknown as Json)
  }
})
