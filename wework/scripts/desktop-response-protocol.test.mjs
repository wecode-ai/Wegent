import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { ServerResponse } from 'node:http'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { runInNewContext } from 'node:vm'
import { DesktopE2EServer } from '../e2e/desktop/modules/desktop-server.mjs'
import {
  CONCURRENT_QUESTION_ID,
  CONCURRENT_SCENARIO,
  concurrentCompletion,
  concurrentPrompt,
} from '../e2e/desktop/modules/mcp-concurrent-model.mjs'
import { createMcpElicitationModel } from '../e2e/desktop/modules/mcp-elicitation-model.mjs'
import { mcpToolRequestEvents, readRequestBody } from '../e2e/desktop/modules/response-protocol.mjs'
import {
  DEFAULT_STEP_TIMEOUT_MS,
  MCP_ELICITATION_ACCEPTED_MARKER,
  MCP_ELICITATION_COMPLETION_TEXT,
  MCP_ELICITATION_NAMESPACE,
  MCP_ELICITATION_PROMPT,
  MCP_ELICITATION_TOOL_NAME,
  MODEL_API_KEY,
} from '../e2e/desktop/modules/shared.mjs'
import { createDesktopScenario } from '../e2e/desktop/scenarios/stand-in-list-confirmation.scenario.mjs'
import { createDesktopScenario as createActionScenario } from '../e2e/desktop/scenarios/stand-in-action-confirmation.scenario.mjs'
import { verifyEmbeddedBrowserClickCursor } from '../e2e/desktop/modules/embedded-browser-visibility.mjs'
import { createEmbeddedBrowserCursorObservation } from '../src/e2e/embedded-browser-cursor-observation.ts'

async function cursorProtocol(
  t,
  { hideMs = 4_000, cursorPresent = true, idleTimestampLagMs = 0 } = {}
) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  let visible = false
  let eventListener
  let domListener
  let observation
  let readAt
  const emit = (type, payload) =>
    eventListener?.({
      type: 'browser.event',
      payload: { type, payload: { label: 'browser', createdAtUnixMs: Date.now(), ...payload } },
    })
  const control = {
    async command(action, selector, options = {}) {
      if (action === 'startBrowserCursorObservation') {
        observation = createEmbeddedBrowserCursorObservation(options.value, options.timeoutMs, {
          subscribe: listener => {
            eventListener = listener
            return () => {
              eventListener = undefined
            }
          },
          observeDom: listener => {
            domListener = listener
            return () => {
              domListener = undefined
            }
          },
          readSnapshot: () => ({
            cursorPresent,
            visible: cursorPresent ? String(visible) : null,
            style: cursorPresent ? 'transform: translate3d(117px, 77px, 0)' : '',
            tabIconCount: visible ? 1 : 0,
          }),
        })
        return 'cursor-observation'
      }
      if (action === 'finishBrowserCursorObservation') {
        // Delay only remote command delivery; the pre-registered renderer observer keeps running.
        return new Promise((resolve, reject) =>
          setTimeout(() => {
            readAt = Date.now()
            observation.result.then(resolve, reject)
          }, 4_500)
        )
      }
      if (action === 'cancelBrowserCursorObservation') {
        observation.cancel()
        return ''
      }
      if (action === 'getAttribute' && options.value === 'data-visible') {
        // The evidenced read was queued within the visibility window but executed after it.
        t.mock.timers.tick(3_500)
      }
      if (!visible && selector.includes('[data-visible="true"]')) {
        throw new Error(`Unable to find selector "${selector}"`)
      }
      return options.value === 'style' ? 'transform: translate3d(117px, 77px, 0)' : 'true'
    },
  }
  const bridgeCall = async () => {
    emit('agent-state', { action: 'click', status: 'running' })
    visible = true
    emit('agent-cursor', { moveSequence: 3, visible: true, x: 120, y: 80 })
    domListener?.()
    setTimeout(() => {
      emit('agent-cursor', { moveSequence: 3, visible: false, x: 120, y: 80 })
      visible = false
      domListener?.()
    }, hideMs)
    // The manager registers the hide timer before timestamping its idle event.
    t.mock.timers.tick(idleTimestampLagMs)
    emit('agent-state', { action: 'click', status: 'idle' })
    return { ok: true, effect: { domChanged: true } }
  }
  const outcome = verifyEmbeddedBrowserClickCursor(
    control,
    bridgeCall,
    'browser',
    'button',
    10_000
  ).then(
    evidence => ({ evidence }),
    error => ({ error })
  )
  for (let step = 0; step < 12; step += 1) await Promise.resolve()
  t.mock.timers.tick(1_000)
  for (let step = 0; step < 12; step += 1) await Promise.resolve()
  t.mock.timers.tick(3_000 - idleTimestampLagMs)
  t.mock.timers.tick(500 + idleTimestampLagMs)
  const result = await outcome
  assert.equal(eventListener, undefined, 'The bounded probe must release its event subscription')
  assert.equal(domListener, undefined, 'The bounded probe must release its DOM observation')
  if (result.error) throw result.error
  return { evidence: result.evidence, readAt, visible }
}

