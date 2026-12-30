// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { compileReview, createCatalog, inspectBundle } from '../../../piece-runtime/import.mjs'
import { outputKeys } from './src/schema.mjs'

const piece = 'browser-approvals'
const root = import.meta.dirname
const json = value => JSON.stringify(value, null, 2) + '\n'

export async function buildPiece(host, directory) {
  if (!host) throw new Error('Usage: npm run build -- <approved-dns-hostname>')
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: ['src/index.mjs'],
    define: { __APPROVALS_ORIGIN__: JSON.stringify('https://' + host) },
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    bundle: true,
    minify: true,
    keepNames: true,
    legalComments: 'inline',
    write: false,
  })
  const bytes = Buffer.from(outputFiles[0].contents)
  const bundleSha256 = createHash('sha256').update(bytes).digest('hex')
  const catalog = createCatalog({ piece, version, bundleSha256 }, inspectBundle(bytes))
  const review = {
    ...catalog.review,
    tools: ['list_approvals'],
    auth: { type: 'SECRET_TEXT' },
    host,
    method: 'GET',
    inputs: { list_approvals: ['status', 'page'] },
    outputs: { list_approvals: outputKeys },
  }
  // Enforce the runtime's exact host, tool and credential rules before writing any artifacts.
  compileReview(catalog, review)
  const pkg = { name: '@activepieces/piece-' + piece, version, private: true, main: './index.cjs' }
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'index.cjs'), bytes)
  await writeFile(join(directory, 'package.json'), json(pkg))
  await writeFile(join(directory, 'review.json'), json(review))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildPiece(process.argv.length === 3 && process.argv[2], join(root, 'dist'))
}
