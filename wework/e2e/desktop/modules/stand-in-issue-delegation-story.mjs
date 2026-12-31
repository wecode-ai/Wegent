import assert from 'node:assert/strict'
import { createDelegatedGitlabCiStory } from './stand-in-delegated-gitlab-ci.mjs'
import { createIssueRepositoryStory, siteCommand } from './stand-in-issue-repositories.mjs'
import { collectCleanupErrors } from './cleanup.mjs'
import { withCloudRuntimeRequest } from './cloud-runtime-request.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'
import { updateIssueAssistantDefinitions } from './stand-in-role-device-change.mjs'
import { accountCommandResult } from './account-auth-command.mjs'
import { selectedToolCall } from './model-tool-calls.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { shellCommandPollResponse } from './shell-command-response.mjs'
import { openStandInDetails } from './stand-in-profile-navigation.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  modelMessageText,
  requestContainsToolOutput,
  selectShellToolCommand,
} from './response-protocol.mjs'

const DELEGATED_ISSUE = 'Feature implementation request'
const DELEGATED_MR = 'https://git.example/group/sub/repo/-/merge_requests/17'
const DEV_RESULT = 'Implemented change and verified tests.'
const DELEGATED_PUBLIC = 'Implementation verified and ready for review.'
const REPORT_SUMMARY = '看板事项汇总：已完成委派开发与核验。'
const COORDINATE_REQUEST =
  'Prepare the existing specialist test to run after a second independent build.'
const COORDINATE_BUILD = 'Run the second Issue build for cross-batch coordination.'
const COORDINATE_TEST = 'Run the previously authorized cross-batch test.'
const COORDINATE_EVIDENCE = 'Second build finished with expected output.'
const COORDINATE_DONE = 'The reserved cross-batch test finished.'
const COORDINATE_REPORT = 'The coordinated Issue work is complete.'
const COORDINATE_MENTION = 'An Issue participant adds a progress comment while the build runs.'
const COORDINATE_MENTION_ACK = 'The progress comment was recorded.'
const SKIP_REQUEST = 'Prepare one conditional test after an independent optional build.'
const SKIP_BUILD = 'Run the optional independent build.'
const SKIP_TEST = 'Only run this optional test if the result requires it.'
const SKIP_RESULT = 'The optional build completed successfully.'
const SKIP_DONE = 'The optional build is sufficient; no test is required.'
const SKIP_REPORT = 'The optional Issue work is complete without a further test.'

function assertRemoteResult(text, taskId, conclusion) {
  const outcome = JSON.parse(text.trimEnd().split('\n').at(-1))
  assert.equal(outcome.taskId, taskId)
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.conclusion, conclusion)
}

export async function readIssueRoleReport(control, roleButton, text, timeoutMs) {
  const chat = '[data-testid="stand-in-conversation"]'
  const reply = `${chat} [data-testid="message-assistant"]`
  const badge = `${roleButton} [data-testid="stand-in-role-unread-count"]`
  await control.command('clickWhenEnabled', roleButton)
  await control.command('waitFor', `${roleButton}[aria-current="page"]`, { timeoutMs })
  await control.command('waitFor', reply, { visible: true, timeoutMs })
  // A long unread conversation can open above the latest report in the virtualized list.
  await control.command('focusMainWindow', 'body')
  await control.command(
    'scrollToBottomAsUser',
    `${chat} [data-testid="right-workspace-chat-scroll-area"]`
  )
  await control.command('waitFor', reply, { text, timeoutMs })
  await control.command('waitFor', badge, { visible: false, timeoutMs })
}

