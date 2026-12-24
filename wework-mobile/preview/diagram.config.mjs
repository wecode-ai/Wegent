import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

// A single offline document works on both native file origins without enabling file-to-file access.
export default {
  logLevel: 'warn',
  publicDir: false,
  build: {
    outDir: fileURLToPath(new URL('../dist/wework-preview', import.meta.url)),
    emptyOutDir: false,
    target: ['es2022', 'safari17'],
    lib: {
      entry: fileURLToPath(new URL('./diagram.ts', import.meta.url)),
      formats: ['iife'],
      name: 'Diagram',
    },
    rolldownOptions: { output: { codeSplitting: false } },
  },
  plugins: [
    {
      name: 'offline-diagram',
      generateBundle(_, bundle) {
        const chunks = Object.values(bundle).filter(file => file.type === 'chunk')
        if (chunks.length !== 1) throw new Error('Expected one diagram bundle')
        const script = chunks[0].code.replace(/<\/script/gi, '<\\/script').replace(/\r\n?/g, '\n')
        const digest = createHash('sha256').update(script).digest('base64')
        delete bundle[chunks[0].fileName]
        this.emitFile({
          type: 'asset',
          fileName: 'diagram.html',
          source: `<!doctype html><html><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${digest}'; style-src 'unsafe-inline'; img-src data:; frame-src 'self' data: about:; font-src data:">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=10">
<style>body{margin:0}img{display:block;width:100vw;height:100vh;object-fit:contain}</style>
</head><body><script>${script}</script></body></html>`,
        })
      },
    },
  ],
}
