import assert from 'node:assert/strict'
import { until } from './plugin-regression-fixture.mjs'

const windowState = async main => JSON.parse(await main.command('getWindowFocusSnapshot', 'body'))

/** The titlebar X must close its own window and hand its pinned tab back to the main one. */
export async function verifySeparateWindowClose({ main, detached, tab }) {
  const before = await windowState(main)
  assert.equal(before.mainVisible, true)
  assert.equal(before.workspaceWindows.length, 1)
  assert.equal(Number(await main.command('getElementCount', tab)), 0)

  // The window can disappear before its renderer acknowledges the click.
  detached.command('click', '[data-testid="window-close-button"]').catch(() => {})

  await until(
    () => windowState(main),
    state => state.workspaceWindows.length === 0,
    'The titlebar close button did not close its own window'
  )
  assert.equal(
    (await windowState(main)).mainVisible,
    true,
    'Closing a separate window must not hide the main window'
  )
  await main.command('waitFor', tab, { visible: true })
  assert.equal(Number(await main.command('getElementCount', tab)), 1)
}
