import { readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

import { rendererSourceFiles } from './lib/renderer-source-files.mjs'
const DISALLOWED_PATTERNS = [
  {
    description: 'arbitrary Tailwind font size',
    pattern: /text-\[[^\]]*(?:px|rem)[^\]]*\]/g,
  },
  {
    description: 'literal CSS font size',
    pattern: /(?<!-)font-size\s*:\s*(?!var\()[0-9.]+(?:px|rem)/g,
  },
  {
    description: 'literal inline font size',
    pattern: /fontSize\s*:\s*['"][0-9.]+(?:px|rem)['"]/g,
  },
  {
    description: 'literal numeric component font size',
    pattern: /fontSize\s*:\s*[0-9.]+(?=\s*[,}])/g,
  },
]

function lineNumberAt(source, index) {
  return source.slice(0, index).split('\n').length
}

const violations = []
for await (const file of rendererSourceFiles('{css,ts,tsx}')) {
  // Exported HTML defines its own print typography outside the workbench.
  if (file.endsWith(path.join('conversation-export', 'src', 'formatConversation.ts'))) continue
  const source = await readFile(file, 'utf8')
  for (const { description, pattern } of DISALLOWED_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      violations.push({
        description,
        file: path.relative(process.cwd(), file),
        line: lineNumberAt(source, match.index ?? 0),
        value: match[0],
      })
    }
  }
}

if (violations.length > 0) {
  console.error('Typography policy violations:')
  for (const violation of violations) {
    console.error(
      `${violation.file}:${violation.line} ${violation.description}: ${violation.value}`
    )
  }
  process.exitCode = 1
}
