/**
 * Mock Model Server for E2E Testing
 *
 * This server simulates OpenAI-compatible and Anthropic-compatible API endpoints to:
 * 1. Capture requests sent by the backend
 * 2. Verify the image_url format in vision messages
 * 3. Return mock streaming responses
 *
 * Usage:
 *   npx ts-node frontend/e2e/utils/mock-model-server.ts
 *
 * The server will start on port 9999 and log all captured requests.
 */

import * as http from 'http'
import { posix } from 'node:path'
import { writePhaseChangingMessage, type PhaseChangingMessage } from './mock-responses-phase'
import { handlePreviewFileSource } from './preview-file-source'
import { startMockServer } from './mock-server-lifecycle'
import { writeAnthropicStreamingResponse, writeAnthropicJsonResponse } from './mock-anthropic'
import { MockResponseGate } from './mock-response-gate'
import { MockScopeStore, mockRequestScope, scopedMockUrl, withMockScope } from './mock-scope'
import { verifyImageUrlInMessage, type VisionMessage } from './mock-model-vision'
import {
  writeAnthropicStreamingToolCalls,
  writeAnthropicJsonToolCalls,
  writeAnthropicToolUseResponse,
  type ToolCallRule,
  type ToolResponse,
} from './mock-anthropic-tools'
import { handleClaudeBackgroundRequest } from './mock-claude-background'
import { handleClaudeCompactionRequest } from './mock-claude-compaction'
import { handleEmbeddingRequest } from './mock-embedding'
import { handleMineruRequest } from './mock-mineru'
import { handleConnectorOAuthRequest } from './mock-connector-oauth-provider'
import { handleProviderMcpHttpRequest, providerMcpToolCallCount } from './mock-provider-mcp'
import {
  deferredToolSearchCall,
  codeModeToolCall,
  modelToolDefinitions,
  modelToolMatches,
  resolveToolName,
} from './model-tool-discovery'

interface CapturedRequest {
  timestamp: string
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  body: unknown
}

interface ModelRequest {
  model?: string
  messages?: VisionMessage[]
  input?: unknown
  system?: unknown
  stream?: boolean
  tools?: Array<Record<string, unknown>>
}

interface StreamRule {
  matchText: string
  responseContent?: string
  finishReason?: 'MALFORMED_RESPONSE'
  responseTool?: ToolResponse
  responseTools?: ToolResponse[]
  chunkDelayMs?: number
  holdDone?: boolean
  terminalError?: string
  doneDelayMs?: number
  holdResponse?: boolean
}

interface ToolScenarioStep {
  toolCalls?: ToolCallRule[]
  responseContent?: string
  doneDelayMs?: number
  preamble?: PhaseChangingMessage
}

type HeaderMatcher = Record<string, string | null>

interface ToolScenario {
  matchText: string
  matchHeaders?: HeaderMatcher
  steps: ToolScenarioStep[]
  nextStep: number
  capturedRequests: ModelRequest[]
  capturedHeaders: Array<Record<string, string | string[] | undefined>>
}

const states = new MockScopeStore(() => ({
  capturedRequests: [] as CapturedRequest[],
  streamRules: [] as StreamRule[],
  responseGates: new Map<string, MockResponseGate>(),
  toolScenarios: [] as ToolScenario[],
  servedToolRuleCounts: new Map<string, number>(),
  videoPollCounts: new Map<string, number>(),
}))

// Port for the mock server
const PORT = parseInt(process.env.MOCK_MODEL_PORT || '9999')
const DEFAULT_RESPONSE_CONTENT =
  'I can see the image you uploaded. It appears to be a small red test image with dimensions of 10x10 pixels.'
const DEFAULT_CHUNK_DELAY_MS = 50

function extractText(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }

  if (Array.isArray(value)) {
    return value.map(item => extractText(item)).join(' ')
  }

  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    return ['body', 'messages', 'system', 'instructions', 'input', 'content', 'text', 'prompt']
      .map(key => extractText(obj[key]))
      .join(' ')
  }

  return ''
}

function getRequestText(request: ModelRequest | null): string {
  return extractText(request)
}

function findStreamRule(request: ModelRequest | null): StreamRule | undefined {
  const requestText = getRequestText(request)
  return states
    .current()
    .streamRules.filter(rule => requestText.includes(rule.matchText))
    .sort((left, right) => right.matchText.length - left.matchText.length)[0]
}