test('retains the one-second cursor observation when its control read arrives after idle hide', async t => {
  const { evidence, readAt, visible } = await cursorProtocol(t)
  assert.equal(readAt, 4_500)
  assert.equal(visible, false, 'The delayed reader must arrive after the real hide transition')
  assert.equal(evidence.afterClick.elapsedMs, 1_000)
  assert.equal(evidence.afterClick.visible, 'true')
  assert.equal(evidence.hidden.visible, 'false')
  assert.equal(evidence.moveSequence, 3)
})

test('retains cursor contracts when idle is timestamped after hide timer registration', async t => {
  const { evidence } = await cursorProtocol(t, { idleTimestampLagMs: 1 })
  assert.equal(evidence.clickFinishedAtUnixMs, 1)
  assert.equal(evidence.cursorHiddenAtUnixMs, 4_000)
  assert.equal(evidence.cursorHiddenAtUnixMs - evidence.clickFinishedAtUnixMs, 3_999)
  assert.equal(evidence.afterClick.elapsedMs, 1_000)
  assert.equal(evidence.afterClick.visible, 'true')
  assert.equal(evidence.hidden.visible, 'false')
})

test('does not accept an early cursor hide or a missing production overlay', async t => {
  await t.test('early hide', async child => {
    await assert.rejects(
      cursorProtocol(child, { hideMs: 500 }),
      /disappeared before the one-second/
    )
  })
  await t.test('missing overlay', async child => {
    await assert.rejects(cursorProtocol(child, { cursorPresent: false }), /not visible one second/)
  })
})

test('bounds cursor observation when only another browser emits events', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  let events
  let stopCount = 0
  const observation = createEmbeddedBrowserCursorObservation('expected', 10_000, {
    subscribe: listener => {
      events = listener
      return () => {
        stopCount += 1
      }
    },
    observeDom: () => () => {
      stopCount += 1
    },
    readSnapshot: () => {
      throw new Error('Another browser must not be sampled')
    },
  })
  const rejection = assert.rejects(observation.result, /Timed out observing/)
  events({
    type: 'browser.event',
    payload: {
      type: 'agent-state',
      payload: { label: 'other', action: 'click', status: 'running' },
    },
  })
  t.mock.timers.tick(10_000)
  await rejection
  assert.equal(stopCount, 2)
})

for (const [encoding, compress] of [
  ['identity', value => value],
  ['gzip', gzipSync],
  ['zstd', zstdCompressSync],
]) {
  test(`decodes real Codex ${encoding} model requests`, async () => {
    const payload = { model: 'gpt-5.5', input: [{ role: 'user', content: '配置重载验证' }] }
    const request = Readable.from([compress(Buffer.from(JSON.stringify(payload)))])
    request.headers = { 'content-encoding': encoding }
    const parsed = readRequestBody(request)
    assert.equal(readRequestBody(request), parsed, 'Repeated readers must share the body promise')
    assert.deepEqual(await parsed, payload)
  })
}

test('rejects malformed zstd instead of returning an empty request', async () => {
  const request = Readable.from([Buffer.from('invalid compressed request')])
  request.headers = { 'content-encoding': 'zstd' }
  await assert.rejects(readRequestBody(request))
})

