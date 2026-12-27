// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs'
import { loadBundle } from './load.mjs'
import { describe } from './metadata.mjs'
import { guardTransport } from './transport.mjs'

// The short-lived inspector receives only the exact bytes being reviewed.
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = () => true
const transport = guardTransport()
const piece = loadBundle(readFileSync(0))
const metadata = describe(piece.metadata(), piece)
if (transport.denied) throw new Error('Unexpected request during inspection')
write(JSON.stringify(metadata), () => process.exit(0))
