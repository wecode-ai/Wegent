import { app } from 'electron'
import { closeSync, constants, existsSync, lstatSync, openSync, watch, writeSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** LaunchServices starts the development bundle outside the shell's process group. */
export function attachDevelopmentTerminal(
  directory: string,
  shutdown: () => Promise<void> | undefined
): void {
  delete process.env.WEWORK_DEV_LAUNCH_DIR
  if (!/^\/tmp\/wework-dev\.[a-zA-Z0-9]{8}$/.test(directory)) {
    throw new Error('Invalid development launch path')
  }
  const stat = lstatSync(directory, { throwIfNoEntry: false })
  // A second interrupt may have ended the launcher while startup was paused.
  if (!stat) return app.exit(130)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('Invalid development launch directory')
  }
  process.chdir(fileURLToPath(new URL('../../../', import.meta.url)))
  const marker = `${directory}/running`
  const checkTerminal = () => {
    if (existsSync(marker)) return
    watcher.close()
    // Finish even if an earlier app.quit() already stopped services but a
    // beforeunload handler vetoed closing its window.
    void app.whenReady().then(async () => {
      const pending = shutdown()
      if (!pending) return app.exit(130)
      await pending
      app.exit(0)
    })
  }
  // Hold the existing status file, so a late quit cannot recreate it during cleanup.
  let exitFile: number
  let watcher: ReturnType<typeof watch>
  try {
    watcher = watch(directory, { persistent: false }, checkTerminal)
    exitFile = openSync(`${directory}/exit`, constants.O_WRONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return app.exit(130)
    throw error
  }
  app.once('quit', (_, code) => {
    watcher.close()
    try {
      writeSync(exitFile, String(code))
    } finally {
      closeSync(exitFile)
    }
  })
  checkTerminal()
}
