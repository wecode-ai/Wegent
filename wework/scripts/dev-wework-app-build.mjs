import path from 'node:path'

// The launcher can force-stop the watcher on Windows, even during a build.
process.once('disconnect', () => process.exit(1))
process.channel.unref()

const appWebRoot = process.argv[2]
const { build } = await import('vite')
await build({
  root: process.cwd(),
  configFile: path.resolve('vite.config.ts'),
  logLevel: 'warn',
  build: {
    outDir: appWebRoot,
    // Existing renderers may still request the previous generation's hashed assets.
    emptyOutDir: false,
  },
})
