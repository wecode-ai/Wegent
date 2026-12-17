import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'

if (process.argv.length !== 3)
  throw new Error('Usage: node scaffold.mjs <new-app-directory>')
const root = resolve(process.argv[2])
await mkdir(root)
await mkdir(join(root, 'dist'))

const manifest = {
  schemaVersion: 1,
  protocolMajor: 1,
  surface: 'project',
  runtime: 'web',
  name: basename(root),
  version: '1.0.0',
  entry: 'dist/index.html',
  required: ['project.context'],
  optional: [],
}

const page = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Project workbench</title>
</head>
<body>
  <main><h1 id="project" role="status" data-testid="project-name">…</h1></main>
  <script type="module" src="./main.js"></script>
</body>
</html>
`

const script = `import { wegent } from './wegent.js'

const heading = document.querySelector('#project')
try {
  const { context } = await wegent.ready()
  document.documentElement.lang = context.locale
  document.title = heading.textContent = context.project.name
} catch (error) {
  heading.textContent = error.message
}
`

await writeFile(
  join(root, 'project-app.json'),
  JSON.stringify(manifest, null, 2) + '\n'
)
await writeFile(join(root, 'dist/index.html'), page)
await writeFile(join(root, 'dist/main.js'), script)
await copyFile(
  new URL('./wegent.js', import.meta.url),
  join(root, 'dist/wegent.js')
)
console.log(root)
