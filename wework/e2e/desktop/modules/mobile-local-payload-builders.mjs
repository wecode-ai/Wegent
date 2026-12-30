import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Desktop builds consume mobile source without installing the separate Expo workspace.
// Resolve only when building or loading source, never on prebuilt consumer shards.
export function mobileBuilderConfig() {
  return {
    root: fileURLToPath(new URL('../../../', import.meta.url)),
    resolve: { dedupe: ['sorted-btree'] },
  }
}

export async function loadMobileLocalPayloadBuilders() {
  const clientBundle = process.env.WEWORK_E2E_SOCKET_IO_CLIENT
  if (clientBundle)
    return createRequire(import.meta.url)(
      resolve(dirname(clientBundle), 'mobile-local-payload.cjs')
    )

  const { createServer } = await import('vite')
  const loader = await createServer({
    ...mobileBuilderConfig(),
    configFile: false,
    envFile: false,
    // Match the Node bundle's TypeScript transform without loading Expo's base config.
    oxc: { tsconfig: false },
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, watch: null, hmr: false },
    appType: 'custom',
  })
  try {
    return await loader.ssrLoadModule('/scripts/desktop-e2e-mobile-builders.mjs')
  } finally {
    await loader.close()
  }
}