test('rejects a same-named MCP tool outside the installed plugin in every catalog mode', () => {
  const pluginDisplayName = 'Wework python-stdio-probe'
  const step = {
    toolName: 'report_python',
    directToolName: 'mcp__python_stdio_probe__report_python',
    argumentsValue: {},
    searchCallId: 'search-python',
    toolCallId: 'call-python',
    pluginDisplayName,
  }
  const declaration = description => ({ type: 'function', name: step.toolName, description })
  const namespace = description => ({
    type: 'namespace',
    name: 'python_stdio_probe',
    tools: [declaration(description)],
  })
  const searchOutput = tool => [
    { type: 'tool_search_call_output', call_id: step.searchCallId, tools: [tool] },
  ]
  const requests = [
    description => ({
      tools: [{ ...declaration(description), name: step.directToolName }],
    }),
    description => ({ tools: [namespace(description)] }),
    description => ({
      tools: [{ type: 'tool_search' }],
      input: searchOutput(namespace(description)),
    }),
    description => ({
      tools: [{ type: 'custom', name: 'exec' }],
      input: searchOutput({
        name: step.directToolName,
        description: `exec tool declaration:\n${description}`,
      }),
    }),
  ]
  for (const request of requests) {
    assert.throws(
      () => mcpToolRequestEvents(request('Report plugin Python'), step),
      /did not retain plugin provenance/
    )
    assert.equal(
      mcpToolRequestEvents(
        request(`Report plugin Python (from plugin \`${pluginDisplayName}\`)`),
        step
      ).mode,
      'direct'
    )
  }
})

test('waits for a yielded MCP elicitation cell and uses its cancellation result', () => {
  const model = createMcpElicitationModel()
  const tools = [
    {
      type: 'function',
      name: 'functions__exec',
      parameters: { type: 'object', properties: { input: { type: 'string' } } },
    },
    { type: 'function', name: 'functions__wait' },
  ]
  const output = (callId, value) => ({
    type: 'function_call_output',
    call_id: callId,
    output: value,
  })
  const request = input =>
    model({ tools, input }, 'response').find(event => event.type === 'response.output_item.done')
      .item
  const discovery = JSON.stringify({
    tools: [
      {
        name: `${MCP_ELICITATION_NAMESPACE}__${MCP_ELICITATION_TOOL_NAME}`,
        description: 'exec tool declaration:',
      },
    ],
  })
  const markers = [
    MCP_ELICITATION_ACCEPTED_MARKER,
    MCP_ELICITATION_ACCEPTED_MARKER,
    'E2E_MCP_ELICITATION_TIMEOUT:url_timeout:cancel',
    'E2E_MCP_ELICITATION_TIMEOUT:form_timeout:cancel',
  ]

  for (const [index, marker] of markers.entries()) {
    const search = request([{ type: 'message', role: 'user', content: MCP_ELICITATION_PROMPT }])
    const call = request([output(search.call_id, discovery)])
    let result = output(call.call_id, marker)
    if (index === 3) {
      const pending = output(
        call.call_id,
        'Script running with cell ID 4\nWall time 31.0 seconds\nOutput:\n'
      )
      const wait = request([pending])
      assert.equal(wait.name, 'functions__wait')
      assert.deepEqual(JSON.parse(wait.arguments), { cell_id: '4', yield_time_ms: 30_000 })
      assert.throws(() => request([pending, output(wait.call_id, 'unexpected')]), /did not return/)
      result = output(wait.call_id, [{ type: 'input_text', text: marker }])
    }
    assert.equal(
      request([result]).content[0].text,
      `${MCP_ELICITATION_COMPLETION_TEXT}:${index + 1}`
    )
  }
})

async function concurrentWait(t) {
  const server = new DesktopE2EServer('/isolated-protocol')
  const abort = new AbortController()
  server.setScenario(CONCURRENT_SCENARIO)
  server.holdScenarioResponse(CONCURRENT_SCENARIO)
  t.after(() => {
    abort.abort()
    server.releaseScenarioResponse(CONCURRENT_SCENARIO)
  })
  // Resume after discovery, the yielded MCP call and the native question.
  server.concurrentMcpSignal = abort.signal
  server.concurrentMcpCell = '42'
  for (let i = 0; i < 3; i++) server.recordScenarioRequest(CONCURRENT_SCENARIO, {})
  const input = [{ type: 'message', role: 'user', content: concurrentPrompt('accept') }]
  const tools = [{ type: 'function', name: 'functions__wait' }]
  const request = async (callId, output) => {
    input.push({ type: 'function_call_output', call_id: callId, output })
    const stream = Readable.from([JSON.stringify({ input, tools })])
    stream.headers = { authorization: `Bearer ${MODEL_API_KEY}` }
    let item
    server.writeSse = (_, events) => {
      item = events.find(event => event.type === 'response.output_item.done').item
    }
    await server.handleModelResponse(stream, { end() {} }, 'responses')
    return item
  }
  const wait = await request(
    'ordinary-concurrent_accept',
    JSON.stringify({
      answers: { [CONCURRENT_QUESTION_ID]: { answers: ['Continue'] } },
    })
  )
  return {
    server,
    abort,
    request,
    wait,
    count: () => server.scenarioRequests.get(CONCURRENT_SCENARIO).length,
  }
}

