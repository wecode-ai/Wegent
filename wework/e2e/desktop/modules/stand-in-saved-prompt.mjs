import assert from 'node:assert/strict'
import { modelRequestTexts } from './model-tool-output.mjs'
import { until } from './plugin-regression-fixture.mjs'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  isReplyPredictionRequest,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'

const REQUEST = 'STAND_IN_SAVED_PROMPT'
const ORIGINAL = 'For status updates, answer with STATUS_ORIGINAL.'
const UPDATED = `For status updates, answer with STATUS_NEW. ${'保留工单编号和后续安排。'.repeat(120)} End with STATUS_NEW_END.`

export function currentSavedAssistantInstructions(body) {
  const developer = modelRequestTexts(body, 'developer')
  const parts = [
    ...developer.matchAll(
      /<wework\.stand-in\.instructions\.\d+>Current saved assistant instructions \(revision ([a-f\d]+), part (\d+)\)\.[^\n]*\n([\s\S]*?)<\/wework\.stand-in\.instructions\.\d+>/g
    ),
  ]
  const revision = parts.at(-1)?.[1]
  const byPart = new Map()
  for (const [, partRevision, index, content] of parts) {
    if (partRevision !== revision) continue
    const previous = byPart.get(Number(index))
    if (previous !== undefined) assert.equal(previous, content, 'Conflicting instruction parts')
    byPart.set(Number(index), content)
  }
  return [...byPart]
    .sort(([a], [b]) => a - b)
    .map(([, content]) => content)
    .join('')
}

export function createSavedPromptStory({ modelResponseTimeoutMs }) {
  let phase
  return {
    async handleHttp(req, response, url) {
      if (
        !phase ||
        req.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(req)
      if (
        isReplyPredictionRequest(body) ||
        ['prewarm', 'compaction'].includes(codexRequestKind(body))
      )
        return false
      const user = modelRequestTexts(body, 'user')
      if (!user.includes(`${REQUEST}:${phase}`)) return false

      const current = currentSavedAssistantInstructions(body)
      const expected = phase === 'before' ? ORIGINAL : UPDATED
      assert.equal(
        current.split('\nUser preferences:')[0],
        `Current stand-in responsibilities: ${expected}`,
        'The latest saved prompt must reach the first model request as developer context'
      )
      if (phase === 'after')
        assert.ok(user.includes(`${REQUEST}:before`), 'Conversation history was lost')

      const id = `stand-in-saved-prompt-${phase}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(
        createSse([responseCreated(id), assistantMessage(`${id}:verified`), responseCompleted(id)])
      )
      return true
    },
    async verify(rpc, userId, taskId, send) {
      const original = await rpc('runtime.stand_in.personal.get', { userId })
      const initial = (await rpc('runtime.tasks.get', { taskId })).task
      assert.ok(initial.threadId, 'The assistant already has a native thread')
      let settings = original
      try {
        for (const [name, prompt] of [
          ['before', ORIGINAL],
          ['after', UPDATED],
        ]) {
          await rpc('runtime.stand_in.personal.save', {
            userId,
            settings: { ...settings, primary: { ...settings.primary, prompt } },
          })
          settings = await rpc('runtime.stand_in.personal.get', { userId })
          assert.equal(settings.primary.prompt, prompt)
          phase = name
          await send(`${REQUEST}:${name}`, initial.runtimeHandle.modelSelection)
          await until(
            () => rpc('runtime.tasks.transcript', { taskId, limit: 20 }),
            value =>
              value.messages?.some(
                item =>
                  item.role === 'assistant' &&
                  item.content?.includes(`stand-in-saved-prompt-${name}:verified`)
              ),
            `The existing assistant conversation must finish the ${name} turn`,
            modelResponseTimeoutMs
          )
          const settled = await until(
            () => rpc('runtime.tasks.get', { taskId }),
            value => value.task?.status === 'done' && value.task.running !== true,
            `The ${name} turn must settle in the original conversation`,
            modelResponseTimeoutMs
          )
          assert.equal(settled.task.threadId, initial.threadId)
        }
      } finally {
        phase = undefined
        if (settings.version !== original.version) {
          await rpc('runtime.stand_in.personal.save', {
            userId,
            settings: { ...settings, primary: original.primary },
          })
        }
      }
    },
  }
}
