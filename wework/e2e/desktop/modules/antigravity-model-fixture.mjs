import { serveBrowserFixture } from './desktop-tool-checks.mjs'
import { join } from 'node:path'
import { workspaceEdits, reportName } from './workspace-edit.mjs'
import assert from 'node:assert/strict'
import { readRequestBody, REPLY_PREDICTION_PROMPT } from './response-protocol.mjs'

export const ANTIGRAVITY_MODEL = 'wework-antigravity'
export const ANTIGRAVITY_SECOND_MODEL = 'wework-antigravity-secondary'
export const ANTIGRAVITY_MODELS = [ANTIGRAVITY_MODEL, ANTIGRAVITY_SECOND_MODEL]
export const ANTIGRAVITY_REPLY_PREDICTION_SUGGESTION = '继续验证 Antigravity 回复建议'
export const CATALOG_MODELS = {
  local: { name: 'agy-local-e2e', label: 'Antigravity local catalog E2E', alias: 'agy-local-chat' },
  cloud: { name: 'agy-cloud-e2e', label: 'Antigravity cloud catalog E2E', alias: 'agy-cloud-chat' },
}
export const catalogModelPath = source => '/antigravity-model/catalog-' + source
export const catalogModelKey = source => 'antigravity-fixture-' + source
export const ANTIGRAVITY_UPSTREAM_PATH = '/antigravity-model/v1/chat/completions'

function promptText(message) {
  if (typeof message.content === 'string') return message.content
  return (message.content ?? []).map(part => part.text ?? '').join('\n')
}

function shellCall(tools, command, bypassSandbox = false, id = 'call_wework_shell') {
  const shell = tools.find(({ function: tool }) => tool?.name === 'run_command')?.function
  assert.ok(shell?.parameters?.properties?.CommandLine, 'Antigravity must advertise run_command')
  if (bypassSandbox) {
    assert.ok(
      shell?.parameters?.properties?.BypassSandbox,
      'Antigravity auto mode must advertise run_command.BypassSandbox'
    )
  }
  return {
    index: 0,
    id,
    type: 'function',
    function: {
      name: shell.name,
      arguments: JSON.stringify({
        CommandLine: command,
        ...(bypassSandbox ? { BypassSandbox: true } : {}),
        toolSummary: 'Write test file',
        WaitMsBeforeAsync: 5000,
      }),
    },
  }
}

function writeTool(response, body, id, name, args) {
  const call = {
    index: 0,
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  }
  writeCompletion(response, body, { tool_calls: [call] }, 'tool_calls')
}

export function writeCompletion(response, body, delta, reason) {
  const identity = {
    id: 'chatcmpl-wework-antigravity',
    created: 1,
    model: body.model,
  }
  if (!body.stream) {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        ...identity,
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', ...delta }, finish_reason: reason }],
      })
    )
    return
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const chunk = (delta, finish_reason) =>
    'data: ' +
    JSON.stringify({
      ...identity,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }],
    }) +
    '\n\n'
  response.end(
    chunk({ role: 'assistant', ...delta }, null) + chunk({}, reason) + 'data: [DONE]\n\n'
  )
}