test('only a completed concurrent MCP cell advances the fifth request', async t => {
  const { server, request, wait, count } = await concurrentWait(t)
  const next = await request(wait.call_id, 'Script running with cell ID 42\nOutput:\n')
  assert.equal(count(), 4)
  assert.equal(next.name, 'functions__wait')
  assert.notEqual(next.call_id, wait.call_id)
  assert.deepEqual(JSON.parse(next.arguments), { cell_id: '42', yield_time_ms: 1000 })
  server.heldScenarioResponses.get(CONCURRENT_SCENARIO).release()
  const final = await request(
    next.call_id,
    'E2E_MCP_ELICITATION_CONCURRENT:concurrent_accept:accept'
  )
  assert.equal(final.content[0].text, concurrentCompletion('accept'))
  assert.equal(count(), 5)
})

test('concurrent MCP waits share one deadline even after another yield', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { request, wait, count } = await concurrentWait(t)
  const running = 'Script running with cell ID 42\nOutput:\n'
  now = DEFAULT_STEP_TIMEOUT_MS - 25
  const next = await request(wait.call_id, running)
  assert.equal(JSON.parse(next.arguments).yield_time_ms, 25)
  now += 25
  await assert.rejects(
    request(next.call_id, running),
    /Timed out waiting for concurrent_accept MCP cell 42/
  )
  assert.equal(count(), 4)
})

for (const [reason, output, error] of [
  ['foreign cell', 'Script running with cell ID 43\nOutput:\n', /different cell/],
  [
    'wrong action',
    'E2E_MCP_ELICITATION_CONCURRENT:concurrent_accept:cancel',
    /Missing concurrent MCP result/,
  ],
]) {
  test(`rejects a concurrent MCP ${reason} before advancing`, async t => {
    const { request, wait, count } = await concurrentWait(t)
    await assert.rejects(request(wait.call_id, output), error)
    assert.equal(count(), 4)
  })
}

test('aborted concurrent MCP cases cannot issue another wait', async t => {
  const { abort, request, wait, count } = await concurrentWait(t)
  abort.abort()
  assert.equal(await request(wait.call_id, 'Script running with cell ID 42\nOutput:\n'), undefined)
  assert.equal(count(), 4)
})

for (const [surface, createScenario] of [
  ['list', createDesktopScenario],
  ['action', createActionScenario],
]) {
  for (const mode of ['direct', 'code_mode']) {
    test(`preserves explicit file-write approval in ${surface} ${mode} confirmation responses`, async () => {
      const workspacePath = '/isolated-e2e-workspace'
      const body = {
        input: [
          { type: 'message', role: 'user', content: 'STAND_IN_VERIFY_EXPLICIT_WRITE_CONFIRMATION' },
        ],
      }
      if (mode === 'code_mode') {
        body.input.push({
          type: 'additional_tools',
          tools: [
            { type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] },
          ],
        })
      } else {
        body.tools = [{ type: 'function', name: 'exec_command' }]
      }
      const request = Readable.from([JSON.stringify(body)])
      request.method = 'POST'
      request.headers = {}
      let output
      const response = {
        writeHead(status) {
          assert.equal(status, 200)
        },
        end(value) {
          output = value
        },
      }
      const scenario = createScenario({ workspacePath })
      assert.equal(
        await scenario.handleHttp(request, response, new URL('http://localhost/v1/responses')),
        true
      )
      const events = output
        .split('\n')
        .filter(line => line.startsWith('data: {'))
        .map(line => JSON.parse(line.slice(6)))
      const call = events.find(
        event =>
          event.type === 'response.output_item.done' &&
          event.item?.call_id === 'stand-in-file-write'
      ).item
      let command
      if (mode === 'code_mode') {
        assert.equal(call.type, 'custom_tool_call')
        assert.equal(call.namespace, 'functions')
        assert.equal(call.name, 'exec')
        await runInNewContext(`(async () => { ${call.input} })()`, {
          text() {},
          tools: {
            exec_command: async value => {
              command = value
              return { exit_code: 0, output: '' }
            },
          },
        })
      } else {
        assert.equal(call.type, 'function_call')
        assert.equal(call.name, 'exec_command')
        command = JSON.parse(call.arguments)
      }
      const createFile = `touch '${workspacePath}/stand-in-approved.txt'`
      const expectedCommand =
        surface === 'action'
          ? `${createFile} && rm '${workspacePath}/stand-in-firm.tmp'`
          : createFile
      assert.equal(command.cmd, expectedCommand)
      assert.equal(command.workdir, workspacePath)
      assert.equal(command.sandbox_permissions, 'require_escalated')
      assert.equal(command.justification, '确认后创建隔离测试工作区中的验证文件。')
      assert.equal(scenario.diagnostics().failedShellRequest, null)
      if (surface === 'action' && mode === 'code_mode') {
        const readEvents = async () => {
          const followUp = Readable.from([JSON.stringify(body)])
          followUp.method = 'POST'
          followUp.headers = {}
          await scenario.handleHttp(followUp, response, new URL('http://localhost/v1/responses'))
          return output
            .split('\n')
            .filter(line => line.startsWith('data: {'))
            .map(line => JSON.parse(line.slice(6)))
        }
        body.tools = [{ type: 'function', name: 'functions__wait' }]
        body.input.push(
          { type: 'message', role: 'user', content: 'STAND_IN_CONFIRMATION_FOLLOWUP' },
          {
            type: 'function_call_output',
            call_id: call.call_id,
            output: 'Script running with cell ID 1\nWall time 2.1 seconds\nOutput:\n',
          }
        )
        const wait = (await readEvents()).find(
          event => event.type === 'response.output_item.done'
        ).item
        assert.equal(wait.name, 'functions__wait')
        assert.deepEqual(JSON.parse(wait.arguments), { cell_id: '1', yield_time_ms: 1000 })
        const result = {
          type: 'function_call_output',
          call_id: wait.call_id,
          output: 'Script completed\nOutput:\nProcess exited with code 1\n',
        }
        body.input.push(result)
        await assert.rejects(readEvents, /Process exited with code 1/)
        result.output = 'Script completed\nOutput:\nProcess exited with code 0\n'
        const completed = (await readEvents()).find(
          event => event.type === 'response.output_item.done'
        )
        assert.match(completed.item.content[0].text, /已按你的单次确认完成操作/)
      }
    })
  }
}

