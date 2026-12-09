import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { startEmptyCommandHttpMcp } from '../modules/empty-command-http-mcp.mjs'
import { createModelUsageReader } from '../modules/model-compatibility-usage.mjs'
import { ACTIVE_COMPOSER_SELECTOR, IMAGE_ARTIFACT_BASE64 } from '../modules/shared.mjs'
import { waitForTranscriptState } from '../modules/transcript-restoration.mjs'
import { waitForValue } from '../modules/wait.mjs'

const SKILL = 'compatibility-probe'
const COMPACTION = '[data-testid="context-compaction-indicator"]'

// These bounds include the runtime instructions and tool catalog. The larger tool
// allowance covers successive upstream requests in a single tool-using turn.
const TEXT_TURN_BUDGET = 32_000
const TOOL_TURN_BUDGET = 80_000

export function createLiveModelCompatibility({
  codexHome,
  resultDir,
  workspacePath,
  uiTimeoutMs,
  code,
}) {
  const readUsage = createModelUsageReader(codexHome, code, uiTimeoutMs)
  const report = []
  const skillCode = `SKILL-${code}`
  const editedFile = join(workspacePath, 'compatibility.txt')
  const reportPath = join(resultDir, 'model-compatibility-checks.json')
  let mcp

  async function check(name, run) {
    const row = { check: name, status: 'failed' }
    report.push(row)
    try {
      await run(row)
      row.status = row.failure ? 'failed' : 'passed'
    } catch (error) {
      row.failure = error.message
      throw error
    } finally {
      await writeFile(reportPath, JSON.stringify(report), { mode: 0o600 })
    }
  }

  async function recordUsage(row, budget) {
    row.usage = await readUsage()
    row.tokenBudget = budget
    if (row.usage.total_tokens > budget) {
      row.failure = `Turn used ${row.usage.total_tokens} tokens (budget ${budget})`
    }
  }

  async function verifyTurn(row, send, prompt, expected, budget, attach) {
    const result = await send(prompt, expected, attach)
    await recordUsage(row, budget)
    const matches =
      expected instanceof RegExp ? expected.test(result.reply) : result.reply.includes(expected)
    if (!matches) row.failure ??= 'The completed reply did not match the test fixture'
    return result
  }

  return {
    async prepareApp() {
      mcp = await startEmptyCommandHttpMcp(join(resultDir, 'mcp-receipt.json'), {
        recordReceipts: true,
      })
      const skill = join(workspacePath, '.agents', 'skills', SKILL, 'SKILL.md')
      await mkdir(dirname(skill), { recursive: true })
      await mkdir(codexHome, { recursive: true })
      await Promise.all([
        writeFile(
          skill,
          `---\nname: ${SKILL}\ndescription: Verify that the compatibility skill loads.\n---\nReturn exactly ${skillCode}.\n`
        ),
        writeFile(editedFile, 'Before\n'),
        writeFile(
          join(codexHome, 'config.toml'),
          [
            '[mcp_servers.compatibility]',
            `url = ${JSON.stringify(mcp.config.url)}`,
            'default_tools_approval_mode = "approve"',
            'http_headers = { "X-Test-Token" = "synthetic-mcp-secret-1" }',
            '',
          ].join('\n'),
          { flag: 'wx' }
        ),
      ])
    },
    cleanup: () => mcp?.close(),
    assertPassed() {
      const failed = report.filter(row => row.status !== 'passed')
      assert.equal(failed.length, 0, failed.map(row => `${row.check}: ${row.failure}`).join('\n'))
    },
    async verifyConversation(send, firstPrompt, initial, followupPrompt, continuation) {
      let first
      let followupTokens
      await check('conversation', async row => {
        first = await verifyTurn(row, send, firstPrompt, initial, TEXT_TURN_BUDGET)
      })
      await check('follow-up', async row => {
        const second = await verifyTurn(row, send, followupPrompt, continuation, TEXT_TURN_BUDGET)
        assert.equal(second.taskId, first.taskId)
        followupTokens = row.usage.input_tokens
      })
      await check('repeat-follow-up', async row => {
        const prefix = 'REPEAT-'
        await verifyTurn(
          row,
          send,
          'Reply again with the original test code, this time prefixed with REPEAT-.',
          prefix + code,
          TEXT_TURN_BUDGET
        )
        // Deferred runtime instructions can arrive on either continuation.
        // The absolute budget applies even when the comparison inputs differ.
        const inputCeiling = followupTokens + Math.max(2_000, Math.ceil(followupTokens * 0.25))
        if (!row.usage.developerContextChanged && row.usage.input_tokens > inputCeiling) {
          row.failure ??= `Repeated follow-up used ${row.usage.input_tokens} input tokens (budget ${inputCeiling})`
        }
      })
    },
    async verifyProtocols(control, send, timeoutMs) {
      const turn = (name, prompt, expected, budget = TEXT_TURN_BUDGET, verify) =>
        check(name, async row => {
          const result = await verifyTurn(row, send, prompt, expected, budget)
          await verify?.(result).catch(error => {
            row.failure ??= error.message
          })
        })

      await turn(
        'mcp',
        'Call mcp__compatibility__probe_environment once with no arguments. Discover only this tool if needed. Reply with its full MCP_RECEIPT line.',
        'MCP_RECEIPT:',
        TOOL_TURN_BUDGET,
        async ({ reply }) => {
          assert.equal(mcp.receipts.length, 1, 'The MCP tool must be called exactly once')
          assert.ok(
            reply.includes(`MCP_RECEIPT:${mcp.receipts[0].receipt}`),
            'The reply must contain the tool receipt'
          )
        }
      )
      await turn('skill', `Use $${SKILL} and follow its instructions.`, skillCode, TOOL_TURN_BUDGET)
      const editCode = `EDIT-${code}`
      await turn(
        'edit-file',
        `Use apply_patch to replace the single line Before in compatibility.txt with ${editCode}, preserving the trailing newline. Pass the patch directly as a string, not a JSON object. Start with *** Begin Patch, use *** Update File: compatibility.txt and an @@ hunk, and end with *** End Patch. Once the patch succeeds, reply with ${editCode}. The test will verify the file contents, so do not read the file again.`,
        editCode,
        TOOL_TURN_BUDGET,
        async () => {
          assert.equal(await readFile(editedFile, 'utf8'), `${editCode}\n`)
        }
      )
      await check('compaction', async row => {
        await control.command('clickWhenEnabled', '[data-testid="context-usage-button"]')
        await control.command('clickWhenEnabled', '[data-testid="confirm-compact-context-button"]')
        await waitForValue(
          async () => control.command('getText', COMPACTION),
          text => /上下文已自动压缩|Context compacted/.test(text),
          'The runtime did not finish context compaction',
          timeoutMs
        )
        await waitForTranscriptState(
          control,
          snapshot => !snapshot.pane?.status?.isBusy,
          'Compaction did not settle',
          timeoutMs
        )
        await recordUsage(row, TOOL_TURN_BUDGET)
      })
      await turn(
        'after-compaction',
        'Recall the original test code from the start of this conversation. Return it prefixed with RESTORED-.',
        `RESTORED-${code}`
      )
      await check('image', async row => {
        await verifyTurn(
          row,
          send,
          'What is the dominant color of the attached image? Reply as COLOR: followed by the lowercase English color name.',
          /\bCOLOR:\s*red\b/i,
          TEXT_TURN_BUDGET,
          () =>
            control.command('pasteFile', ACTIVE_COMPOSER_SELECTOR, {
              filename: 'color.png',
              mimeType: 'image/png',
              value: IMAGE_ARTIFACT_BASE64,
            })
        )
      })
    },
  }
}
