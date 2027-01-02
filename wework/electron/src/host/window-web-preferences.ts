import type { WebPreferences } from 'electron'
import { workbenchBackgroundThrottling } from './window-background-policy.js'

export function sandboxedWebPreferences(preload: string): WebPreferences {
  return { preload, nodeIntegration: false, contextIsolation: true, sandbox: true }
}

export function workbenchWebPreferences(preload: string): WebPreferences {
  return {
    ...sandboxedWebPreferences(preload),
    backgroundThrottling: workbenchBackgroundThrottling(process.platform),
    webviewTag: true,
    // Opening a task can grow the live workbench from ~51 to ~62 MiB before
    // temporary objects expire. Leave room for young generation promotion
    // without capping heap growth or disabling idle memory reclamation.
    additionalArguments: [
      '--js-flags=--initial-old-space-size=80 --memory-reducer-gc-count=1 --concurrent-marking-max-worker-num=1',
    ],
  }
}