function headerValue(headers: http.IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name.toLowerCase()]
  return Array.isArray(value) ? value.join(',') : value
}

function headersMatch(headers: http.IncomingHttpHeaders, matcher?: HeaderMatcher): boolean {
  if (!matcher) return true
  return Object.entries(matcher).every(([name, expected]) => {
    const actual = headerValue(headers, name)
    return expected === null ? actual === undefined : actual === expected
  })
}

function headerMatchersEqual(left?: HeaderMatcher, right?: HeaderMatcher): boolean {
  const normalized = (matcher?: HeaderMatcher) =>
    Object.entries(matcher ?? {}).sort(([leftName], [rightName]) =>
      leftName.localeCompare(rightName)
    )
  return JSON.stringify(normalized(left)) === JSON.stringify(normalized(right))
}

function findToolScenario(
  request: ModelRequest | null,
  headers: http.IncomingHttpHeaders
): ToolScenario | undefined {
  const requestText = getRequestText(request)
  return states
    .current()
    .toolScenarios.filter(
      scenario =>
        requestText.includes(scenario.matchText) && headersMatch(headers, scenario.matchHeaders)
    )
    .sort((left, right) => right.matchText.length - left.matchText.length)[0]
}

function scenarioAgentIds(request: ModelRequest | null): string[] {
  const matches = getRequestText(request).matchAll(
    /\\?"agent_id\\?"\s*:\s*\\?"([0-9a-f-]{36})\\?"/gi
  )
  return [...matches].map(match => match[1])
}

function scenarioSkillFile(text: string, skill: string): string {
  const configured = text.match(
    new RegExp(`For the configured Skill ${skill}, read and follow ("[^"\n]+")`)
  )?.[1]
  if (configured) return JSON.parse(configured)
  const entry = text.match(new RegExp(`\\(file: ([^\\n)]+/${skill}/SKILL\\.md)\\)`))?.[1]
  if (!entry) throw new Error(`Model did not receive a Skill path for ${skill}`)
  if (posix.isAbsolute(entry)) return entry
  const [alias, ...segments] = entry.split('/')
  const root = [...text.matchAll(/^- `([^`]+)` = `([^`]+)`[ \t]*$/gm)].find(
    match => match[1] === alias
  )?.[2]
  if (!root) throw new Error(`Model did not receive the Skill root for ${alias}`)
  return posix.join(root, ...segments)
}

function resolveScenarioValue(value: unknown, request: ModelRequest | null): unknown {
  if (Array.isArray(value)) {
    return value.map(item => resolveScenarioValue(item, request))
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveScenarioValue(item, request)])
    )
  }
  if (value === '$scenario.agent_ids') {
    return scenarioAgentIds(request)
  }
  if (typeof value === 'string') {
    const match = value.match(/^\$scenario\.agent_id:(\d+)$/)
    if (match) return scenarioAgentIds(request)[Number(match[1])] ?? value
    const skill = value.match(/^\$scenario\.read_configured_skill:([a-z0-9-]+)(?::([a-z0-9-]+))?$/)
    if (skill) {
      const file = scenarioSkillFile(getRequestText(request), skill[1])
      const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'"
      const sibling =
        skill[2] && posix.join(posix.dirname(posix.dirname(file)), skill[2], 'SKILL.md')
      return (sibling ? `test ! -e ${quote(sibling)} && ` : '') + `cat -- ${quote(file)}`
    }
  }
  return value
}

function resolveScenarioToolCalls(
  request: ModelRequest | null,
  toolCalls: ToolCallRule[]
): ToolCallRule[] {
  return toolCalls.map(toolCall => {
    const args = resolveScenarioValue(toolCall.arguments, request) as Record<string, unknown>
    return (
      codeModeToolCall(request, toolCall.toolName, args, toolCall.inspectToolNames) ?? {
        ...toolCall,
        arguments: args,
      }
    )
  })
}

function resolveResponsesTool(
  request: ModelRequest | null,
  requestedName: string
): { name: string; namespace?: string } {
  const candidates = modelToolDefinitions(request)
  return candidates.find(tool => modelToolMatches(tool, requestedName)) ?? { name: requestedName }
}

