// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { setTimeout as delay } from 'node:timers/promises'

// Both hosts use the same narrow built-in browser operations. The reviewed
// profile supplies locators, never a URL, locator or expression from a caller.
export async function readWithBrowser(profile, host, operation, owner, signal) {
  const dispose = () => host.close()
  signal.throwIfAborted()
  signal.addEventListener('abort', dispose, { once: true })
  try {
    return await profile.query(
      {
        open: () => host.open(),
        clickSequence: locators => host.clickSequence(locators),
        async until(select) {
          let interval = 60
          for (;;) {
            signal.throwIfAborted()
            const view = await host.inspect()
            const result = select(view)
            if (result) return result
            await delay(interval, undefined, { signal })
            interval = Math.min(interval * 2, 400)
          }
        },
      },
      operation,
      owner
    )
  } finally {
    signal.removeEventListener('abort', dispose)
    dispose()
  }
}