/** Exercise both native Executors under the same Issue and owner conversation. */
export function createIssueDelegationStory({ localRoleId, testRoleId, remoteRoleId, resultDir }) {
  const branches = [
    { key: 'local', roleId: localRoleId, coordinationRuns: 0 },
    { key: 'remote', roleId: remoteRoleId, coordinationRuns: 0 },
  ]
  const [local, remote] = branches
  const integration = createIssueRepositoryStory(local, testRoleId)
  const gitlabCi = createDelegatedGitlabCiStory({
    delegatedMr: DELEGATED_MR,
    roleId: testRoleId,
    resultDir,
    siteRepositories: () => integration.siteRepositories(),
  })
  const branchText = (text, branch) => `${text} (${branch.key})`
  const all = predicate => branches.every(predicate)
  const devPrompt = branch =>
    branchText(`${DELEGATED_ISSUE}: Implement the requested change and run tests.`, branch)
  let parent, lastReport, heldSkip, skipTrigger, skipPrepared, skipFinished
  let mentionAnswered = false
  let stage = 'initial'
  let active = false

  return {
    prepareApp: gitlabCi.prepareApp,
    prepareRepositories: integration.prepare,
    localSpecialists(device, workspace) {
      return [
        [localRoleId, '开发助理', 'Handle implementation and verification tasks.'],
        [testRoleId, '测试助理', 'Verify the site with the actual response.'],
      ].map(([id, name, prompt]) => ({
        ...standInRoleFixture(device, id),
        workspace,
        name,
        prompt,
        enabled: true,
        taskPermissions: { permissionMode: 'full-access', commandApproval: 'ai' },
      }))
    },
    handleModel({ body, response, reply, input, userMessages, latestUserText }) {
      if (!active) return false
      const has = id => requestContainsToolOutput(body, id)
      const result = id => JSON.parse(readMcpToolOutput(body, id))
      const tool = (name, id, args = {}) =>
        mcpToolRequestEvents(body, {
          toolName: name,
          directToolName: `mcp__wework_stand_in__${name}`,
          argumentsValue: args,
          searchCallId: `${id}-discovery`,
          toolCallId: id,
        })
      const ciTool = (id, name, args) =>
        reply(
          response,
          mcpToolRequestEvents(body, {
            toolName: name,
            directToolName: `mcp__wework_control__${name}`,
            argumentsValue: args,
            searchCallId: `${id}-discovery`,
            toolCallId: id,
          }).events
        )
      const checkedCiAccess = id => {
        if (has(id)) {
          assert.deepEqual(result(id).items, [], 'A new assignment has only its own CI waits')
          return true
        }
        ciTool(id, 'list_connection_event_subscriptions', {})
        return false
      }
      const say = message => reply(response, [assistantMessage(message)])
      const single = (name, id, args) => reply(response, tool(name, id, args).events)
      const sendCalls = (name, calls) => {
        const pending = calls.filter(({ id }) => !has(id))
        const first = tool(name, pending[0].id, pending[0].args)
        if (first.mode === 'search') {
          reply(response, first.events)
          return
        }
        reply(
          response,
          pending.flatMap(({ id, args }, index) =>
            (index === 0 ? first.events : tool(name, id, args).events).map(event => ({
              ...event,
              output_index: index,
            }))
          )
        )
      }
      const forBranches = (prefix, args, targets = branches) =>
        targets.map(branch => ({ id: `${prefix}-${branch.key}`, args: args(branch) }))
      const dispatch = (prefix, title, message) =>
        forBranches(prefix, branch => ({
          roleId: branch.roleId,
          requestId: `${prefix}-${branch.key}`,
          title,
          message: message(branch),
        }))
      const prepare = (prefix, trigger, message, targets = branches) =>
        forBranches(
          prefix,
          branch => ({
            roleId: branch.roleId,
            requestId: `${prefix}-${branch.key}`,
            taskId: branch.taskId,
            prepareAfterTaskId: trigger(branch),
            message: branchText(message, branch),
          }),
          targets
        )
      const complete = calls => calls.every(({ id }) => has(id))
      const completedResult =
        latestUserText.includes('Wework delegated task result:') ||
        latestUserText.includes('A specialist task on another device has finished.')

      if (stage === 'gitlab_ci') {
        return gitlabCi.handleModel({
          body,
          userMessages,
          latestUserText,
          completedResult,
          has,
          result,
          readOutput: id => readMcpToolOutput(body, id),
          single,
          ciTool,
          say,
          parent,
          onReport: report => {
            lastReport = report
          },
        })
      }
      if (stage === 'integration' || stage === 'handoff') {
        return integration.handleModel({
          body,
          response,
          reply,
          latestUserText,
          completedResult,
          has,
          result,
          single,
          say,
          parent,
          sendCalls,
          onReport: report => {
            lastReport = report
          },
        })
      }

      if (completedResult) {
        if (skipTrigger && latestUserText.includes(skipTrigger)) {
          assertRemoteResult(latestUserText, skipTrigger, SKIP_RESULT)
          const list = 'optional-prepared-list'
          if (!has(list)) single('list_role_tasks', list, { scope: 'prepared' })
          else {
            const { tasks } = result(list)
            assert.ok(
              tasks.some(task => task.taskId === local.taskId && task.attempt === local.attempt + 1)
            )
            assert.ok(
              !tasks.some(task => task.taskId === remote.taskId),
              'Cancelling a completed remote branch must invalidate its pending plan'
            )
            assert.ok(
              !tasks.some(task => task.taskId === local.triggerId),
              'Cancelling a completed local branch must invalidate its pending plan'
            )
            skipFinished = true
            say(SKIP_DONE)
          }
          return true
        }
        const trigger = branches.find(
          branch => branch.triggerId && latestUserText.includes(branch.triggerId)
        )
        if (trigger) {
          const list = `prepared-list-${trigger.key}`
          const args = { taskId: trigger.taskId, attempt: trigger.attempt }
          const calls = [
            { id: `activate-${trigger.key}`, args },
            { id: `replay-${trigger.key}`, args },
            { id: `unprepared-${trigger.key}`, args: { taskId: trigger.triggerId, attempt: 1 } },
          ]
          if (!has(list)) single('list_role_tasks', list, { scope: 'prepared' })
          else if (!complete(calls)) {
            const { tasks } = result(list)
            assert.ok(
              tasks.some(row => row.taskId === trigger.taskId && row.attempt === trigger.attempt)
            )
            // Send duplicate activation calls and verify that one returns a replay.
            sendCalls('activate_prepared_role_task', calls)
          } else {
            const receipts = calls.slice(0, 2).map(({ id }) => result(id))
            for (const receipt of receipts) {
              assert.equal(receipt.accepted, true)
              assert.equal(receipt.attempt, trigger.attempt)
            }
            assert.deepEqual(receipts.map(receipt => receipt.alreadyAccepted).sort(), [false, true])
            assert.match(readMcpToolOutput(body, calls[2].id), /permission_denied/)
            say('已释放预登记测试任务。')
          }
          return true
        }
        const branch = branches.find(item => item.taskId && latestUserText.includes(item.taskId))
        if (branch) {
          const conclusion = {
            initial: DEV_RESULT,
            coordination: COORDINATE_DONE,
          }[stage]
          assert.ok(conclusion, 'The optional continuation must not report a result')
          const expected = branchText(conclusion, branch)
          const read = `delegated-read-${stage}-${branch.key}`
          if (branch === remote) {
            assert.ok(
              latestUserText.includes(expected),
              'The relayed result must contain the native specialist conclusion'
            )
            assertRemoteResult(latestUserText, branch.taskId, expected)
          } else if (!has(read)) {
            single('read_task', read, { taskId: branch.taskId })
            return true
          } else {
            const completed = result(read)
            assert.equal(completed.taskId, branch.taskId)
            assert.ok(
              completed.messages.some(
                message =>
                  message.role === 'assistant' &&
                  message.status === 'done' &&
                  message.content === expected
              ),
              'The Issue must read the completed specialist turn before reporting its result'
            )
          }
          if (stage === 'coordination') {
            assert.equal(branch.coordinationRuns, 1)
            branch.coordinationReported = true
          } else {
            assert.equal(branch.devExecVerified, true)
            branch.initialReported = true
          }
          say(stage === 'initial' ? branchText(DELEGATED_PUBLIC, branch) : expected)
          return true
        }
        if (parent && latestUserText.includes(parent)) {
          const reports = {
            initial: [REPORT_SUMMARY, DELEGATED_PUBLIC, all(branch => branch.initialReported)],
            coordination: [
              COORDINATE_REPORT,
              COORDINATE_DONE,
              all(branch => branch.coordinationReported),
            ],
            optional: [SKIP_REPORT, SKIP_DONE, skipFinished],
          }
          const [report, conclusion, finished] = reports[stage]
          assert.equal(finished, true, 'The role main chat must wait for all Issue specialists')
          const read = `issue-report-${stage}`
          if (!has(read)) single('read_task', read, { taskId: parent })
          else {
            const history = readMcpToolOutput(body, read)
            if (stage === 'optional') assert.ok(history.includes(conclusion))
            else
              for (const branch of branches) {
                assert.ok(
                  history.includes(branchText(conclusion, branch)),
                  'The role main chat must read both finished Issue results'
                )
              }
            lastReport = report
            say(report)
          }
          return true
        }
        return false
      }

      if (latestUserText.includes(COORDINATE_MENTION)) {
        say(COORDINATE_MENTION_ACK)
        mentionAnswered = true
        return true
      }
      if (latestUserText.includes(SKIP_BUILD)) {
        assert.equal(heldSkip, undefined)
        heldSkip = response
        return true
      }
      if (latestUserText.includes(SKIP_TEST))
        assert.fail('An optional prepared action must not run without activation')
      for (const branch of branches) {
        if (latestUserText.includes(branchText(COORDINATE_BUILD, branch))) {
          assert.equal(branch.buildStarted, undefined, 'The second real specialist runs once')
          branch.buildStarted = true
          branch.heldBuild = response
          return true
        }
        if (latestUserText.includes(branchText(COORDINATE_TEST, branch))) {
          assert.ok(
            input.includes(branchText(COORDINATE_EVIDENCE, branch)),
            'The worker receives verified prerequisite evidence'
          )
          branch.coordinationRuns++
          say(branchText(COORDINATE_DONE, branch))
          return true
        }
        if (userMessages.some(item => modelMessageText(item).includes(devPrompt(branch)))) {
          if (!checkedCiAccess(`specialist-ci-waits-${branch.key}`)) return true
          if (branch === remote) {
            const id = 'specialist-outside-ci-target'
            const providerId = '@wegent/dsh-connection-git/gitlab'
            const instance = new URL(DELEGATED_MR).origin
            const repository = 'group/sub/repo'
            const monitoredObjects = [{ entityKind: 'change_request', number: 18 }]
            if (!has(id)) {
              ciTool(id, 'list_connection_event_resources', {
                provider_id: providerId,
                kind: 'repository',
                query: JSON.stringify({ instance, repository, monitoredObjects }),
              })
              return true
            }
            assert.match(readMcpToolOutput(body, id), /permission_denied/)
            // A caller can submit a different MR directly without using discovery.
            const denied = 'specialist-outside-ci-subscription'
            if (!has(denied)) {
              ciTool(denied, 'subscribe_connection_events', {
                subscription_key: denied,
                source: {
                  providerId,
                  kind: 'repository',
                  profile: JSON.stringify([instance, '7']),
                  id: '42',
                  name: repository,
                  transport: 'cli',
                  monitoredObjects,
                },
                git_wait: 'merge',
                wait_for_event: true,
                continuation: 'This unauthorized wait must never resume.',
              })
              return true
            }
            assert.match(readMcpToolOutput(body, denied), /permission_denied/)
            if (!checkedCiAccess('specialist-after-denied-subscription')) return true
          }
          const call = `dev-exec-probe-${branch.key}`
          const pendingExec = accountCommandResult(body.input, call)
          if (pendingExec?.sessionId) {
            reply(
              response,
              shellCommandPollResponse(body, pendingExec.pollId, pendingExec.sessionId)
            )
          } else if (has(call)) {
            assert.ok(
              pendingExec?.output?.includes('SPECIALIST_EXEC_OK'),
              'The delegated specialist must actually execute a native shell tool'
            )
            assert.match(pendingExec.output, /^(?:Process exited with code 0|Exit code: 0)\r?$/m)
            branch.devExecVerified = true
            say(branchText(DEV_RESULT, branch))
          } else {
            const command =
              branch === local
                ? siteCommand
                : process.platform === 'win32'
                  ? "Write-Output 'SPECIALIST_EXEC_OK'"
                  : "printf 'SPECIALIST_EXEC_OK'"
            branch.heldDevTool = selectShellToolCommand(body, command, undefined)
            branch.heldDevTool.arguments.login = false
            branch.heldDev = response
          }
          return true
        }
      }
      if (latestUserText.includes(COORDINATE_REQUEST)) {
        const builds = dispatch('coordinated-build', 'Second Issue build', branch =>
          branchText(COORDINATE_BUILD, branch)
        )
        if (!complete(builds)) sendCalls('delegate_role_task', builds)
        else {
          branches.forEach((branch, i) => {
            const created = result(builds[i].id)
            assert.equal(created.accepted, true)
            branch.triggerId = created.taskId
          })
          const plans = prepare('coordinated-prepare', branch => branch.triggerId, COORDINATE_TEST)
          if (!complete(plans)) sendCalls('delegate_role_task', plans)
          else {
            branches.forEach((branch, i) => {
              const prepared = result(plans[i].id)
              assert.equal(prepared.accepted, true)
              assert.equal(prepared.status, 'waiting_for_dependencies')
              assert.equal(prepared.preparedForTaskId, branch.triggerId)
              branch.attempt = prepared.attempt
            })
            say('已登记第二批次完成后的测试。')
          }
        }
        return true
      }
      if (latestUserText.includes(SKIP_REQUEST)) {
        const build = 'optional-build'
        if (!has(build))
          single('delegate_role_task', build, {
            roleId: remote.roleId,
            requestId: build,
            title: 'Optional build',
            message: SKIP_BUILD,
          })
        else {
          const created = result(build)
          assert.equal(created.accepted, true)
          skipTrigger = created.taskId
          // Keep the original local plan selectable but unchosen. Use the completed
          // local build for a separate cancellation without launching another task.
          const targets = [
            ...branches,
            { key: 'local-build', roleId: local.roleId, taskId: local.triggerId, attempt: 0 },
          ]
          const plans = prepare('optional-prepare', () => skipTrigger, SKIP_TEST, targets)
          if (!complete(plans)) sendCalls('delegate_role_task', plans)
          else {
            targets.forEach((branch, i) => {
              const prepared = result(plans[i].id)
              assert.equal(prepared.accepted, true)
              assert.equal(prepared.taskId, branch.taskId)
              assert.equal(prepared.preparedForTaskId, skipTrigger)
              assert.equal(prepared.status, 'waiting_for_dependencies')
              assert.equal(prepared.attempt, branch.attempt + 1)
            })
            skipPrepared = true
            say('已登记可选测试。')
          }
        }
        return true
      }
      if (latestUserText.includes(DELEGATED_ISSUE)) {
        if (!checkedCiAccess('assignment-ci-waits')) return true
        const calls = dispatch('issue-dev-branch', '实现并验证变更', devPrompt)
        calls[0].args.repositories = integration.siteRepositories()
        calls[1].args.ciChangeRequest = DELEGATED_MR
        if (!has('delegated-directory')) single('list_delegate_roles', 'delegated-directory')
        else if (!complete(calls)) {
          const { roles } = result('delegated-directory')
          for (const branch of branches) {
            const role = roles.find(item => item.id === branch.roleId)
            assert.ok(
              role,
              `All enabled assistants must be delegatable without a whitelist: ${JSON.stringify(roles)}`
            )
            assert.ok(typeof role.responsibilities === 'string' && role.responsibilities.length > 0)
            if (branch === local) {
              assert.equal(role.workspace?.executionMode, 'git_worktree')
              assert.equal(role.workspace?.selectionSupported, true)
              assert.equal(role.workspace?.roots.length, 2)
            } else {
              assert.deepEqual(role.workspace, { selectionSupported: false })
            }
          }
          sendCalls('delegate_role_task', calls)
        } else {
          branches.forEach((branch, i) => {
            const accepted = result(calls[i].id)
            assert.equal(accepted.accepted, true)
            branch.taskId = accepted.taskId
          })
          say('已委派开发助理处理。')
        }
        return true
      }
      return false
    },
    async verifyOnDevice({ environment, device, ...context }) {
      const { user, request, rpc } = context
      const userId = user.id
      assert.equal(device.status, 'online')
      await withCloudRuntimeRequest(environment, async call => {
        const remoteRpc = (method, params) => call(method, params, device.device_id)
        const identity = await remoteRpc('runtime.stand_in.device_identity', {})
        assert.ok(identity.backendDeviceId)
        assert.notEqual(identity.backendDeviceId, context.appDevice)
        const catalog = await remoteRpc('runtime.runner.catalog', {})
        const model = catalog.models.find(row => row.runtime === 'codex' && row.is_default)
        assert.ok(model, 'The remote specialist needs its native model')
        const role = {
          ...standInRoleFixture(identity.deviceId, remoteRoleId),
          name: '远端开发助理',
          enabled: true,
          model,
          taskPermissions: { permissionMode: 'full-access', commandApproval: 'ai' },
          prompt: 'Handle implementation and verification tasks.',
        }
        const route = { ...role, executionDeviceId: identity.backendDeviceId }
        const updateRemote = async updateRoles => {
          const settings = await remoteRpc('runtime.stand_in.personal.get', { userId })
          const roles = updateRoles(settings.roles)
          if (roles === settings.roles) return
          await remoteRpc('runtime.stand_in.personal.save', {
            userId,
            settings: { ...settings, roles },
          })
        }
        const readSettings = () => rpc('runtime.stand_in.personal.get', { userId })
        const saveRoute = ({ version }, value) =>
          rpc('runtime.stand_in.personal.save', {
            userId,
            delegationRoute: { roleId: role.id, version, route: value },
          })
        const storedRoute = settings => settings.delegationRoutes?.find(row => row.id === role.id)
        const cleanups = []
        const errors = []
        try {
          await updateIssueAssistantDefinitions(request, [route])
          cleanups.push(() => updateIssueAssistantDefinitions(request, [], [role.id]))
          await updateRemote(roles => {
            assert.ok(!roles.some(row => row.id === role.id), 'The fixture role must be new')
            // The remote save may commit before its acknowledgement arrives.
            cleanups.push(() =>
              updateRemote(current => {
                const saved = current.find(row => row.id === role.id)
                if (
                  saved?.name !== role.name ||
                  saved.prompt !== role.prompt ||
                  saved.executionDeviceId !== role.executionDeviceId
                )
                  return current
                return current.filter(row => row !== saved)
              })
            )
            return [...roles, role]
          })
          const before = await readSettings()
          // The executor may commit the route before the RPC times out.
          cleanups.push(async () => {
            const current = await readSettings()
            const saved = storedRoute(current)
            if (
              saved?.executionDeviceId === route.executionDeviceId &&
              saved.name === route.name &&
              saved.prompt === route.prompt &&
              saved.enabled === route.enabled
            )
              await saveRoute(current, storedRoute(before) ?? null)
          })
          await saveRoute(before, route)
          cleanups.push(() => this.cleanup())
          await this.verify({ ...context, remoteRpc, remoteDevice: identity.backendDeviceId })
        } catch (error) {
          errors.push(error)
        }
        // Keep the relay connected until both Executors have restored their settings.
        const failure = errors[0]
        errors.push(...(await collectCleanupErrors(cleanups.reverse())))
        if (errors.length === 1) throw errors[0]
        if (errors.length)
          throw new AggregateError(
            errors,
            failure
              ? `${failure.message} (Issue delegation fixture cleanup also failed)`
              : 'Failed to clean up Issue delegation fixtures'
          )
      })
    },
    async verify({
      control,
      reply,
      rpc,
      remoteRpc,
      localDevice,
      remoteDevice,
      resultDir,
      executorHome,
      appDevice,
      request,
      until,
      comments,
      mention,
      user,
      project,
      marker,
      roleId,
      roleName,
      uiTimeoutMs,
    }) {
      active = true
      local.device = localDevice
      remote.device = remoteDevice
      assert.notEqual(remoteDevice, appDevice)
      assert.notEqual(remoteDevice, localDevice)
      const specialistTask = async branch =>
        (
          await (branch === remote ? remoteRpc : rpc)('runtime.tasks.get', {
            taskId: branch.taskId,
          })
        ).task
      const issue = await request(`/v1/cloud-projects/${project.id}/loop-items`, {
        title: `${marker} ${DELEGATED_ISSUE}`,
        tags: ['room'],
        assignee_user_id: user.id,
      })
      const binding = await until(
        () => request(`/v1/loop-items/${issue.id}/tasks`),
        rows => rows.length === 1,
        'The delegated Issue must dispatch'
      )
      parent = binding[0].task_id
      assert.equal(binding[0].device_id, appDevice)
      const readBranches = async () =>
        (
          await rpc('runtime.stand_in.role_task.branches', {
            userId: user.id,
            taskId: parent,
          })
        ).items
      const waitForComments = (text, description) =>
        until(
          () => comments(issue),
          rows => all(branch => rows.some(row => row.body === branchText(text, branch))),
          description
        )
      const waitForOwnerDone = description =>
        until(
          () => rpc('runtime.tasks.get', { taskId: parent }),
          value => value.task?.status === 'done' && !value.task.running,
          description
        )
      const roleMainTaskId = `stand-in-chat-${user.id}-role-${roleId}`
      // Wait on the real tool outputs before timing the separate result relay and main chat report.
      const waitForSpecialists = (ready, description) =>
        until(
          () => branches.filter(branch => !ready(branch)).map(branch => branch.key),
          pending => pending.length === 0,
          description
        )
      const waitForReport = async (text, description) => {
        await until(
          async () => {
            if (lastReport !== text) return false
            const { task } = await rpc('runtime.tasks.get', { taskId: roleMainTaskId })
            if (task?.status !== 'done' || task.running) return false
            const transcript = await rpc('runtime.tasks.transcript', {
              taskId: roleMainTaskId,
              limit: 30,
            })
            return transcript.messages?.some(
              message => message.role === 'assistant' && message.content?.includes(text)
            )
          },
          Boolean,
          description
        )
        console.info('[stand-in-issue-delegation] verified:', description)
      }
      await until(
        () => Promise.resolve(all(branch => branch.heldDev && branch.heldDevTool && branch.taskId)),
        Boolean,
        'Both real specialists must start without a whitelist or human approval'
      )
      await waitForOwnerDone(
        'The Issue parent must finish delegating before checking premature reporting'
      )
      const { report } = await rpc('runtime.stand_in.work.list', {
        userId: user.id,
        roleId,
        reportTaskIds: [parent],
      })
      const run = report[parent].at(-1)
      assert.equal(run[3], 'delegated', 'Accepted AI work stays in progress after the parent turn')
      assert.equal(run[4], undefined, 'Parallel specialists must not link to an arbitrary child')
      assert.equal(lastReport, undefined, 'The role main chat must wait while specialists run')
      const initial = await readBranches()
      for (const branch of branches) {
        const row = initial.find(item => item.taskId === branch.taskId)
        assert.ok(row, 'Both branches must belong to the original Issue')
        assert.equal(row.deviceId, branch.device)
        branch.root = row.root
        reply(branch.heldDev, selectedToolCall(`dev-exec-probe-${branch.key}`, branch.heldDevTool))
        branch.heldDev = null
        branch.heldDevTool = null
      }
      await waitForSpecialists(
        branch => branch.devExecVerified,
        'Wait for the local and remote specialist shell outputs'
      )
      await waitForReport(
        REPORT_SUMMARY,
        'Report both specialist results to the owning assistant main chat'
      )
      const initialComments = await waitForComments(
        DELEGATED_PUBLIC,
        'Both actual specialist results must return to the Issue'
      )
      assert.ok(
        initialComments.every(row => !row.body.includes(DEV_RESULT)),
        'Raw specialist results must stay private'
      )
      for (const branch of branches) {
        assert.equal(branch.devExecVerified, true)
        branch.originalTask = await specialistTask(branch)
        assert.equal(
          branch.originalTask.runtimeHandle.origin.roleDelegation.ciChangeRequest,
          branch === remote ? DELEGATED_MR : undefined
        )
        assert.ok(
          branch.originalTask.threadId,
          'The prepared action must resume a real specialist session'
        )
      }
      const profile = await rpc('runtime.stand_in.personal.get', { userId: user.id })
      const configuredModel = profile.roles.find(role => role.id === roleId)?.model
      const catalog = await rpc('runtime.runner.catalog', {})
      const model = catalog.models.find(
        model =>
          model.runtime === 'codex' &&
          (configuredModel?.model_id
            ? model.model_id === configuredModel.model_id &&
              model.provider === configuredModel.provider
            : model.is_default)
      )
      assert.ok(model, 'Use the real configured E2E model catalog')
      const sendOwner = async (message, nextStage) => {
        stage = nextStage
        const accepted = await rpc('runtime.tasks.send', {
          taskId: parent,
          message,
          queueIfBusy: true,
          executionRequest: {
            task_id: parent,
            subtask_id: `${parent}-${nextStage}`,
            user_id: user.id,
            prompt: message,
            bot: [{ name: roleName, shell_type: 'Codex' }],
            model_config: { model_id: model.local_model_id, model_provider: model.provider },
          },
        })
        assert.equal(accepted.success, true)
      }
      await sendOwner(COORDINATE_REQUEST, 'coordination')
      await until(
        () => Promise.resolve(all(branch => branch.attempt && branch.heldBuild)),
        Boolean,
        'Both exact continuations must be prepared while their independent builds run'
      )
      const prepared = await readBranches()
      for (const branch of branches) {
        const build = prepared.find(row => row.taskId === branch.triggerId)
        const held = prepared.find(row => row.taskId === branch.taskId)
        assert.ok(build && held)
        assert.equal(build.deviceId, branch.device)
        assert.equal(held.deviceId, branch.device)
        assert.notEqual(held.root, build.root, 'Actual delegation roots must differ')
        assert.equal(held.status, 'done')
        assert.equal(held.attempt, branch.attempt - 1)
        assert.equal(branch.coordinationRuns, 0)
      }
      await request(`/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`, {
        body: COORDINATE_MENTION,
        mentions: mention(),
      })
      await until(
        () => (mentionAnswered ? comments(issue) : []),
        rows => rows.some(row => row.body === COORDINATE_MENTION_ACK),
        'A real Issue mention must be handled before releasing both builds'
      )
      for (const branch of branches) {
        reply(branch.heldBuild, [assistantMessage(branchText(COORDINATE_EVIDENCE, branch))])
        branch.heldBuild = undefined
      }
      await waitForSpecialists(
        branch => branch.coordinationRuns === 1,
        'Run both specialist continuations with their verified prerequisite results'
      )
      await waitForReport(
        COORDINATE_REPORT,
        'Report both activated continuations before the optional case'
      )
      await waitForComments(
        COORDINATE_DONE,
        'Both actual second-batch results must release the saved specialists once'
      )
      const coordinated = await readBranches()
      for (const branch of branches) {
        assert.equal(branch.coordinationRuns, 1)
        branch.resumedTask = await specialistTask(branch)
        assert.equal(branch.resumedTask.threadId, branch.originalTask.threadId)
        assert.equal(
          branch.resumedTask.runtimeHandle.origin.roleDelegation.ciChangeRequest,
          branch === remote ? DELEGATED_MR : undefined
        )
        assert.equal(coordinated.find(row => row.taskId === branch.taskId).attempt, branch.attempt)
        assert.equal(coordinated.find(row => row.taskId === branch.triggerId).attempt, 0)
      }
      await sendOwner(SKIP_REQUEST, 'optional')
      await until(
        () => Promise.resolve(skipPrepared && Boolean(heldSkip)),
        Boolean,
        'All optional continuations must be registered while their shared trigger runs'
      )
      const localBuild = coordinated.find(row => row.taskId === local.triggerId)
      for (const target of [remote, localBuild]) {
        const cancelled = await rpc('runtime.stand_in.role_task.cancel', {
          userId: user.id,
          taskId: parent,
          root: target.root,
          branchTaskId: target.taskId,
        })
        assert.equal(cancelled.accepted, true)
        assert.deepEqual(
          cancelled.taskIds,
          [],
          `Cancelling the plan must preserve the completed attempt on ${target.taskId}`
        )
      }
      reply(heldSkip, [assistantMessage(SKIP_RESULT)])
      heldSkip = undefined
      await waitForReport(
        SKIP_REPORT,
        'Unselected and cancelled plans must not block the Issue completion report'
      )
      const afterSkip = await readBranches()
      const preservedBuild = afterSkip.find(row => row.taskId === localBuild.taskId)
      assert.equal(preservedBuild.status, 'done')
      assert.equal(preservedBuild.attempt, 0)
      for (const branch of branches) {
        const row = afterSkip.find(row => row.taskId === branch.taskId)
        assert.equal(row.attempt, branch.attempt)
        assert.equal(row.status, 'done')
        const task = await specialistTask(branch)
        assert.equal(task.threadId, branch.originalTask.threadId)
        assert.equal(task.status, 'done')
        assert.equal(task.runtimeHandle.lastTurnId, branch.resumedTask.runtimeHandle.lastTurnId)
      }
      await integration.verify({
        executorHome,
        request,
        mention,
        uiTimeoutMs,
        sendOwner,
        waitForReport,
        until,
        readBranches,
        rpc,
        resultDir,
        project,
        issue,
        parent,
      })
      await gitlabCi.verify({
        executorHome,
        sendOwner,
        waitForReport,
        until,
        readBranches,
        rpc,
        comments,
        issue,
        parent,
        resultDir,
        uiTimeoutMs,
      })
      const roleButton = `[data-testid="stand-in-overview-role-${roleId}"]`
      const roleBadge = `${roleButton} [data-testid="stand-in-role-unread-count"]`
      const primary = '[data-testid="stand-in-primary-open"]'
      const primaryBadge = `${primary} [data-testid="stand-in-role-unread-count"]`
      await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
      await control.command('waitFor', '[data-testid="personal-stand-in-unread-count"]', {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command('waitFor', `${primary}[aria-current="page"]`, {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', roleBadge, { visible: true, timeoutMs: uiTimeoutMs })
      assert.match(await control.command('getText', roleBadge), /^(?:[1-9]\d?|99\+)$/)
      await control.command('waitFor', primaryBadge, { visible: false, timeoutMs: uiTimeoutMs })
      await readIssueRoleReport(control, roleButton, lastReport, uiTimeoutMs)
      await openStandInDetails(control)
      await control.command('clickWhenEnabled', `[data-testid="stand-in-details-task-${parent}"]`)
      assert.equal(
        local.root,
        remote.root,
        'Both original branches belong to the same delegation batch'
      )
      const group = `[data-testid="stand-in-issue-delegated-work"] [data-delegation-root=${JSON.stringify(local.root)}]`
      await control.command(
        'clickWhenEnabled',
        `${group} [data-testid="stand-in-delegated-work-toggle"]`
      )
      for (const branch of branches) {
        await control.command(
          'waitFor',
          `${group} [data-testid="stand-in-delegated-work-branch-${branch.taskId}"]`,
          {
            visible: true,
            timeoutMs: uiTimeoutMs,
          }
        )
      }
      await control.command('click', '[data-testid="stand-in-details-back"]')
      await control.command('click', '[data-testid="stand-in-details-open"]')
      active = false
    },
    async cleanup() {
      active = false
      integration.cleanup()
      await gitlabCi.cleanup()
      for (const branch of branches) {
        branch.heldDev?.destroy()
        branch.heldDev = null
        branch.heldBuild?.destroy()
        branch.heldBuild = undefined
      }
      heldSkip?.destroy()
      heldSkip = undefined
    },
    diagnostics() {
      return {
        parentTaskId: parent,
        branches: branches.map(branch => ({
          device: branch.device,
          specialistTaskId: branch.taskId,
          triggerTaskId: branch.triggerId,
          attempt: branch.attempt,
          coordinationRuns: branch.coordinationRuns,
        })),
        gitlabCi: gitlabCi.diagnostics(),
        optionalResultReceived: skipFinished,
      }
    },
  }
}