test('keeps unsupported confirmation tools fatal and captures their complete schema and role', async () => {
  const tools = [
    {
      type: 'function',
      name: 'future_shell',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
    },
  ]
  const additionalTools = [{ type: 'namespace', name: 'functions', tools }]
  const body = {
    model: 'diagnostic-model',
    tools,
    tool_choice: 'auto',
    client_metadata: {
      'x-codex-turn-metadata': JSON.stringify({ request_kind: 'turn', thread_source: 'cli' }),
    },
    input: [
      { type: 'message', role: 'user', content: 'STAND_IN_VERIFY_EXPLICIT_WRITE_CONFIRMATION' },
      { type: 'additional_tools', tools: additionalTools },
    ],
  }
  const request = Readable.from([JSON.stringify(body)])
  request.method = 'POST'
  request.headers = { authorization: 'test-only-header' }
  const scenario = createDesktopScenario({ workspacePath: '/isolated-e2e-workspace' })

  await assert.rejects(
    scenario.handleHttp(request, {}, new URL('http://localhost/v1/responses')),
    /Real Codex did not advertise a supported shell tool/
  )

  const diagnostic = scenario.diagnostics().failedShellRequest
  assert.equal(diagnostic.requestKind, 'turn')
  assert.equal(diagnostic.threadSource, 'cli')
  assert.deepEqual(diagnostic.tools, tools)
  assert.deepEqual(diagnostic.input, [
    { type: 'message', role: 'user' },
    { type: 'additional_tools', role: null, tools: additionalTools },
  ])
  assert.ok(!JSON.stringify(diagnostic).includes('test-only-header'))
})

test('retains failed scenario model requests without recording authorization headers', async () => {
  const failure = new Error('Scenario assertion failed')
  const body = { input: [{ role: 'user', content: 'historical-plugin-fixture' }] }
  const server = new DesktopE2EServer('/workspace', '/workspace', {
    async handleHttp() {
      throw failure
    },
  })
  server.url = 'http://localhost'
  const request = Readable.from([JSON.stringify(body)])
  request.method = 'POST'
  request.url = '/v1/responses'
  request.headers = { authorization: 'Bearer synthetic-sensitive-header' }
  await assert.rejects(
    server.handle(request, new ServerResponse(request)),
    error => error === failure
  )
  assert.deepEqual(server.modelRequests, [{ body, scenario: server.scenario, failed: true }])
  assert.equal(JSON.stringify(server.modelRequests).includes('synthetic-sensitive-header'), false)
})