function nextScenarioStep(
  scenario: ToolScenario | undefined,
  request: ModelRequest | null
): ToolScenarioStep | undefined {
  const step = scenario?.steps[scenario.nextStep]
  if (!scenario || !step) return undefined
  const discovery = deferredToolSearchCall(
    request,
    step.toolCalls?.map(call => call.toolName) ?? []
  )
  if (discovery) return { toolCalls: [discovery] }
  scenario.nextStep += 1
  return step
}

function extractContextToken(text: string): string | null {
  return text.match(/CTX_[A-Z0-9_]+/)?.[0] || null
}

function buildContextAwareResponseContent(request: ModelRequest | null): string {
  const requestText = getRequestText(request)
  const token = extractContextToken(requestText)
  const asksForPreviousToken =
    /previous turn|previous message|previous code turn|previous device turn|what context token|what .*token|上轮|上一轮|上一次|刚才/i.test(
      requestText
    )

  if (asksForPreviousToken) {
    return token ? `Mock model resumed with ${token}` : 'MISSING_CONTEXT'
  }

  if (token) {
    return `Mock model remembered ${token}`
  }

  return DEFAULT_RESPONSE_CONTENT
}

function truncateForLog(value: string, maxLength = 1000): string {
  if (value.length <= maxLength) {
    return value
  }

  return `${value.slice(0, maxLength)}...`
}

function parseJsonBody<T>(body: string): T | null {
  try {
    return body ? (JSON.parse(body) as T) : null
  } catch {
    return null
  }
}

function writeJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(data, null, 2))
}

function writeSseChunk(res: http.ServerResponse, content: string): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'mock-response',
      object: 'chat.completion.chunk',
      created: Date.now(),
      model: 'mock-model',
      choices: [
        {
          index: 0,
          delta: { content },
          finish_reason: null,
        },
      ],
    })}\n\n`
  )
}

function writeSseDone(res: http.ServerResponse, finishReason = 'stop'): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'mock-response',
      object: 'chat.completion.chunk',
      created: Date.now(),
      model: 'mock-model',
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: finishReason,
        },
      ],
    })}\n\n`
  )
  res.write('data: [DONE]\n\n')
  res.end()
}

function writeStreamingToolCalls(
  res: http.ServerResponse,
  request: ModelRequest | null,
  toolCalls: ToolCallRule[]
): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  res.write(
    `data: ${JSON.stringify({
      id: 'mock-tool-response',
      object: 'chat.completion.chunk',
      created: Date.now(),
      model: 'mock-model',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: toolCalls.map((toolCall, index) => ({
              index,
              id: `mock_tool_${Date.now()}_${index}`,
              type: 'function',
              function: {
                name: resolveToolName(request, toolCall.toolName),
                arguments: JSON.stringify(toolCall.arguments),
              },
            })),
          },
          finish_reason: null,
        },
      ],
    })}\n\n`
  )
  res.write(
    `data: ${JSON.stringify({
      id: 'mock-tool-response',
      object: 'chat.completion.chunk',
      created: Date.now(),
      model: 'mock-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    })}\n\n`
  )
  res.write('data: [DONE]\n\n')
  res.end()
}

function writeJsonToolCalls(
  res: http.ServerResponse,
  request: ModelRequest | null,
  toolCalls: ToolCallRule[]
): void {
  writeJson(res, 200, {
    id: 'mock-tool-response',
    object: 'chat.completion',
    created: Date.now(),
    model: 'mock-model',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: toolCalls.map((toolCall, index) => ({
            id: `mock_tool_${Date.now()}_${index}`,
            type: 'function',
            function: {
              name: resolveToolName(request, toolCall.toolName),
              arguments: JSON.stringify(toolCall.arguments),
            },
          })),
        },
        finish_reason: 'tool_calls',
      },
    ],
  })
}

