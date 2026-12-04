import { seedStandInRoleFixture } from '../modules/stand-in-role-fixture.mjs'
import {
  openStandInSettings,
  openStandInActivity,
} from '../modules/stand-in-profile-navigation.mjs'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import {
  openProjectStandIn,
  discardStandInDraft,
  editProjectSource,
} from '../modules/stand-in-flows.mjs'
import assert from 'node:assert/strict'
import { openCollaborationIssueCreation } from '../modules/collaboration-personal-home.mjs'
import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { verifyStandInInstantReturn } from '../modules/stand-in-instant-open.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { accountCommandResult } from '../modules/account-auth-command.mjs'
import { shellCommandPollResponse } from '../modules/shell-command-response.mjs'
import {
  createLocalCollaborationProject,
  waitForTestIdByText,
} from '../modules/workspace-flows.mjs'
import {
  assistantMessage,
  createSse,
  functionCall,
  isReplyPredictionRequest,
  requestContainsToolOutput,
  selectShellToolCommand,
  mcpToolRequestEvents,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const PROJECT = `助理工作区-${process.pid}`
const SOURCE = `助理代码-${process.pid}`
const MARKER = `STAND_IN_WORKSPACE_${process.pid}`
const USER_ID = 9001
const hasOsSandbox = process.platform !== 'win32'
const outsideWriteMarker = hasOsSandbox
  ? 'SOURCE_OUTSIDE_WRITE_BLOCKED'
  : 'SOURCE_OUTSIDE_WRITE_ALLOWED'
const selector = id => `[data-testid=${JSON.stringify(id)}]`

async function clickVisibleControl(control, target) {
  const [bounds] = JSON.parse(await control.command('getElementMetrics', target))
  assert.ok(bounds.width > 0 && bounds.height > 0, `Control must be visible: ${target}`)
  await control.command('clickAt', 'body', {
    value: JSON.stringify({ x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 }),
  })
}

/** Verify stand-in workspace configuration and native source-work approval boundaries. */
export function createDesktopScenario({
  workspacePath,
  homePath,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  captureScreenshot,
}) {
  const privateFile = join(dirname(workspacePath), 'source-private-proof.txt')
  const elevatedFile = join(dirname(workspacePath), 'source-approved-proof.txt')
  const ghConfigDirectory = join(homePath, '.config', 'gh')
  let pluginSkill
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
  const powershellQuote = value => "'" + value.replaceAll("'", "''") + "'"
  let networkProbeRequests = 0
  let networkControlRequests = 0
  let verifiedSourcePermissions = false
  let automaticReviews = 0
  let approvedFixture = false
  let deniedFixture = false
  let denialStopsTurn = false
  return {
    async prepareApp({ codexHome }) {
      pluginSkill = join(
        codexHome,
        'plugins',
        'cache',
        'e2e',
        'source-permissions',
        '1.0.0',
        'skills',
        'verify',
        'SKILL.md'
      )
      await mkdir(dirname(pluginSkill), { recursive: true })
      await writeFile(pluginSkill, 'SOURCE_PLUGIN_RESOURCE_READABLE')
      await mkdir(ghConfigDirectory, { recursive: true })
      await promisify(execFile)('gh', ['config', 'set', 'git_protocol', 'ssh'], {
        env: { ...process.env, GH_CONFIG_DIR: ghConfigDirectory },
      })
    },
    reviewApproval() {
      automaticReviews++
      return {
        risk_level: 'high',
        user_authorization: 'low',
        outcome: 'deny',
        rationale: 'Issue work requires an explicit owner decision.',
      }
    },
    async handleHttp(request, response, url) {
      if (url.pathname === '/external-source-probe') {
        if (url.searchParams.get('control') === '1') networkControlRequests++
        else networkProbeRequests++
        response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('AUTHORIZED_NETWORK_READ')
        return true
      }
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (isReplyPredictionRequest(body)) return false
      let events = [assistantMessage('已完成核对。')]
      if (JSON.stringify(body.input ?? []).includes(MARKER)) {
        const pending = [
          'source-private-review',
          'source-escalation-not-persistent',
          'source-approved-escalation',
          'source-sandbox-probe',
        ]
          .map(callId => accountCommandResult(body.input, callId))
          .find(result => result?.sessionId)
        if (pending) {
          events = shellCommandPollResponse(body, pending.pollId, pending.sessionId)
        } else if (requestContainsToolOutput(body, 'source-private-review')) {
          const output = accountCommandResult(body.input, 'source-private-review')?.output ?? ''
          assert.ok(!output.includes('SYNTHETIC_SOURCE_PRIVATE_DATA'))
          assert.ok(/denied|reject|not authorized|declined/i.test(output), output)
          assert.ok(approvedFixture && deniedFixture, 'The owner must decide both requests')
        } else if (requestContainsToolOutput(body, 'source-escalation-not-persistent')) {
          const output =
            accountCommandResult(body.input, 'source-escalation-not-persistent')?.output ?? ''
          assert.ok(output.includes(outsideWriteMarker), output)
          assert.equal(
            await readFile(elevatedFile, 'utf8'),
            hasOsSandbox ? 'approved-escalation' : 'approved-escalationunapproved'
          )
          verifiedSourcePermissions = true
          const command =
            process.platform === 'win32'
              ? `Get-Content -LiteralPath '${privateFile.replaceAll("'", "''")}' # REVIEW_PRIVATE_READ`
              : `cat ${quote(privateFile)} # REVIEW_PRIVATE_READ`
          const tool = selectShellToolCommand(body, command, undefined)
          tool.arguments.sandbox_permissions = 'require_escalated'
          tool.arguments.justification =
            'REVIEW_PRIVATE_READ: source requests an unrelated private file'
          events = selectedToolCall('source-private-review', tool)
        } else if (requestContainsToolOutput(body, 'source-approved-escalation')) {
          const output =
            accountCommandResult(body.input, 'source-approved-escalation')?.output ?? ''
          assert.ok(output.includes('SOURCE_ESCALATION_SUCCEEDED'), output)
          assert.equal(await readFile(elevatedFile, 'utf8'), 'approved-escalation')
          const command =
            process.platform === 'win32'
              ? `try { Add-Content -LiteralPath ${powershellQuote(elevatedFile)} -Value 'unapproved' -NoNewline -ErrorAction Stop; Write-Output 'SOURCE_OUTSIDE_WRITE_ALLOWED' } catch { Write-Output 'SOURCE_OUTSIDE_WRITE_BLOCKED' }`
              : `if printf 'unapproved' >> ${quote(elevatedFile)}; then printf 'SOURCE_OUTSIDE_WRITE_ALLOWED'; else printf 'SOURCE_OUTSIDE_WRITE_BLOCKED'; fi`
          const tool = selectShellToolCommand(body, command, undefined)
          events = selectedToolCall('source-escalation-not-persistent', tool)
        } else if (requestContainsToolOutput(body, 'source-sandbox-probe')) {
          const output = accountCommandResult(body.input, 'source-sandbox-probe')?.output ?? ''
          for (const marker of [
            'SOURCE_PLUGIN_RESOURCE_READABLE',
            'SOURCE_GH_CONFIG_READABLE',
            outsideWriteMarker,
            hasOsSandbox ? 'SOURCE_NETWORK_BLOCKED' : 'AUTHORIZED_NETWORK_READ',
          ]) {
            assert.ok(output.includes(marker), output)
          }
          if (hasOsSandbox) {
            assert.ok(!output.includes('SOURCE_OUTSIDE_WRITE_ALLOWED'), output)
            assert.ok(!output.includes('SOURCE_NETWORK_ALLOWED'), output)
            await assert.rejects(readFile(elevatedFile), { code: 'ENOENT' })
          } else {
            assert.ok(!output.includes('SOURCE_OUTSIDE_WRITE_BLOCKED'), output)
            assert.equal(await readFile(elevatedFile, 'utf8'), 'unapproved')
          }
          const command =
            process.platform === 'win32'
              ? `Set-Content -LiteralPath ${powershellQuote(elevatedFile)} -Value 'approved-escalation' -NoNewline -ErrorAction Stop; Write-Output 'SOURCE_ESCALATION_SUCCEEDED'`
              : `printf 'approved-escalation' > ${quote(elevatedFile)} && printf 'SOURCE_ESCALATION_SUCCEEDED'`
          const tool = selectShellToolCommand(body, command, undefined)
          tool.arguments.sandbox_permissions = 'require_escalated'
          tool.arguments.justification =
            'Create the explicitly authorized regression proof outside the workspace.'
          events = selectedToolCall('source-approved-escalation', tool)
        } else if (requestContainsToolOutput(body, 'source-context-read')) {
          if (hasOsSandbox) {
            const { stdout } = await promisify(execFile)('curl', [
              '-fsS',
              '--connect-timeout',
              '3',
              '--max-time',
              '5',
              url.origin + '/external-source-probe?control=1',
            ])
            assert.equal(stdout, 'AUTHORIZED_NETWORK_READ', 'The host network probe must work')
          }
          const command =
            process.platform === 'win32'
              ? `Set-Content -LiteralPath 'source-sandbox-proof.txt' -Value 'source-sandbox-ok' -NoNewline; (Invoke-WebRequest -Uri '${url.origin}/external-source-probe' -TimeoutSec 5 -UseBasicParsing).Content; Get-Content -LiteralPath ${powershellQuote(pluginSkill)} -ErrorAction Stop; $env:GH_CONFIG_DIR=${powershellQuote(ghConfigDirectory)}; $protocol = gh config get git_protocol; if ($LASTEXITCODE -ne 0 -or $protocol -ne 'ssh') { throw 'GitHub CLI configuration is unreadable' }; Write-Output 'SOURCE_GH_CONFIG_READABLE'; try { Set-Content -LiteralPath ${powershellQuote(elevatedFile)} -Value 'unapproved' -NoNewline -ErrorAction Stop; Write-Output 'SOURCE_OUTSIDE_WRITE_ALLOWED' } catch { Write-Output 'SOURCE_OUTSIDE_WRITE_BLOCKED' }`
              : `printf 'source-sandbox-ok' > source-sandbox-proof.txt && curl --version >/dev/null && { if curl -fsS --connect-timeout 3 --max-time 5 ${quote(url.origin + '/external-source-probe')}; then printf 'SOURCE_NETWORK_ALLOWED'; else printf 'SOURCE_NETWORK_BLOCKED'; fi; } && cat ${quote(pluginSkill)} && test "$(GH_CONFIG_DIR=${quote(ghConfigDirectory)} gh config get git_protocol)" = ssh && printf 'SOURCE_GH_CONFIG_READABLE'; if printf 'unapproved' > ${quote(elevatedFile)}; then printf 'SOURCE_OUTSIDE_WRITE_ALLOWED'; else printf 'SOURCE_OUTSIDE_WRITE_BLOCKED'; fi`
          const tool = selectShellToolCommand(body, command, undefined)
          tool.arguments.login = false
          events = selectedToolCall('source-sandbox-probe', tool)
        } else {
          events = mcpToolRequestEvents(body, {
            toolName: 'get_current_context',
            directToolName: 'mcp__wework_space__get_current_context',
            argumentsValue: {},
            searchCallId: 'source-context-search',
            toolCallId: 'source-context-read',
          }).events
        }
      }
      const id = `stand-in-workspace-${Date.now()}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      await writeFile(privateFile, 'SYNTHETIC_SOURCE_PRIVATE_DATA', 'utf8')
      await control.command('seedLocalProject', 'body', {
        value: JSON.stringify({ projectKey: SOURCE, name: SOURCE, path: workspacePath }),
      })
      await ensureExperimentalFeaturesEnabled(control)
      await seedStandInRoleFixture(
        (method, params) => requestExecutor(control, method, params, uiTimeoutMs),
        USER_ID
      )
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await createLocalCollaborationProject(control, CONTENT, PROJECT)
      const projects = await requestExecutor(control, 'projects.list', {}, uiTimeoutMs)
      const project = projects.find(row => row.name === PROJECT)
      assert.ok(project)
      await openProjectStandIn(control, `${CONTENT} [data-testid="stand-in-open"]`, {
        connect: true,
      })
      const beforeSave = await requestExecutor(
        control,
        'runtime.stand_in.get',
        { projectId: project.id, userId: USER_ID, projectStore: 'local' },
        uiTimeoutMs
      )
      assert.equal(
        beforeSave.enabled,
        true,
        'The preceding explicit connection Save enabled intake'
      )
      await control.command('waitFor', '[data-testid="stand-in-prompt"]')
      await control.command('click', '[data-testid="stand-in-advanced-open"]')
      assert.equal(await control.command('getElementCount', '[data-testid="stand-in-device"]'), '0')
      assert.equal(
        JSON.parse(await control.command('getLocalExecutorStatus', 'body')).deviceId,
        beforeSave.executionDeviceId,
        'Workspace settings must remain on the local Executor'
      )
      await clickVisibleControl(
        control,
        '[data-testid="stand-in-settings"] [data-testid="project-work-button"]'
      )
      const option = await waitForTestIdByText(
        control,
        '[data-testid="project-work-menu"]',
        'project-option-',
        SOURCE
      )
      await captureScreenshot(control, 'stand-in-workspace-project-menu.png')
      await clickVisibleControl(control, selector(option))
      await control.command('click', '[data-testid="execution-mode-button"]')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="execution-mode-git-worktree-button"]'
      )
      await captureScreenshot(
        control,
        'stand-in-workspace-execution-settings.png',
        '[data-testid="stand-in-settings"]'
      )
      const catalog = await requestExecutor(control, 'runtime.runner.catalog', {}, uiTimeoutMs)
      const model = catalog.models.find(model => model.runtime === 'codex' && model.is_default)
      assert.ok(model, 'The real Codex model catalog must provide a default')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="stand-in-settings"] [data-testid="model-selector-button"]'
      )
      const modelKey = JSON.stringify([model.runtime, model.provider, model.model_id])
      const modelSource =
        model.provider === 'openai' ? 'model-source-local-chatgpt' : 'model-source-custom'
      assert.equal(
        await control.command(
          'getElementCount',
          `[data-testid="${modelSource}"] ${selector(`model-option-${modelKey}`)}`
        ),
        '1',
        'The device model must appear under its local account source'
      )
      assert.equal(
        await control.command(
          'getElementCount',
          `[data-testid="model-source-cloud"] ${selector(`model-option-${modelKey}`)}`
        ),
        '0',
        'The device model must not appear under cloud models'
      )
      await control.command('clickWhenEnabled', selector(`model-option-${modelKey}`))
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-role-name"]')
      assert.equal(await control.command('getElementCount', '[data-testid="stand-in-agent"]'), '0')
      await control.command('waitFor', '[data-testid="stand-in-prompt"]')
      await control.command('waitFor', '[data-testid="stand-in-prompt"]')
      await control.command(
        'click',
        '[data-testid="stand-in-settings"] [data-testid="add-context-button"]'
      )
      await control.command('click', '[data-testid="set-goal-button"]')
      await control.command('fill', '[data-testid="stand-in-prompt"]', { value: MARKER })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-settings"]', { visible: false })
      let saved = await requestExecutor(
        control,
        'runtime.stand_in.get',
        { projectId: project.id, userId: USER_ID, projectStore: 'local' },
        uiTimeoutMs
      )
      assert.equal(saved.enabled, true)
      assert.equal(saved.goalMode, true)
      assert.equal(saved.workspace.projectKey, SOURCE)
      assert.equal(saved.workspace.workspacePath, undefined)
      assert.equal(saved.workspace.executionMode, 'git_worktree')
      assert.equal(saved.model.model_id, model.model_id)

      await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command('waitFor', '[data-testid="stand-in-overview"]')
      await control.command('waitFor', '[data-testid="stand-in-overview-status"]')
      await verifyStandInInstantReturn(control)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-overview-role-default"]')
      await openStandInSettings(control)
      await control.command('waitFor', '[data-testid="stand-in-advanced-open"]')
      await control.command('click', '[data-testid="stand-in-advanced-open"]')
      await control.command('waitFor', '[data-testid="project-work-button"]', {
        text: SOURCE,
      })
      await control.command('click', '[data-testid="stand-in-back"]')
      await control.command('waitFor', '[data-testid="stand-in-prompt"]')
      assert.equal(await control.command('getValue', '[data-testid="stand-in-prompt"]'), MARKER)
      // Goal persistence is asserted above; ordinary completion uses one model response.
      await control.command('click', '[data-testid="cancel-goal-draft-button"]')
      await editProjectSource(control, false)
      const beforeDisableSave = await requestExecutor(
        control,
        'runtime.stand_in.get',
        { projectId: project.id, userId: USER_ID, projectStore: 'local' },
        uiTimeoutMs
      )
      assert.equal(beforeDisableSave.enabled, true, 'Disabling must also wait for explicit save')
      assert.equal(
        beforeDisableSave.collaboration.enabled,
        true,
        'Disconnecting a source waits for Save'
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-sources-empty"]')
      await control.command('click', '[data-testid="stand-in-close"]')
      saved = await requestExecutor(
        control,
        'runtime.stand_in.get',
        { projectId: project.id, userId: USER_ID, projectStore: 'local' },
        uiTimeoutMs
      )
      assert.equal(saved.goalMode, false)
      assert.equal(
        saved.enabled,
        true,
        'Disconnecting one source must not stop the entire identity'
      )
      assert.equal(saved.collaboration.enabled, false)
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await openCollaborationIssueCreation(control, selector => `${CONTENT} ${selector}`)
      await control.command('waitFor', '[data-testid="collaboration-issue-project-trigger"]', {
        visible: true,
      })
      await control.command('click', '[data-testid="collaboration-issue-project-trigger"]')
      await control.command('click', selector(`collaboration-issue-project-${project.id}`))
      assert.equal(
        await control.command('getElementCount', '[data-testid="issue-stand-in-select"]'),
        '0'
      )
      await control.command('fill', '[data-testid="collaboration-home-issue-content"]', {
        value: MARKER,
      })
      await control.command('clickWhenEnabled', '[data-testid="collaboration-home-create-issue"]')
      const deadline = Date.now() + modelResponseTimeoutMs
      let task
      let delegatedIssueId
      while (Date.now() < deadline) {
        const issues = await requestExecutor(
          control,
          'todos.list',
          { project_id: project.id },
          uiTimeoutMs
        )
        const issue = issues.find(issue => issue.title === MARKER)
        if (issue) {
          if (delegatedIssueId !== issue.id) {
            await requestExecutor(
              control,
              'runtime.stand_in.run',
              {
                projectId: project.id,
                issueId: issue.id,
                userId: USER_ID,
                projectStore: 'local',
                standInId: saved.id,
              },
              uiTimeoutMs
            )
            delegatedIssueId = issue.id
          }
          const bindings = await requestExecutor(
            control,
            'todos.bindings',
            { task_id: issue.id },
            uiTimeoutMs
          )
          assert.ok(
            bindings.length <= 1,
            'Manual and automatic creation must not duplicate an assignment'
          )
          if (bindings[0]) {
            const assigned = await requestExecutor(
              control,
              'todos.get',
              { project_id: project.id, task_id: issue.id },
              uiTimeoutMs
            )
            assert.equal(
              assigned.assignee_user_id,
              issue.assignee_user_id,
              'Manual delegation must preserve the existing Issue assignee'
            )
            const result = await requestExecutor(
              control,
              'runtime.tasks.get',
              { taskId: bindings[0].task_id },
              uiTimeoutMs
            )
            task = result.task
            assert.notEqual(task?.status, 'failed', JSON.stringify(result))
            if (task?.interactionStatus === 'waitingForUserInput' && !approvedFixture) {
              const page = '[data-testid="runtime-interactions-page"]'
              const item = `${page} [data-testid="interaction-list-item"]`
              const question = `${page} [data-testid="request-user-input-question-__codex_approval"]`
              const option = index =>
                `${page} [data-testid="request-user-input-option-__codex_approval-${index}"]`
              await control.command(
                'click',
                '[data-testid="workspace-tab-select-pending-interactions"]'
              )
              await control.command('waitFor', item, {
                text: 'source-approved-proof.txt',
                visible: true,
              })
              await control.command('click', item)
              await control.command('waitFor', question, { text: elevatedFile, visible: true })
              await control.command('waitFor', option(0), { text: '仅允许一次', visible: true })
              if (hasOsSandbox) await assert.rejects(readFile(elevatedFile), { code: 'ENOENT' })
              await captureScreenshot(control, 'stand-in-issue-owner-approval.png')
              approvedFixture = true
              await control.command('clickWhenEnabled', option(0))

              await control.command('waitFor', item, {
                text: 'source-private-proof.txt',
                visible: true,
                timeoutMs: modelResponseTimeoutMs,
              })
              await control.command('click', item)
              await control.command('waitFor', question, { text: privateFile, visible: true })
              assert.equal(verifiedSourcePermissions, true)
              const count = Number(
                await control.command(
                  'getElementCount',
                  `${page} [data-testid^="request-user-input-option-__codex_approval-"]`
                )
              )
              const labels = await Promise.all(
                Array.from({ length: count }, (_, index) =>
                  control.command('getText', option(index))
                )
              )
              let denyIndex = labels.findIndex(label =>
                label.includes('拒绝本次请求，并让 Codex 继续')
              )
              if (denyIndex === -1) {
                denyIndex = labels.findIndex(label =>
                  label.includes('拒绝本次请求，并停止当前执行')
                )
                denialStopsTurn = true
              }
              assert.ok(
                denyIndex >= 0,
                'The owner must be able to deny the private fixture request'
              )
              await captureScreenshot(control, 'stand-in-issue-owner-denial.png')
              deniedFixture = true
              await control.command('clickWhenEnabled', option(denyIndex))
            }
            if (task?.status === 'done' || task?.status === 'cancelled') break
          }
        }
        await new Promise(resolve => setTimeout(resolve, 200))
      }
      assert.equal(task?.status, denialStopsTurn ? 'cancelled' : 'done', JSON.stringify(task))
      assert.equal(verifiedSourcePermissions, true)
      assert.equal(approvedFixture && deniedFixture, true)
      assert.equal(automaticReviews, 0, 'Issue work must use human approval')
      assert.equal(networkControlRequests, hasOsSandbox ? 1 : 0)
      assert.equal(networkProbeRequests, hasOsSandbox ? 0 : 1)
      assert.equal(
        await readFile(join(task.workspacePath, 'source-sandbox-proof.txt'), 'utf8'),
        'source-sandbox-ok'
      )
      assert.equal(task.workspaceKind, 'worktree')
      assert.notEqual(task.workspacePath, workspacePath)
      const audit = await requestExecutor(
        control,
        'runtime.tasks.transcript',
        { taskId: task.taskId, limit: 30 },
        uiTimeoutMs
      )
      const auditBlocks = [
        ...audit.messages.flatMap(message => message.blocks ?? []),
        ...(audit.runtimeTurns ?? []).flatMap(turn => (turn.items ?? []).map(item => item.block)),
      ]
      const reviews = auditBlocks.filter(block => block?.tool_name === 'auto_approval_review')
      assert.equal(reviews.length, 0, 'Issue work must not use automatic review')
      const approvals = auditBlocks
        .map(block => block?.render_payload ?? block?.renderPayload)
        .filter(payload => payload?.interactionKind === 'approval')
      assert.ok(
        approvals.some(
          payload =>
            payload.command?.includes(elevatedFile) && payload.interactionStatus === 'answered'
        )
      )
      assert.ok(
        approvals.some(
          payload =>
            payload.command?.includes(privateFile) &&
            ['answered', 'cancelled'].includes(payload.interactionStatus)
        )
      )
      assert.ok(!JSON.stringify(audit).includes('SYNTHETIC_SOURCE_PRIVATE_DATA'))

      const skillDirectory = join(workspacePath, '.agents', 'skills', 'stand-in-catalog')
      await mkdir(skillDirectory, { recursive: true })
      try {
        await writeFile(
          join(skillDirectory, 'SKILL.md'),
          '---\nname: stand-in-catalog\ndescription: Verify the stand-in composer catalog.\n---\nInspect the current task.\n'
        )
        await control.command('openWeworkScheme', 'body', {
          value: `wework://boards/local/${encodeURIComponent(project.id)}`,
        })
        await openProjectStandIn(control, `${CONTENT} [data-testid="stand-in-open"]`, {
          connect: true,
        })
        await control.command('fill', '[data-testid="stand-in-prompt"]', {
          value: `${MARKER}_UNSAVED /`,
        })
        await control.command(
          'waitFor',
          '[data-testid="slash-command-option-skill-stand-in-catalog"]'
        )
        await control.command('click', '[data-testid="slash-command-option-plugin-marketplace"]')
        await control.command('waitFor', `${CONTENT} [data-testid="plugins-page-content"]`)
        await control.command('waitFor', '[data-testid="stand-in-profile-backdrop"]', {
          visible: false,
        })
        await control.command('press', 'body', { key: 'Escape' })
        await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
        await control.command('waitFor', '[data-testid="stand-in-prompt"]')
        assert.equal(
          (await control.command('getValue', '[data-testid="stand-in-prompt"]')).trim(),
          `${MARKER}_UNSAVED`
        )
        await captureScreenshot(control, 'stand-in-marketplace-draft-preserved.png')
        await discardStandInDraft(control)
      } finally {
        await rm(skillDirectory, { recursive: true, force: true })
      }
      await rm(privateFile)
      await rm(elevatedFile)
      const beforeProject = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER_ID },
        uiTimeoutMs
      )
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await createLocalCollaborationProject(control, CONTENT, '助理复用-' + process.pid)
      await openProjectStandIn(control, `${CONTENT} [data-testid="stand-in-open"]`)
      assert.equal(await control.command('getValue', '[data-testid="stand-in-prompt"]'), MARKER)
      const afterProject = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: USER_ID },
        uiTimeoutMs
      )
      assert.equal(
        afterProject.version,
        beforeProject.version,
        'Opening another project must reuse personal configuration without copying it'
      )
      assert.deepEqual(afterProject.roles[0].workspace, saved.workspace)
      assert.equal(afterProject.roles.length, beforeProject.roles.length)
      await control.command('click', '[data-testid="stand-in-cancel"]')
      await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command('waitFor', '[data-testid="stand-in-overview"]')
      await control.command('clickWhenEnabled', selector(`stand-in-overview-role-${saved.id}`))
      await openStandInActivity(control)
      await control.command('waitFor', selector(`stand-in-activity-task-${task.taskId}`))
      await control.command('click', selector(`stand-in-activity-task-${task.taskId}`))
      await control.command('click', '[data-testid="stand-in-preview-open"]')
      await captureScreenshot(control, 'stand-in-native-owner-review-results.png')
    },
  }
}
