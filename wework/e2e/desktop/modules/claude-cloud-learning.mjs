import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { requestExecutor } from './executor-rpc.mjs'
import { testId, until } from './plugin-regression-fixture.mjs'
import { openStandInSettings } from './stand-in-profile-navigation.mjs'
import { openExplicitModelMenu } from '../scenarios/stand-in-model-execution.scenario.mjs'

function seedDemonstrations(executorHome, userId, roleId) {
  const database = new DatabaseSync(join(executorHome, 'data', 'tasks.sqlite'))
  const at = new Date().toISOString()
  try {
    const insert = database.prepare(
      "INSERT INTO loop_items(id, resource_type, metadata, created_at, updated_at) VALUES (?, 'stand_in_memory', ?, ?, ?)"
    )
    for (const [index, scene] of [
      'The release report lacks a date.',
      'The staging alert has no owner.',
      'The review request is missing its change summary.',
    ].entries()) {
      const id = 'claude-learning-demonstration-' + index
      insert.run(
        id,
        JSON.stringify({
          id,
          userId,
          version: 1,
          content: 'Ask for the missing detail before proceeding.',
          scope: { kind: 'role', roleId },
          createdAt: at,
          evidence: {
            trainingCase: {
              roleId,
              group: id,
              scene,
              expected: 'Ask for the missing detail.',
              kind: 'demonstration',
            },
          },
        }),
        at,
        at
      )
    }
  } finally {
    database.close()
  }
}

export async function verifyClaudeCloudLearning(
  control,
  { executorHome, model, userId, timeoutMs, capture }
) {
  const roleId = 'personal-claude-code-solo'
  const rpc = (method, args) => requestExecutor(control, method, { userId, ...args }, timeoutMs)
  const profile = () => rpc('runtime.stand_in.personal.get', {})
  const role = settings => settings.roles.find(item => item.id === roleId)
  const setup = await profile()
  await rpc('runtime.stand_in.personal.save', {
    settings: {
      ...setup,
      roles: setup.roles.map(item => (item.id === roleId ? { ...item, enabled: true } : item)),
    },
  })
  await control.command('clickWhenEnabled', testId('stand-in-overview-role-' + roleId))
  await openStandInSettings(control)
  const toggle = testId('stand-in-self-learning-toggle')
  await control.command('waitFor', toggle + '[aria-checked="false"]')
  await control.command('clickWhenEnabled', toggle)
  await openExplicitModelMenu(control, testId('stand-in-learning-model-select'))
  const key = JSON.stringify([
    'claude_code',
    'cloud',
    model.type,
    model.namespace,
    model.resourceUserId,
    model.name,
  ])
  const option = `[data-testid=${JSON.stringify('model-option-' + key)}]`
  await control.command('clickWhenEnabled', option, { timeoutMs })
  const menu = testId('model-selector-menu')
  if ((await control.command('getElementCount', menu, { visible: true })) !== '0')
    await control.command('press', menu, { key: 'Escape' })
  await capture('claude-cloud-learning-model.png')
  await control.command('clickWhenEnabled', testId('stand-in-save'))
  await control.command('waitFor', testId('stand-in-profile-panel'), { visible: false, timeoutMs })
  const selected = role(await profile())
  assert.equal(selected.enabled, true)
  assert.equal(selected.selfLearningEnabled, true)
  assert.equal(selected.selfLearningModel.model.runtime, 'claude_code')
  assert.equal(selected.selfLearningModel.model.cloud_model.name, model.name)
  seedDemonstrations(executorHome, userId, roleId)

  await openStandInSettings(control)
  await control.command('clickWhenEnabled', testId('stand-in-ghost-revision-open'))
  const learningReport = () =>
    rpc('runtime.stand_in.proposal.get', { roleId, learningReport: true })
  assert.equal((await learningReport()).independentCases, 3)
  await control.command('clickWhenEnabled', testId('stand-in-learning-run-now'))
  await control.command('waitFor', testId('stand-in-learning-run-notice'), {
    text: '已开始使用现有案例评估当前助理',
    timeoutMs,
  })
  const report = await until(
    learningReport,
    result => result?.iterations === 1,
    'The selected Claude cloud model must complete an assistant learning evaluation',
    timeoutMs
  )
  assert.equal(report.latest.status, 'unchanged')
  assert.equal(role(await profile()).prompt, selected.prompt)
  await control.command('clickWhenEnabled', testId('stand-in-learning-report-refresh'))
  await control.command('waitFor', testId('stand-in-learning-iterations'), { text: '1', timeoutMs })
  assert.ok(
    !(await control.command('getText', 'body')).includes('仅生成必要的职责差异'),
    'Starting a structured evaluation must not send a review prompt into the conversation'
  )
  await capture('claude-cloud-learning-report.png')
  await control.command('clickWhenEnabled', testId('stand-in-close'))
  await control.command('waitFor', testId('stand-in-profile-panel'), { visible: false, timeoutMs })
}