function writeStreamingResponse(
  res: http.ServerResponse,
  content: string,
  chunkDelayMs: number,
  doneDelayMs: number,
  doneGate?: MockResponseGate,
  terminalError?: string,
  finishReason?: StreamRule['finishReason']
): void {
  const chunks = content ? content.split(' ') : []
  let index = 0

  const sendChunk = () => {
    if (index < chunks.length) {
      const chunk = index === 0 ? chunks[index] : ' ' + chunks[index]
      writeSseChunk(res, chunk)
      index++
      setTimeout(sendChunk, chunkDelayMs)
      return
    }

    const finish = async () => {
      await doneGate?.wait(res)
      if (res.destroyed) return
      if (terminalError && !finishReason) {
        res.end(`data: ${JSON.stringify({ error: { message: terminalError } })}\n\n`)
      } else {
        writeSseDone(res, finishReason)
      }
    }
    setTimeout(() => void finish(), doneDelayMs)
  }

  sendChunk()
}

function writeResponsesSseEvent(res: http.ServerResponse, data: Record<string, unknown>): void {
  res.write(`event: ${data.type}\n`)
  res.write(`data: ${JSON.stringify(data)}\n\n`)
}

function writeResponsesStreamingResponse(
  res: http.ServerResponse,
  content: string,
  model: string,
  doneDelayMs: number,
  doneGate?: MockResponseGate
): void {
  const responseId = `resp_${Date.now()}`
  const messageId = `msg_${Date.now()}`
  const output = [
    {
      id: messageId,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: content, annotations: [] }],
    },
  ]

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  writeResponsesSseEvent(res, {
    type: 'response.created',
    response: {
      id: responseId,
      object: 'response',
      status: 'in_progress',
      model,
      output: [],
    },
  })
  writeResponsesSseEvent(res, {
    type: 'response.output_item.done',
    output_index: 0,
    item: output[0],
  })
  const finish = async () => {
    await doneGate?.wait(res)
    if (res.destroyed) return
    writeResponsesSseEvent(res, {
      type: 'response.completed',
      response: {
        id: responseId,
        object: 'response',
        status: 'completed',
        model,
        output,
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: Math.max(1, content.split(' ').length),
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 100 + Math.max(1, content.split(' ').length),
        },
      },
    })
    res.end()
  }
  setTimeout(() => void finish(), doneDelayMs)
}

/** Emit tool calls after an optional phase-changing message in the same response. */
function writeResponsesToolCalls(
  res: http.ServerResponse,
  request: ModelRequest | null,
  toolCalls: ToolCallRule[],
  model: string,
  preamble?: PhaseChangingMessage,
  doneGate?: MockResponseGate
): void {
  const responseId = `resp_${Date.now()}`
  const output = toolCalls.map((toolCall, index) => {
    const codeTool = modelToolDefinitions(request).find(tool =>
      ['exec', 'functions__exec'].includes(tool.name)
    )
    if (
      codeTool &&
      toolCall.toolName === codeTool.name &&
      typeof toolCall.arguments.input === 'string'
    ) {
      return {
        type: 'custom_tool_call',
        call_id: `call_${Date.now()}_${index}`,
        namespace: codeTool.namespace,
        name: codeTool.name,
        input: toolCall.arguments.input,
      }
    }
    const tool = resolveResponsesTool(request, toolCall.toolName)
    return {
      type: 'function_call',
      call_id: `call_${Date.now()}_${index}`,
      name: tool.name,
      ...(tool.namespace ? { namespace: tool.namespace } : {}),
      arguments: JSON.stringify(toolCall.arguments),
    }
  })
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  writeResponsesSseEvent(res, {
    type: 'response.created',
    response: { id: responseId, object: 'response', status: 'in_progress', model, output: [] },
  })
  /** Finish tool output after the optional assistant item at output index zero. */
  const finish = async (message?: Record<string, unknown>) => {
    output.forEach((item, outputIndex) => {
      writeResponsesSseEvent(res, {
        type: 'response.output_item.done',
        output_index: outputIndex + (message ? 1 : 0),
        item,
      })
    })
    await doneGate?.wait(res)
    if (res.destroyed) return
    writeResponsesSseEvent(res, {
      type: 'response.completed',
      response: {
        id: responseId,
        object: 'response',
        status: 'completed',
        model,
        output: message ? [message, ...output] : output,
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 1,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 101,
        },
      },
    })
    res.end()
  }
  if (preamble) writePhaseChangingMessage(res, preamble, value => void finish(value))
  else void finish()
}

/**
 * Create the mock HTTP server
 */