export function createAntigravityModelFixture(workspacePath, toolChecks, scopedEvents, subagents) {
  let desktopUrl
  const requests = []
  const models = new Set()
  const toolResults = new Set()
  const reviewDecisions = new Set()
  const swarmPrompts = new Set()
  const goalPrompts = new Set()
  const planPrompts = new Set()
  let shellCallCount = 0
  let lastBypassCommandRisky = false
  return {
    requests,
    set desktopUrl(url) {
      desktopUrl = url
    },
    receivedModel: (marker, model) => models.has(`${marker}:${model}`),
    receivedShellResult: marker => toolResults.has(marker),
    receivedReviewDecision: decision => reviewDecisions.has(decision),
    receivedSwarmPrompt: marker => swarmPrompts.has(marker),
    receivedGoalPrompt: marker => goalPrompts.has(marker),
    receivedPlanPrompt: marker => planPrompts.has(marker),
    async handleHttp(request, response, url) {
      if (serveBrowserFixture(request, response, url)) return true
      if (request.method !== 'POST') return false
      const source = Object.keys(CATALOG_MODELS).find(source => {
        const suffix = source === 'cloud' ? '/chat/completions' : ''
        return url.pathname === catalogModelPath(source) + suffix
      })
      if (!source && url.pathname !== ANTIGRAVITY_UPSTREAM_PATH) return false
      const body = await readRequestBody(request)
      if (source) {
        assert.equal(body.model, CATALOG_MODELS[source].alias)
        assert.ok(
          request.headers.authorization === 'Bearer ' + catalogModelKey(source),
          'Expected the configured Chat Completions credential'
        )
      } else {
        assert.ok(
          ANTIGRAVITY_MODELS.includes(body.model),
          'Unexpected Antigravity upstream model ID'
        )
      }
      const messages = body.messages ?? []
      const lastAssistantIndex = messages.findLastIndex(message => message.role === 'assistant')
      const isPredictionPrompt = messages
        .slice(lastAssistantIndex + 1)
        .some(
          message =>
            message.role === 'user' && promptText(message).includes(REPLY_PREDICTION_PROMPT)
        )
      if (isPredictionPrompt) {
        const hasResumedReply = messages.some(
          message =>
            message.role === 'assistant' && /ANTIGRAVITY_RESUME_[a-f0-9]+/.test(promptText(message))
        )
        const content = hasResumedReply
          ? `\`\`\`json\n${JSON.stringify({ suggestion: ANTIGRAVITY_REPLY_PREDICTION_SUGGESTION })}\n\`\`\``
          : JSON.stringify({ suggestion: null })
        writeCompletion(response, body, { content }, 'stop')
        return true
      }
      if (body.tools?.some(tool => tool.function?.name === 'submit_verdict')) {
        const risky = lastBypassCommandRisky
        reviewDecisions.add(risky ? 'escalate' : 'approve')
        writeTool(response, body, 'call_wework_review_verdict', 'submit_verdict', {
          reversible: !risky,
          reason: risky ? 'E2E risky bypass check' : 'E2E safe bypass check',
        })
        return true
      }
      if (scopedEvents?.handle(body, response, writeCompletion)) return true
      if (await subagents?.handle(body, response, writeCompletion)) return true
      // Antigravity appends its own user-role instructions after a resumed prompt.
      const commandPattern =
        /printf '%s' '(?:ACP-STOP|ANTIGRAVITY_(?:SEQUENCE_FIRST|AUTOMATIC|AI_SAFE|AI_RISKY|AI_BYPASS_OK)_[a-f0-9]+)' > 'antigravity-(?:stop|sequence|automatic|ai-safe|ai-risky|ai-bypass)-[a-f0-9]+\.txt'/
      const markerPattern =
        /ANTIGRAVITY_(?:SWARM|GOAL|PLAN|INTERRUPTED|RESUME|SIDE_CHAT|SEQUENCE_FIRST|SEQUENCE_SECOND|AUTOMATIC|AI_SAFE|AI_RISKY|AI_BYPASS_OK|ASSISTANT|ISSUE|ISSUE_TASK|ISSUE_TASK_FOLLOWUP|HUMAN_ISSUE|HUMAN_ISSUE_FOLLOWUP|CATALOG|RECOVERY)_[a-f0-9]+/
      const userIndex = messages.findLastIndex(message => {
        if (message.role !== 'user') return false
        const text = promptText(message)
        return (
          toolChecks.some(check => text.includes(check.prompt)) ||
          workspaceEdits.some(edit => text.includes(edit.prompt)) ||
          markerPattern.test(text) ||
          commandPattern.test(text)
        )
      })
      const prompt = userIndex < 0 ? '' : promptText(messages[userIndex])
      const command = prompt.match(commandPattern)?.[0]
      const marker = prompt.match(markerPattern)?.[0]
      if (marker?.startsWith('ANTIGRAVITY_SWARM_')) {
        const hasSwarmInvocation =
          /(?:^|<USER_REQUEST>\s*)\/swarm(?:\s|$)/i.test(prompt.trimStart()) ||
          /\/swarm is a \[Slash Command\]/i.test(prompt)
        assert.ok(hasSwarmInvocation, 'Antigravity did not receive the /swarm invocation')
        swarmPrompts.add(marker)
      }
      if (marker?.startsWith('ANTIGRAVITY_GOAL_')) {
        const hasGoalInvocation =
          /(?:^|<USER_REQUEST>\s*)\/goal(?:\s|$)/i.test(prompt.trimStart()) ||
          /\/goal is a \[Slash Command\]/i.test(prompt)
        assert.ok(hasGoalInvocation, 'Antigravity did not receive the /goal invocation')
        goalPrompts.add(marker)
      }
      if (marker?.startsWith('ANTIGRAVITY_PLAN_')) {
        const hasPlanInvocation =
          /(?:^|<USER_REQUEST>\s*)\/plan(?:\s|$)/i.test(prompt.trimStart()) ||
          prompt.includes('<PLAN>')
        assert.ok(hasPlanInvocation, 'Antigravity did not receive the native plan mode prompt')
        planPrompts.add(marker)
      }
      if (marker?.startsWith('ANTIGRAVITY_SIDE_CHAT_')) {
        const parentReply = marker.replace('SIDE_CHAT', 'RESUME')
        assert.ok(
          messages.some(
            message => message.role === 'assistant' && promptText(message).includes(parentReply)
          ),
          'The Antigravity side session did not inherit the main conversation reply'
        )
        assert.ok(prompt.includes('Side conversation boundary.'))
      }
      const toolResult = messages.slice(userIndex + 1).find(message => message.role === 'tool')
      const check = toolChecks.find(item => prompt.includes(item.prompt))
      const edit = workspaceEdits.find(item => prompt.includes(item.prompt))
      requests.push({
        model: body.model,
        marker,
        command,
        scenario: check?.id ?? edit?.scenario,
        toolResult: toolResult?.tool_call_id,
      })
      if (check && body.tools?.length) {
        if (toolResult) {
          assert.equal(toolResult.tool_call_id, check.id)
          check.verify(promptText(toolResult))
          writeCompletion(response, body, { content: check.completion }, 'stop')
        } else {
          const name = check.server ? 'call_mcp_tool' : check.tool
          assert.ok(
            body.tools.some(tool => tool.function?.name === name),
            name
          )
          const args = check.args(desktopUrl)
          writeTool(
            response,
            body,
            check.id,
            name,
            check.server
              ? { ServerName: check.server, ToolName: check.tool, Arguments: args }
              : args
          )
        }
        return true
      }
      if (edit && body.tools?.length) {
        if (toolResult) {
          assert.equal(toolResult.tool_call_id, edit.scenario)
          writeCompletion(response, body, { content: edit.completion }, 'stop')
        } else {
          const name = edit.previous ? 'edit_file' : 'write_file'
          assert.ok(
            body.tools.some(tool => tool.function?.name === name),
            name
          )
          const Path = join(workspacePath, reportName)
          const args = edit.previous
            ? { Path, Target: edit.previous, Replacement: edit.content }
            : { Path, Content: edit.content }
          writeTool(response, body, edit.scenario, name, args)
        }
        return true
      }
      if (marker) {
        models.add(`${marker}:${body.model}`)
        if (toolResult?.tool_call_id?.startsWith('call_wework_shell')) toolResults.add(marker)
      }
      if (command && !toolResult && body.tools?.length) {
        const riskyBypass = Boolean(marker?.startsWith('ANTIGRAVITY_AI_RISKY_'))
        const bypassSandbox =
          riskyBypass || Boolean(marker?.startsWith('ANTIGRAVITY_AI_BYPASS_OK_'))
        if (bypassSandbox) lastBypassCommandRisky = riskyBypass
        writeCompletion(
          response,
          body,
          {
            tool_calls: [
              shellCall(
                body.tools,
                command,
                bypassSandbox,
                `call_wework_shell_${++shellCallCount}`
              ),
            ],
          },
          'tool_calls'
        )
      } else {
        // Native discovery and other short probes have no scenario marker.
        const goalCompletionTag = marker?.startsWith('ANTIGRAVITY_GOAL_')
          ? prompt.match(/Once complete, include (<!--[^>]+-->)/)?.[1]
          : undefined
        const content = marker?.startsWith('ANTIGRAVITY_INTERRUPTED_')
          ? marker + '\n⚠ NOT_FOUND (code 404): Requested entity was not found.'
          : goalCompletionTag
            ? `${marker}\n${goalCompletionTag}`
            : (marker ?? 'Antigravity model ready.')
        writeCompletion(response, body, { content }, 'stop')
      }
      return true
    },
  }
}
