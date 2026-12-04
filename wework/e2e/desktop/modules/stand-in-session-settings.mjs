import assert from 'node:assert/strict'
import { requestExecutor } from './executor-rpc.mjs'

/** Reuse the installed DingTalk protocol fixture and real renderer/settings persistence. */
export async function verifyStandInSessionSettings(control, uiTimeoutMs, roleId) {
  const id = 'stand-in-dingtalk-policy-connection-migration-fixture'
  const timing = `[data-testid="${id}"]`
  const strategy = `[data-testid="${id}-session-strategy"]`
  const setTiming = async immediate => {
    const mode = immediate ? 'immediate' : 'collect'
    await control.command('clickWhenEnabled', timing)
    await control.command('clickWhenEnabled', `[data-testid="${id}-${mode}"]`)
  }
  const load = () =>
    requestExecutor(control, 'runtime.stand_in.personal.get', { userId: 9001 }, uiTimeoutMs)
  await control.command(
    'clickWhenEnabled',
    '[data-testid="stand-in-dingtalk-open-scope-group-connection-migration-fixture"]'
  )
  await control.command(
    'waitFor',
    '[data-testid="stand-in-processing-settings-toggle"][aria-expanded="false"]'
  )
  await control.command('clickWhenEnabled', '[data-testid="stand-in-processing-settings-toggle"]')
  await control.command('waitFor', `${strategy}:disabled`)
  await setTiming(false)
  await control.command('waitFor', `${strategy}:enabled`)
  for (const immediate of [false, true]) {
    for (const sessionStrategy of ['reuse', 'independent']) {
      const timingLabel = immediate ? '触发即处理' : '后台排队'
      if ((await control.command('getText', timing)) !== timingLabel) await setTiming(immediate)
      const independent = sessionStrategy === 'independent'
      if (
        (await control.command('getAttribute', strategy, { value: 'aria-checked' })) !==
        String(independent)
      )
        await control.command('clickWhenEnabled', strategy)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
      await control.command('waitFor', '[data-testid="stand-in-dingtalk-add-scope"]')
      await control.command('waitFor', '[data-testid="stand-in-saved"]')
      const saved = await load()
      const source = saved.roles
        .find(role => role.id === roleId)
        .connections.find(row => row.id === 'connection-migration-fixture')
      assert.deepEqual(
        { ...source.policy, sessionStrategy: source.policy.sessionStrategy ?? 'reuse' },
        {
          automatic: true,
          askBeforeAct: true,
          immediate,
          sessionStrategy,
        }
      )
      await control.command(
        'clickWhenEnabled',
        '[data-testid="stand-in-dingtalk-open-scope-group-connection-migration-fixture"]'
      )
      await control.command(
        'waitFor',
        '[data-testid="stand-in-processing-settings-toggle"][aria-expanded="false"]'
      )
      await control.command(
        'clickWhenEnabled',
        '[data-testid="stand-in-processing-settings-toggle"]'
      )
      await control.command('waitFor', timing, { text: timingLabel })
      assert.equal(
        await control.command('getAttribute', strategy, { value: 'aria-checked' }),
        String(independent)
      )
      await control.command('waitFor', `${strategy}[aria-checked="${independent}"]`)
    }
  }
  const confirmReplies = `[data-testid="${id}-confirm-replies"]`
  const confirmRepliesAi = `[data-testid="${id}-confirm-replies-ai"]`
  const confirmRepliesManual = `[data-testid="${id}-confirm-replies-manual"]`
  const authDialog = `[data-testid="${id}-authorization-dialog"]`
  const keepConfirmation = `[data-testid="${id}-keep-confirmation"]`
  const allowReplies = `[data-testid="${id}-allow-replies"]`
  await control.command('waitFor', confirmReplies, { text: '发送前逐次确认' })
  await control.command('clickWhenEnabled', confirmReplies)
  await control.command('clickWhenEnabled', confirmRepliesAi)
  await control.command('waitFor', authDialog)
  const dialogText = await control.command('getText', authDialog)
  assert.ok(dialogText.includes('允许 AI 审核后回复？'), dialogText)
  assert.ok(!dialogText.includes('邮箱'), `DingTalk dialog must not mention email: ${dialogText}`)
  assert.equal(await control.command('getText', keepConfirmation), '取消')
  assert.equal(await control.command('getText', allowReplies), '允许 AI 审核后回复')
  await control.command('clickWhenEnabled', keepConfirmation)
  await control.command('waitFor', authDialog, { visible: false })
  await control.command('waitFor', confirmReplies, { text: '发送前逐次确认' })

  await control.command('clickWhenEnabled', confirmReplies)
  await control.command('clickWhenEnabled', confirmRepliesAi)
  await control.command('clickWhenEnabled', allowReplies)
  await control.command('waitFor', authDialog, { visible: false })
  await control.command('waitFor', confirmReplies, { text: 'AI 审核后发送' })
  await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
  await control.command('waitFor', '[data-testid="stand-in-dingtalk-add-scope"]')
  await control.command('waitFor', '[data-testid="stand-in-saved"]')
  const afterDisable = (await load()).roles
    .find(role => role.id === roleId)
    .connections.find(row => row.id === 'connection-migration-fixture')
  assert.equal(afterDisable.policy.askBeforeAct, false)
  assert.equal(afterDisable.policy.outboundApproval, 'ai')

  await control.command(
    'clickWhenEnabled',
    '[data-testid="stand-in-dingtalk-open-scope-group-connection-migration-fixture"]'
  )
  await control.command('clickWhenEnabled', '[data-testid="stand-in-processing-settings-toggle"]')
  await control.command('waitFor', confirmReplies, { text: 'AI 审核后发送' })
  await control.command('clickWhenEnabled', confirmReplies)
  await control.command('clickWhenEnabled', confirmRepliesManual)
  await control.command('waitFor', confirmReplies, { text: '发送前逐次确认' })
  assert.equal(await control.command('getElementCount', authDialog), '0')
  await control.command('clickWhenEnabled', '[data-testid="stand-in-save"]')
  await control.command('waitFor', '[data-testid="stand-in-dingtalk-add-scope"]')
  const afterReenable = (await load()).roles
    .find(role => role.id === roleId)
    .connections.find(row => row.id === 'connection-migration-fixture')
  assert.equal(afterReenable.policy.askBeforeAct, true)
  assert.equal(afterReenable.policy.outboundApproval, 'manual')
  await control.command(
    'clickWhenEnabled',
    '[data-testid="stand-in-dingtalk-open-scope-group-connection-migration-fixture"]'
  )
}
