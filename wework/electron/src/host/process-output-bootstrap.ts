import { app } from 'electron'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mainProcessLog } from './main-process-log.js'
import { installProcessOutputErrorHandlers } from './process-output.js'

installProcessOutputErrorHandlers()

const bootstrapLogPath =
  process.env.WEWORK_MAIN_LOG_PATH?.trim() ||
  (() => {
    try {
      // Before setPath, resolving userData may crash inside Chromium's Windows
      // path provider (electron/electron#54831). Use Electron's default directly.
      const profile =
        app.commandLine.getSwitchValue('user-data-dir') ||
        join(app.getPath('appData'), app.getName())
      return join(profile, 'logs', 'wework-startup-bootstrap.log')
    } catch {
      return join(tmpdir(), 'wework-startup-bootstrap.log')
    }
  })()

void mainProcessLog.setPath(bootstrapLogPath)
mainProcessLog.install()
