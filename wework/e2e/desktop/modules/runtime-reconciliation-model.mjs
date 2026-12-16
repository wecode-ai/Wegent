import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createModelResponseGates } from './model-response-gates.mjs'

import {
  assistantMessage,
  codexRequestKind,
  createSse,
  latestModelInputText,
  readRequestBody,
  responseCompleted,
  responseCreated,
  streamingTextEvents,
} from './response-protocol.mjs'

function modelCase(marker, order, gates) {
  marker = `${marker}_${order}`
  const prefix = `${marker}_PARTIAL`
  const changeRequest = 'https://github.com/example/project/pull/123'
  const tail = ` ${changeRequest} Final output is complete: ${'0123456789 abcdefghijklmnopqrstuvwxyz '.repeat(48)}${marker}_END`
  return {
    order,
    marker,
    prefix,
    changeRequest,
    tail,
    text: prefix + tail,
    continuePrompt: `${marker}_CONTINUE`,
    continuePrefix: `${marker}_NEW_TURN_RUNNING`,
    continueText: `${marker}_NEW_TURN_RUNNING ${marker}_NEW_TURN_COMPLETE`,
    initialGate: gates.pause(),
    continueGate: gates.pause(),
    initialRequests: 0,
    continueRequests: 0,
  }
}

function identifiesIssue(body, issueId) {
  const escaped = issueId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^\\w-])${escaped}($|[^\\w-])`).test(body)
}

function latestUserInput(body) {
  const messages = Array.isArray(body.input) ? body.input : body.messages
  const user = Array.isArray(messages) ? messages.findLast(item => item.role === 'user') : null
  return user ? JSON.stringify(user) : latestModelInputText(body)
}

function streamDelta(stream, delta) {
  return {
    type: 'response.output_text.delta',
    item_id: stream.itemId,
    output_index: 0,
    content_index: 0,
    delta,
  }
}

export function createRuntimeReconciliationModel({ marker, orders }) {
  const gates = createModelResponseGates()
  const cases = orders.map(order => modelCase(marker, order, gates))
  const bindingCase = {
    order: 'unbound-to-bound',
    marker: `${marker}_unbound_to_bound`,
    promptToken: `${marker}_BINDING_TRANSITION_PROMPT`,
    beforeBindDelta: `${marker}_BEFORE_BIND_DELTA`,
    afterBindDelta: ` ${marker}_AFTER_BIND_DELTA`,
    bindGate: gates.pause(),
    finishGate: gates.pause(),
    requests: 0,
  }
  bindingCase.text = bindingCase.beforeBindDelta + bindingCase.afterBindDelta
  return {
    cases,
    bindingCase,
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      const serialized = JSON.stringify(body)
      const id = `${marker}-${randomUUID()}`
      const background = ['prewarm', 'compaction'].includes(codexRequestKind(body))
      if (!background && serialized.includes(bindingCase.promptToken)) {
        bindingCase.requests += 1
        assert.equal(bindingCase.requests, 1, 'The binding transition case invoked its model twice')
        const stream = streamingTextEvents(id, bindingCase.text, 'final_answer')
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.write(
          createSse([...stream.start, streamDelta(stream, bindingCase.beforeBindDelta)])
        )
        await bindingCase.bindGate.promise
        response.write(createSse([streamDelta(stream, bindingCase.afterBindDelta)]))
        await bindingCase.finishGate.promise
        response.end(createSse([...stream.finish]))
        return true
      }
      const testCase = cases.find(
        candidate => candidate.issue && identifiesIssue(serialized, candidate.issue.id)
      )
      if (background || !testCase) {
        assert.ok(
          background || !serialized.includes(marker),
          'Unknown reconciliation Issue in a model request'
        )
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([responseCreated(id), assistantMessage('Ready'), responseCompleted(id)])
        )
        return true
      }
      const continuation = latestUserInput(body).includes(testCase.continuePrompt)
      const counter = continuation ? 'continueRequests' : 'initialRequests'
      testCase[counter] += 1
      assert.equal(testCase[counter], 1, 'A reconciliation case invoked its model more than once')
      const text = continuation ? testCase.continueText : testCase.text
      const prefix = continuation ? testCase.continuePrefix : testCase.prefix
      const stream = streamingTextEvents(id, text, 'final_answer')
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.write(createSse([...stream.start, streamDelta(stream, prefix)]))
      await (continuation ? testCase.continueGate : testCase.initialGate).promise
      response.end(createSse([streamDelta(stream, text.slice(prefix.length)), ...stream.finish]))
      return true
    },
    release: gates.cleanup,
    diagnostics: () => [
      ...cases.map(testCase => ({
        order: testCase.order,
        issueId: testCase.issue?.id,
        initialRequests: testCase.initialRequests,
        continueRequests: testCase.continueRequests,
      })),
      {
        order: bindingCase.order,
        issueId: bindingCase.issue?.id,
        requests: bindingCase.requests,
      },
    ],
  }
}
