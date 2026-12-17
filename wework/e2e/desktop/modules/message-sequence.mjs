import { ACTIVE_WORKBENCH_SELECTOR } from './shared.mjs'

export async function openMessageSequence(control) {
  await control.command(
    'clickWhenEnabled',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="quick-phrase-button"]`
  )
  await control.command(
    'clickWhenEnabled',
    '[data-testid="quick-phrase-menu"] [data-testid="composer-message-sequence"]'
  )
}
