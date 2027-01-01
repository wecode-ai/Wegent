// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useState } from 'react'
import { Button } from '../markdown/Button'
import { BotAccessPanel, type Account, type Bot, type Options } from './BotAccessPanel'
import { botAccessMessages } from './messages'

export { useAccountTargets, type ImpersonationTarget } from './useAccountTargets'

export function useBotAccountAccess(options: Options) {
  const [bot, setBot] = useState<Bot>()
  const [saving, setSaving] = useState(false)
  const [transfer, setTransfer] = useState<Account>()
  const labels = botAccessMessages(options.locale)
  const back = () => {
    if (saving) return
    if (transfer) setTransfer(undefined)
    else setBot(undefined)
  }
  return {
    saving,
    back,
    panel: bot && (
      <BotAccessPanel
        key={bot.id}
        {...options}
        bot={bot}
        saving={saving}
        transfer={transfer}
        onTransfer={setTransfer}
        onSaving={setSaving}
        onBack={back}
        onAccessChanged={(bot, owner) => {
          setTransfer(undefined)
          setBot(undefined)
          options.onAccessChanged(bot, owner)
        }}
      />
    ),
    manage(target: Bot, disabled: boolean) {
      if (
        target.auth_source !== 'bot' ||
        (!options.isAdmin && target.owner_id !== options.actor.id)
      )
        return null
      return (
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          data-testid={`bot-manage-${target.id}`}
          aria-label={labels.managing(target.user_name)}
          onClick={() => setBot(target)}
        >
          {labels.manage}
        </Button>
      )
    },
  }
}
