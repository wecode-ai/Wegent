import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { verifyLocalIssueDispatch } from '../modules/local-issue-dispatch.mjs'
import { personalNativeMatrix } from '../modules/personal-native-matrix.mjs'
import { readRequestBody } from '../modules/response-protocol.mjs'
import { CLAUDE_BINARY, writeText, writeToolCall } from './claude-runtime.scenario.mjs'

const ISSUE_PROMPT = 'Verify the local Claude Code collaboration execution.'
const ISSUE_REPLY = 'Claude Code completed the assigned issue.'

export async function createDesktopScenario({ captureScreenshot, resultDir, uiTimeoutMs }) {
  const withoutCodex = process.env.WEWORK_E2E_WITHOUT_CODEX === '1'
  const matrix = personalNativeMatrix({
    captureScreenshot,
    resultDir,
    uiTimeoutMs,
    writeText,
    writeToolCall,
    withoutCodex,
  })
  let cloud
  let active = false
  let issueModelCalls = 0
  return {
    requiresCloudEnvironment: true,
    supportsWithoutCodex: withoutCodex,
    requiresNativeCloudAuthorization: true,
    claudeBinary: CLAUDE_BINARY,
    appEnvironment: { CLAUDE_BINARY_PATH: CLAUDE_BINARY },
    setCloudEnvironment(value) {
      cloud = value
    },
    async handleHttp(request, response, url) {
      if (
        !active ||
        request.method !== 'POST' ||
        !['/v1/responses', '/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(request)
      if (withoutCodex && JSON.stringify(body.input ?? []).includes(ISSUE_PROMPT)) {
        issueModelCalls++
        writeText(response, 'claude-issue-result', ISSUE_REPLY)
        return true
      }
      if (!matrix.handleModel(body, response, request.headers))
        writeText(response, 'personal-auxiliary-' + Date.now(), '')
      return true
    },
    async verify(control) {
      await control.command('setLocalHarnessExecutablePaths', 'body', {
        value: JSON.stringify({ claude_code: CLAUDE_BINARY }),
      })
      active = true
      const model = await matrix.verify(control, cloud)
      if (!withoutCodex) return
      const result = await verifyLocalIssueDispatch(control, {
        selection: {
          runtime: 'claude_code',
          runtimeLabel: 'Claude Code',
          modelKey: [
            'claude_code',
            'cloud',
            model.type,
            model.namespace,
            model.resourceUserId,
            model.name,
          ],
        },
        timeoutMs: uiTimeoutMs,
        capture: filename => captureScreenshot(control, filename),
        projectName: 'Claude Code issue dispatch',
        agentName: 'Claude Code workspace agent',
        issuePrompt: ISSUE_PROMPT,
        issueReply: ISSUE_REPLY,
        modelScreenshot: 'claude-issue-model.png',
        replyScreenshot: 'claude-issue-reply.png',
        verifyModel: selection => assert.equal(selection?.modelName, model.name),
      })
      assert.ok(issueModelCalls > 0, 'The issue must call the Claude model service')
      await writeFile(
        join(resultDir, 'claude-issue-dispatch.json'),
        JSON.stringify({ ...result, issueModelCalls }, null, 2)
      )
    },
  }
}