const server = http.createServer((req, res) => {
  let scope: string
  try {
    scope = mockRequestScope(req)
  } catch {
    res.writeHead(400).end('Invalid mock request scope')
    return
  }
  const pathname = req.url?.split('?')[0]
  if (
    pathname &&
    [
      '/health',
      '/captured-requests',
      '/clear-requests',
      '/stream-rules',
      '/stream-rules/release',
      '/tool-scenarios',
    ].includes(pathname)
  ) {
    // Control requests can outlive an idle pooled socket while the browser drives a scenario.
    res.setHeader('Connection', 'close')
  }
  let body = ''

  req.setEncoding('utf8')
  req.on('data', (chunk: string) => {
    body += chunk
  })

  req.on('end', () => withMockScope(scope, handleRequest))

  async function handleRequest(): Promise<void> {
    const { capturedRequests, streamRules, responseGates, toolScenarios, servedToolRuleCounts } =
      states.current()
    const timestamp = new Date().toISOString()

    try {
      if (await handlePreviewFileSource(req, res)) return
    } catch (error) {
      console.error('Preview file source failed:', error)
      res.writeHead(500).end('Preview file source failed')
      return
    }

    // Parse request body
    const parsedBody = parseJsonBody<ModelRequest>(body)
    if (body && !parsedBody) {
      console.error(`[${timestamp}] Failed to parse request body`)
    }

    // Capture the request
    const captured: CapturedRequest = {
      timestamp,
      method: req.method || 'GET',
      url: req.url || '/',
      headers: req.headers,
      body: parsedBody,
    }
    capturedRequests.push(captured)

    // Log the request
    console.log(`\n${'='.repeat(60)}`)
    console.log(`[${timestamp}] ${req.method} ${req.url}${scope ? ` scope=${scope}` : ''}`)
    console.log(`${'='.repeat(60)}`)

    const requestText = getRequestText(parsedBody).trim()
    const contextToken = extractContextToken(requestText)
    if (requestText) {
      console.log(`Request text snippet: ${truncateForLog(requestText)}`)
    }
    if (contextToken) {
      console.log(`Context token: ${contextToken}`)
    }

    if (handleConnectorOAuthRequest(req, res, body)) {
      return
    }

    if (handleProviderMcpHttpRequest(req, res, body, PORT)) {
      return
    }

    if (handleClaudeBackgroundRequest(req, res, body)) return

    if (handleClaudeCompactionRequest(req, res, body)) return

    if (await handleEmbeddingRequest(req, res, body)) return

    try {
      if (await handleMineruRequest(req, res, body)) return
    } catch (error) {
      console.error('Failed to handle mock MinerU request:', error)
      res.writeHead(500).end('mock mineru request failed')
      return
    }

    // Check for image_url in messages
    if (parsedBody?.messages) {
      console.log(`\nMessages count: ${parsedBody.messages.length}`)

      for (let i = 0; i < parsedBody.messages.length; i++) {
        const msg = parsedBody.messages[i]
        console.log(`\nMessage ${i + 1} (role: ${msg.role}):`)

        if (msg.role === 'user') {
          const verification = verifyImageUrlInMessage(msg)
          console.log(`  Image URL Check: ${JSON.stringify(verification, null, 2)}`)

          if (verification.hasImageUrl) {
            console.log(`  ✅ IMAGE_URL FOUND! Prefix: ${verification.imageUrlPrefix}`)
          }
        }
      }
    }

    const modelEndpoint =
      req.url?.includes('/responses') ||
      req.url?.includes('/chat/completions') ||
      (req.url?.includes('/messages') && !req.url.includes('/messages/count_tokens'))
    const streamRule = modelEndpoint ? findStreamRule(parsedBody) : undefined
    const responseGate = streamRule && responseGates.get(streamRule.matchText)
    if (responseGate && !streamRule?.holdDone) {
      await responseGate.wait(res)
      if (res.destroyed) return
    }
    const toolScenario = modelEndpoint ? findToolScenario(parsedBody, req.headers) : undefined
    if (toolScenario && parsedBody) {
      toolScenario.capturedRequests.push(parsedBody)
      toolScenario.capturedHeaders.push({ ...req.headers })
    }
    let scenarioStep: ToolScenarioStep | undefined
    try {
      scenarioStep = nextScenarioStep(toolScenario, parsedBody)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`Mock tool scenario failed: ${message}`)
      writeJson(res, 500, { error: { message, type: 'tool_scenario_error' } })
      return
    }

    // Handle different endpoints
    if (req.url?.includes('/responses')) {
      if (toolScenario && scenarioStep) {
        if (scenarioStep.toolCalls?.length || scenarioStep.preamble) {
          writeResponsesToolCalls(
            res,
            parsedBody,
            resolveScenarioToolCalls(parsedBody, scenarioStep.toolCalls ?? []),
            parsedBody?.model || 'mock-codex',
            scenarioStep.preamble,
            streamRule?.holdDone ? responseGate : undefined
          )
          return
        }
      }
      const responseContent =
        scenarioStep?.responseContent ||
        streamRule?.responseContent ||
        buildContextAwareResponseContent(parsedBody)
      const model = parsedBody?.model || 'mock-codex'
      console.log(`Mock response content: ${truncateForLog(responseContent)}`)
      writeResponsesStreamingResponse(
        res,
        responseContent,
        model,
        scenarioStep?.doneDelayMs ?? streamRule?.doneDelayMs ?? 0,
        streamRule?.holdDone ? responseGate : undefined
      )
    } else if (req.url?.includes('/chat/completions')) {
      if (toolScenario && scenarioStep) {
        if (scenarioStep.toolCalls?.length) {
          if (parsedBody?.stream === true) {
            writeStreamingToolCalls(
              res,
              parsedBody,
              resolveScenarioToolCalls(parsedBody, scenarioStep.toolCalls)
            )
          } else {
            writeJsonToolCalls(
              res,
              parsedBody,
              resolveScenarioToolCalls(parsedBody, scenarioStep.toolCalls)
            )
          }
          return
        }
      }
      const finishReason = streamRule?.finishReason
      const responseContent =
        finishReason === 'MALFORMED_RESPONSE'
          ? ''
          : scenarioStep?.responseContent ||
            streamRule?.responseContent ||
            buildContextAwareResponseContent(parsedBody)
      console.log(`Mock response content: ${truncateForLog(responseContent)}`)

      // Check if streaming is requested
      const isStreaming = parsedBody?.stream === true

      if (isStreaming) {
        // Return SSE streaming response
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })

        writeStreamingResponse(
          res,
          responseContent,
          streamRule?.chunkDelayMs ?? DEFAULT_CHUNK_DELAY_MS,
          scenarioStep?.doneDelayMs ?? streamRule?.doneDelayMs ?? 0,
          streamRule?.holdDone ? responseGate : undefined,
          streamRule?.terminalError,
          finishReason
        )
      } else {
        // Return non-streaming response
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'mock-response',
            object: 'chat.completion',
            created: Date.now(),
            model: 'mock-model',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: responseContent,
                },
                finish_reason: finishReason ?? 'stop',
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
            },
          })
        )
      }
    } else if (req.url?.includes('/messages/count_tokens')) {
      writeJson(res, 200, {
        input_tokens: Math.max(1, Math.ceil(getRequestText(parsedBody).length / 4)),
      })
    } else if (req.url?.includes('/messages')) {
      if (toolScenario && scenarioStep) {
        if (scenarioStep.toolCalls?.length) {
          const model = parsedBody?.model || 'mock-claude'
          if (parsedBody?.stream === true) {
            writeAnthropicStreamingToolCalls(
              res,
              parsedBody,
              model,
              resolveScenarioToolCalls(parsedBody, scenarioStep.toolCalls)
            )
          } else {
            writeAnthropicJsonToolCalls(
              res,
              parsedBody,
              model,
              resolveScenarioToolCalls(parsedBody, scenarioStep.toolCalls)
            )
          }
          return
        }
      }
      const responseContent =
        scenarioStep?.responseContent ||
        streamRule?.responseContent ||
        buildContextAwareResponseContent(parsedBody)
      const model = parsedBody?.model || 'mock-claude'
      const isStreaming = parsedBody?.stream === true
      console.log(`Mock response content: ${truncateForLog(responseContent)}`)

      const responseTools =
        streamRule?.responseTools || (streamRule?.responseTool ? [streamRule.responseTool] : [])
      const servedToolCount = streamRule ? servedToolRuleCounts.get(streamRule.matchText) || 0 : 0
      const responseTool = responseTools[servedToolCount]
      if (isStreaming && streamRule && responseTool) {
        servedToolRuleCounts.set(streamRule.matchText, servedToolCount + 1)
        writeAnthropicToolUseResponse(res, parsedBody, responseTool, model)
      } else if (isStreaming) {
        writeAnthropicStreamingResponse(
          res,
          responseContent,
          model,
          streamRule?.chunkDelayMs ?? DEFAULT_CHUNK_DELAY_MS,
          streamRule?.doneDelayMs ?? 0,
          undefined,
          streamRule?.holdDone ? responseGate : undefined
        )
      } else {
        writeAnthropicJsonResponse(res, responseContent, model)
      }
    } else if (
      req.method === 'POST' &&
      req.url === '/v1/images/generations' &&
      parsedBody?.model === 'gpt-image-test'
    ) {
      if (parseJsonBody<{ size?: string }>(body)?.size !== '1536x1024') {
        writeJson(res, 400, { error: { message: 'Expected the requested image size' } })
        return
      }
      writeJson(res, 200, {
        data: [
          {
            b64_json:
              'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGP4z8CAB+GTG8HSALfKY52fTcuYAAAAAElFTkSuQmCC',
          },
        ],
      })
    } else if (
      req.method === 'POST' &&
      req.url === '/contents/generations/tasks' &&
      parsedBody?.model === 'doubao-seedance-test'
    ) {
      writeJson(res, 400, { error: { message: 'Mock Seedance rejected the video request' } })
    } else if (
      req.method === 'POST' &&
      req.url === '/contents/generations/tasks' &&
      parsedBody?.model?.startsWith('doubao-seedance-pipeline-')
    ) {
      const id = `${parsedBody.model}-${crypto.randomUUID()}`
      states.current().videoPollCounts.set(id, 0)
      writeJson(res, 200, { id })
    } else if (
      req.method === 'GET' &&
      req.url?.startsWith('/contents/generations/tasks/doubao-seedance-pipeline-')
    ) {
      const id = req.url.slice('/contents/generations/tasks/'.length)
      const polls = states.current().videoPollCounts
      const count = polls.get(id)
      if (count === undefined) {
        writeJson(res, 404, { error: { message: 'Mock Seedance task not found' } })
      } else if (count === 0) {
        polls.set(id, 1)
        writeJson(res, 200, { id, status: 'running', progress: 50 })
      } else {
        const base = `http://${req.headers.host}`
        const artifactBase = scope ? scopedMockUrl(base, scope) : base
        writeJson(res, 200, {
          id,
          status: 'succeeded',
          content: { video_url: `${artifactBase}/seedance-output/${id}.mp4` },
          duration: 1,
        })
      }
    } else if (req.method === 'GET' && req.url?.startsWith('/seedance-output/')) {
      const id = req.url.slice('/seedance-output/'.length, -'.mp4'.length)
      if (!states.current().videoPollCounts.has(id)) {
        writeJson(res, 404, { error: { message: 'Mock Seedance video not found' } })
      } else {
        // The scenario checks byte-for-byte storage, so an MP4 file-type box suffices.
        res.writeHead(200, { 'Content-Type': 'video/mp4' })
        res.end(Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'))
      }
    } else if (req.url === '/captured-requests') {
      // Endpoint to retrieve captured requests
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(capturedRequests, null, 2))
    } else if (req.url === '/clear-requests') {
      // Endpoint to clear captured requests
      capturedRequests.length = 0
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: 'Requests cleared' }))
    } else if (req.url === '/stream-rules/release' && req.method === 'POST') {
      const matchText = parseJsonBody<{ matchText: string }>(body)?.matchText
      const gate = matchText && responseGates.get(matchText)
      if (!gate) {
        writeJson(res, 404, { error: 'Held stream rule not found' })
        return
      }
      writeJson(res, 200, { released: gate.release() })
    } else if (req.url === '/stream-rules' && req.method === 'GET') {
      writeJson(
        res,
        200,
        streamRules.map(rule => ({
          ...rule,
          pendingResponses: responseGates.get(rule.matchText)?.pendingResponses ?? 0,
        }))
      )
    } else if (req.url === '/stream-rules' && req.method === 'POST') {
      const streamRule = parseJsonBody<StreamRule>(body)
      if (
        !streamRule?.matchText ||
        (!streamRule.responseContent &&
          !streamRule.responseTool &&
          !streamRule.responseTools?.length &&
          !streamRule.finishReason)
      ) {
        writeJson(res, 400, {
          error:
            'matchText and a responseContent, responseTool, responseTools, or finishReason are required',
        })
        return
      }

      const existingIndex = streamRules.findIndex(rule => rule.matchText === streamRule.matchText)
      responseGates.get(streamRule.matchText)?.release()
      responseGates.delete(streamRule.matchText)
      if (streamRule.holdResponse || streamRule.holdDone) {
        responseGates.set(streamRule.matchText, new MockResponseGate())
      }
      servedToolRuleCounts.delete(streamRule.matchText)
      if (existingIndex >= 0) {
        streamRules[existingIndex] = streamRule
      } else {
        streamRules.push(streamRule)
      }

      writeJson(res, 200, { message: 'Stream rule saved', rule: streamRule })
    } else if (req.url?.startsWith('/stream-rules') && req.method === 'DELETE') {
      const url = new URL(req.url, `http://localhost:${PORT}`)
      const matchText = url.searchParams.get('matchText')

      if (matchText) {
        responseGates.get(matchText)?.release()
        responseGates.delete(matchText)
        const ruleIndex = streamRules.findIndex(rule => rule.matchText === matchText)
        if (ruleIndex >= 0) {
          streamRules.splice(ruleIndex, 1)
        }
        servedToolRuleCounts.delete(matchText)
      } else {
        for (const gate of responseGates.values()) gate.release()
        responseGates.clear()
        streamRules.length = 0
        servedToolRuleCounts.clear()
      }

      writeJson(res, 200, { message: 'Stream rules cleared', remainingCount: streamRules.length })
    } else if (req.url?.startsWith('/tool-scenarios') && req.method === 'GET') {
      const url = new URL(req.url, `http://localhost:${PORT}`)
      const matchText = url.searchParams.get('matchText')
      const scenario = toolScenarios.find(item => item.matchText === matchText)
      if (!scenario) {
        writeJson(res, 404, { error: 'Tool scenario not found' })
        return
      }
      writeJson(res, 200, scenario)
    } else if (req.url === '/tool-scenarios' && req.method === 'POST') {
      const scenario =
        parseJsonBody<Omit<ToolScenario, 'nextStep' | 'capturedRequests' | 'capturedHeaders'>>(body)
      if (!scenario?.matchText || !scenario.steps?.length) {
        writeJson(res, 400, { error: 'matchText and non-empty steps are required' })
        return
      }
      const configuredScenario: ToolScenario = {
        ...scenario,
        nextStep: 0,
        capturedRequests: [],
        capturedHeaders: [],
      }
      const existingIndex = toolScenarios.findIndex(
        item =>
          item.matchText === scenario.matchText &&
          headerMatchersEqual(item.matchHeaders, scenario.matchHeaders)
      )
      if (existingIndex >= 0) {
        toolScenarios[existingIndex] = configuredScenario
      } else {
        toolScenarios.push(configuredScenario)
      }
      writeJson(res, 200, { message: 'Tool scenario saved', scenario: configuredScenario })
    } else if (req.url?.startsWith('/tool-scenarios') && req.method === 'DELETE') {
      const url = new URL(req.url, `http://localhost:${PORT}`)
      const matchText = url.searchParams.get('matchText')

      if (matchText) {
        for (let index = toolScenarios.length - 1; index >= 0; index -= 1) {
          if (toolScenarios[index].matchText === matchText) {
            toolScenarios.splice(index, 1)
          }
        }
      } else {
        toolScenarios.length = 0
      }

      writeJson(res, 200, {
        message: 'Tool scenarios cleared',
        remainingCount: toolScenarios.length,
      })
    } else if (req.url === '/health') {
      // Health check endpoint
      writeJson(res, 200, {
        status: 'ok',
        capturedCount: capturedRequests.length,
        streamRuleCount: streamRules.length,
        toolScenarioCount: toolScenarios.length,
        mcpToolCallCount: providerMcpToolCallCount(),
      })
    } else {
      // Default response
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
    }
  }
})

startMockServer(server, PORT)

export { server, verifyImageUrlInMessage }
