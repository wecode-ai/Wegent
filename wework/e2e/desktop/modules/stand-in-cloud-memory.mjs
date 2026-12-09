import assert from 'node:assert/strict'
import { openStandInMemory } from './stand-in-profile-navigation.mjs'

export async function verifyCloudMemoryLifecycle(control, rpc, userId, send, verifyTurn) {
  const selector = name => `[data-testid="stand-in-memory-${name}"]`
  const original = 'PROFILE_MEMORY_PREFER_CONCISE_CHINESE'
  const updated = 'PROFILE_MEMORY_REVIEW_RISKS_FIRST'
  const remembered = 'PROFILE_MEMORY_FROM_EXPLICIT_CHAT'
  const save = async value => {
    await control.command('fill', selector('content'), { value })
    await control.command('clickWhenEnabled', selector('save'))
    await control.command('waitFor', selector('item'), { text: value })
  }
  const select = (text, action) =>
    control.command('clickDescendantInElementWithText', selector('item'), {
      text,
      target: selector(action),
    })
  const verify = async marker => {
    await control.command('click', selector('close'))
    const prompt = `MEMORY_VERIFY_${marker}。${marker === 'REMEMBER' ? '请记住：' + remembered : '请根据已保存记忆回答'}`
    await send(prompt)
    await verifyTurn(prompt, 'MEMORY_VERIFIED_' + marker)
    await openStandInMemory(control)
  }
  await openStandInMemory(control)
  await control.command('clickWhenEnabled', selector('add'))
  await save(original)
  await verify('ONE')
  await select(original, 'edit')
  await save(updated)
  await verify('UPDATED')
  await select(updated, 'delete')
  await control.command('clickWhenEnabled', selector('delete-confirm'))
  await control.command('waitFor', selector('delete-confirm'), { visible: false })
  await verify('FORGOTTEN')
  await verify('REMEMBER')
  await control.command('waitFor', selector('item'), { text: remembered })
  const { items } = await rpc('runtime.stand_in.memory.list', { userId })
  assert.deepEqual(
    items.filter(row => row.content.startsWith('PROFILE_MEMORY_')).map(row => row.content),
    [remembered]
  )
  await control.command('click', selector('close'))
}
