// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs'
import { loadBundle, UnsupportedBundleError } from './load.mjs'
import { describe } from './metadata.mjs'
import { guardTransport } from './transport.mjs'

// The short-lived inspector receives only the exact bytes being reviewed.
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = () => true
const transport = guardTransport()
const bytes = readFileSync(0)
let result
try {
  const piece = loadBundle(bytes)
  result = describe(piece.metadata(), piece)
} catch (error) {
  // Only a known compatibility rejection may be reported as a successful inspection.
  if (!(error instanceof UnsupportedBundleError)) throw error
  result = { problem: error.code }
}
if (transport.denied) throw new Error('Unexpected request during inspection')
write(JSON.stringify(result), () => process.exit(0))
