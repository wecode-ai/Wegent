import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, posix, win32 } from 'node:path'
import { createZipFixture } from './zip-fixtures.mjs'
import { startEmptyCommandHttpMcp } from './empty-command-http-mcp.mjs'
import {
  createSse,
  mcpToolRequestEvents,
  responseCompleted,
  responseCreated,
  selectTool,
  selectedToolCall,
  toolOutputText,
} from './response-protocol.mjs'

export async function installPersonalBotCapability(cloud, resultDir, slot, probe) {
  const name = 'personal-bot-' + slot
  const marker = randomUUID()
  const archive = join(resultDir, name + '.zip')
  await createZipFixture(archive, {
    [name + '/SKILL.md']:
      `---\nname: ${name}\ndescription: Review the ${name} delivery\n---\n${marker}\n`,
  })
  const form = new FormData()
  form.set('file', new Blob([await readFile(archive)]), name + '.zip')
  form.set('name', name)
  form.set('namespace', 'default')
  const uploaded = await fetch(cloud.backendUrl + '/api/v1/kinds/skills/upload', {
    method: 'POST',
    body: form,
    headers: { Authorization: 'Bearer ' + cloud.authToken },
  })
  assert.ok(uploaded.ok, await uploaded.clone().text())
  const skill = await uploaded.json()
  const token = 'synthetic-mcp-secret-' + slot
  return {
    name,
    marker,
    token,
    grants: {
      skills: [name],
      skill_refs: {
        [name]: {
          skill_id: Number(skill.metadata.labels.id),
          namespace: 'default',
          is_public: false,
        },
      },
      mcp_servers: {
        personalprobe: { type: 'http', url: probe.config.url, headers: { 'X-Test-Token': token } },
      },
    },
  }
}

export function startPersonalBotProbe(resultDir) {
  return startEmptyCommandHttpMcp(join(resultDir, 'personal-mcp-probe.json'), {
    recordReceipts: true,
  })
}

export function checkPersonalBotTurn({ cell, reviewer, body, headers, response, writeToolCall }) {
  const botId = cell.boundBots[reviewer ? 1 : 0].id
  const capability =
    cell.capabilities[reviewer && (cell.mode === 'pipeline' || cell.shared) ? 1 : 0]
  const key = cell.id + '-bot-' + botId
  if (cell.observed[botId]) return false
  const send = events => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(createSse([responseCreated(key), ...events, responseCompleted(key)]))
  }
  const skillCall = key + '-read'
  const skillOutput = toolOutputText(body, skillCall)
  if (!skillOutput) {
    const input = JSON.stringify([body.instructions, body.input])
    assert.ok(input.includes(capability.name), 'Selected Bot skill must be discoverable')
    const other = cell.capabilities.find(item => item !== capability)
    const windows = cell.runtime === 'codex' && process.platform === 'win32'
    const paths = windows ? win32 : posix
    const quote = value => "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'"
    let file
    let sibling
    if (cell.runtime === 'claude_code') {
      file = '"$CLAUDE_CONFIG_DIR/skills/' + capability.name + '/SKILL.md"'
      sibling = '"$CLAUDE_CONFIG_DIR/skills/' + other.name + '/SKILL.md"'
    } else {
      const catalog = body.input
        .flatMap(message => message.content ?? [])
        .map(item => item.text)
        .join('\n')
      const configured = [body.instructions, catalog]
        .join('\n')
        .match(
          new RegExp(
            'For the configured Skill ' + capability.name + ', read and follow ("[^"\\n]+")'
          )
        )?.[1]
      const entry = configured
        ? JSON.parse(configured)
        : catalog.match(
            new RegExp('\\(file: ([^\\n)]+/' + capability.name + '/SKILL\\.md)\\)')
          )?.[1]
      assert.ok(entry, 'Codex did not receive the native skill path for ' + capability.name)
      let path = entry
      if (!paths.isAbsolute(entry)) {
        const [rootAlias, ...segments] = entry.split('/')
        const root = catalog.match(new RegExp('^- `' + rootAlias + '` = `([^`]+)`$', 'm'))?.[1]
        assert.ok(root, 'Codex did not receive the skill root for ' + rootAlias)
        path = paths.join(root, ...segments)
      }
      file = quote(path)
      sibling = quote(paths.join(paths.dirname(paths.dirname(path)), other.name, 'SKILL.md'))
    }
    const command = windows
      ? `if (Test-Path -LiteralPath ${sibling}) { throw 'Unexpected sibling Skill' }; Get-Content -Raw -LiteralPath ${file}`
      : 'test ! -e ' + sibling + ' && cat ' + file
    if (cell.runtime === 'claude_code')
      writeToolCall(response, skillCall, skillCall, 'Bash', {
        command,
        description: 'Read the assigned Bot skill',
      })
    else send(selectedToolCall(skillCall, selectTool(body, 'exec_command', { cmd: command })))
    return true
  }
  assert.ok(skillOutput.includes(capability.marker), 'Bot read an unexpected skill body')
  const callId = key + '-probe'
  const output = toolOutputText(body, callId)
  if (!output) {
    const server = cell.shared && reviewer ? 'personalprobe_review' : 'personalprobe'
    const tool = 'mcp__' + server + '__probe_environment'
    const search = key + '-search'
    if (cell.runtime === 'claude_code') {
      if (!body.tools?.some(entry => entry.name === tool) && !toolOutputText(body, search)) {
        writeToolCall(response, search, search, 'ToolSearch', { query: 'select:' + tool })
      } else writeToolCall(response, callId, callId, tool, {})
    } else
      send(
        mcpToolRequestEvents(body, {
          toolName: 'probe_environment',
          directToolName: tool,
          argumentsValue: {},
          searchCallId: search,
          toolCallId: callId,
        }).events
      )
    return true
  }
  assert.ok(output.includes('MCP_CONTEXT:' + capability.token), 'MCP call used another Bot grant')
  const receipt = output.match(/MCP_RECEIPT:([0-9a-f-]{36})/)?.[1]
  assert.ok(receipt, 'MCP call must return its server-generated receipt')
  assert.ok(
    cell.probe.receipts.some(row => row.token === capability.token && row.receipt === receipt)
  )
  cell.observed[botId] = {
    threadId: headers?.['thread-id'],
    parentThreadId: headers?.['x-codex-parent-thread-id'],
    sessionId: headers?.['session-id'],
    nativeSubagent: headers?.['x-openai-subagent'],
    receipt,
    botId,
    skill: capability.name,
    skillCall,
    skillMarker: capability.marker,
    mcpCall: callId,
    mcpContext: capability.token,
  }
  return false
}
